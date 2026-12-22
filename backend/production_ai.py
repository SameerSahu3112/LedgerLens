"""Production Audit AI layer.

This is deliberately a DIFFERENT layer from the Vendor Invoice Audit layer in
``vendor_ai.py``. It has its own agents, its own lifecycle stages, and its own
persisted run table (``production_ai_runs``):

  Pipeline: REPORTED -> COSTED -> SOLD -> PROFIT_COMPUTED -> INSIGHTS_PROPOSED

  Agents (from ``ai_agent.py``):
    1. Document Categorizer    -> classifies bills into material/labour/utility/overhead/sales
    2. Batch Extractor         -> extracts product, units, batch id, date
    3. P&L Calculator          -> all money math in Python Decimal (never LLM)
    4. Anomaly Detector        -> flags estimate/consumption/overtime/loss issues
    5. Reinvestment Proposer   -> ranks reinvestment options as PROPOSED only

Rules:
  * LLM never does math — Decimal in Python only.
  * Agents only PROPOSE. Human approval is required via
    POST /api/production/batches/{id}/approve while status is AWAITING_APPROVAL.
  * Approval records decisions and an append-only audit trail. It never moves
    money and never auto-approves costs or investments.
"""

import json
import uuid
from collections import Counter
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP

from ai_agent import (
    AnomalyDetectorAgent,
    BatchExtractorAgent,
    DEMO_BATCH_META,
    DEMO_PRODUCTION_DOCUMENTS,
    DocumentCategorizerAgent,
    PnLCalculatorAgent,
    ReinvestmentProposerAgent,
)
from db import commit, execute_query, get_connection

TWOPLACES = Decimal("0.01")

PIPELINE_STAGES = [
    ("REPORTED", "Document intake", "Document Categorizer"),
    ("COSTED", "Batch extraction & costing", "Batch Extractor"),
    ("SOLD", "Revenue aggregation", "P&L Calculator"),
    ("PROFIT_COMPUTED", "Profit computed in Python", "P&L Calculator"),
    ("INSIGHTS_PROPOSED", "Anomalies & reinvestment insights", "Anomaly Detector"),
]

AGENT_DEFS = [
    {
        "key": "categorizer",
        "name": DocumentCategorizerAgent.name,
        "role": DocumentCategorizerAgent.role,
        "icon": "category",
        "stage": "REPORTED",
    },
    {
        "key": "extractor",
        "name": BatchExtractorAgent.name,
        "role": BatchExtractorAgent.role,
        "icon": "inventory_2",
        "stage": "COSTED",
    },
    {
        "key": "pnl",
        "name": PnLCalculatorAgent.name,
        "role": PnLCalculatorAgent.role,
        "icon": "calculate",
        "stage": "PROFIT_COMPUTED",
    },
    {
        "key": "anomaly",
        "name": AnomalyDetectorAgent.name,
        "role": AnomalyDetectorAgent.role,
        "icon": "warning",
        "stage": "INSIGHTS_PROPOSED",
    },
    {
        "key": "reinvestment",
        "name": ReinvestmentProposerAgent.name,
        "role": ReinvestmentProposerAgent.role,
        "icon": "trending_up",
        "stage": "INSIGHTS_PROPOSED",
    },
]


# ---------------------------------------------------------------------------
# Formatting / DB helpers
# ---------------------------------------------------------------------------

def _now_iso():
    return datetime.now().isoformat(timespec="microseconds")


def _now_hms():
    return datetime.now().strftime("%H:%M:%S")


def _dec(value):
    if value is None or value == "":
        return Decimal("0")
    return Decimal(str(value))


def _money(value):
    return _dec(value).quantize(TWOPLACES, rounding=ROUND_HALF_UP)


def _inr(value):
    try:
        number = abs(_dec(value))
    except Exception:
        return "₹0"
    whole = int(number)
    paise = int(round((number - whole) * 100))
    digits = str(whole)
    if len(digits) > 3:
        tail = digits[-3:]
        head = digits[:-3]
        parts = []
        while len(head) > 2:
            parts.insert(0, head[-2:])
            head = head[:-2]
        if head:
            parts.insert(0, head)
        digits = ",".join(parts) + "," + tail
    text = f"₹{digits}"
    if paise:
        text += f".{paise:02d}"
    return text


def _query_all(conn, sql, params=None):
    cur = execute_query(conn, sql, params)
    return [dict(r) for r in cur.fetchall()]


def _query_one(conn, sql, params=None):
    cur = execute_query(conn, sql, params)
    row = cur.fetchone()
    if row is None:
        return None
    return dict(row)


def _audit_log(conn, batch_id, action, message, actor="LedgerLens",
               invoice_id=None, vendor=None, amount=0):
    execute_query(
        conn,
        """
        INSERT INTO audit_log
            (log_id, batch_id, actor, action, invoice_id, vendor, amount, message, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            f"PLOG-{uuid.uuid4().hex[:12].upper()}",
            batch_id,
            actor,
            action,
            invoice_id,
            vendor,
            float(amount or 0),
            message,
            _now_iso(),
        ),
    )


# ---------------------------------------------------------------------------
# Agent orchestration
# ---------------------------------------------------------------------------

def _normalise_documents(documents):
    cleaned = []
    for index, doc in enumerate(documents or []):
        if isinstance(doc, str):
            cleaned.append({"text": doc})
            continue
        if not isinstance(doc, dict):
            continue
        text = str(doc.get("text") or "").strip()
        if not text:
            continue
        item = dict(doc)
        item["text"] = text
        item.setdefault("doc_id", f"DOC-{index + 1:02d}")
        cleaned.append(item)
    return cleaned


def _entry_amounts(doc):
    """Normalise a categorized document into a Decimal-safe entry for anomaly checks."""
    cat = (doc.get("category") or "").lower()
    regular = _dec(doc.get("regular_hours", 0))
    overtime = _dec(doc.get("overtime_hours", 0))
    rate = _dec(doc.get("rate", 0))
    units = _dec(doc.get("units", 0))
    fixed = _dec(doc.get("fixed_charge", 0))
    amount = _dec(doc.get("amount", 0))

    if cat == "labour":
        total = regular * rate + overtime * rate * Decimal("1.5")
        return {
            "category": cat, "type": "labour", "amount": str(_money(total)),
            "regular_hours": str(regular), "overtime_hours": str(overtime),
            "rate": str(rate),
        }
    if cat == "utility":
        total = units * rate + fixed
        return {
            "category": cat, "type": "utility", "amount": str(_money(total)),
            "units": str(units), "rate": str(rate),
            "fixed_charge": str(fixed),
        }
    if cat == "sales":
        sales_units = _dec(doc.get("units_sold", doc.get("units", 0)))
        sales_rate = _dec(doc.get("price", doc.get("rate", 0)))
        total = sales_units * sales_rate
        return {
            "category": cat, "type": "sales", "amount": str(_money(total)),
            "units": str(sales_units), "rate": str(sales_rate),
        }
    return {"category": cat, "type": cat, "amount": str(_money(amount))}


def run_production_analysis(payload=None):
    """Run the 5-agent Production Audit layer and persist the run snapshot."""
    started = datetime.now()
    payload = payload or {}

    docs_in = payload.get("documents")
    if not docs_in:
        docs_in = DEMO_PRODUCTION_DOCUMENTS
    documents = _normalise_documents(docs_in)
    if not documents:
        raise ValueError("No production documents supplied.")

    meta = dict(DEMO_BATCH_META)
    for key in ("batch_id", "product", "batch_date"):
        if payload.get(key):
            meta[key] = payload[key]
    for key in ("units_produced", "units_defective"):
        if payload.get(key) is not None:
            meta[key] = int(payload[key] or 0)

    batch_id = meta.get("batch_id") or f"PB-AI-{uuid.uuid4().hex[:6].upper()}"
    meta["batch_id"] = batch_id
    activity = []
    action_defs = []

    def log(agent, level, icon, message):
        activity.append({
            "ts": _now_hms(),
            "agent": agent,
            "level": level,
            "icon": icon,
            "message": message,
        })

    # ---- Agent 1: Document Categorizer ------------------------------------
    categorized = []
    for doc in documents:
        result = DocumentCategorizerAgent.categorize(doc["text"])
        categorized.append({
            **doc,
            "category": result["category"],
            "confidence": result["confidence"],
            "categorization_reason": result["reason"],
            "agent": result["agent"],
        })
    by_category = dict(Counter(d["category"] for d in categorized))
    log(
        DocumentCategorizerAgent.name,
        "success",
        "category",
        f"Classified {len(categorized)} document(s): "
        + ", ".join(f"{v} {k}" for k, v in sorted(by_category.items())),
    )

    # ---- Agent 2: Batch Extractor -----------------------------------------
    all_text = " ".join(doc["text"] for doc in documents)
    batch_details = BatchExtractorAgent.extract(all_text, existing_data=meta)
    units_produced = int(batch_details.get("units_produced") or meta.get("units_produced") or 0)
    units_defective = int(meta.get("units_defective") or 0)
    batch_details.update({
        "batch_id": batch_id,
        "product": batch_details.get("product") or meta.get("product") or "Production Batch",
        "units_produced": units_produced,
        "units_defective": units_defective,
        "batch_date": batch_details.get("batch_date") or meta.get("batch_date") or "",
    })
    log(
        BatchExtractorAgent.name,
        "success",
        "inventory_2",
        f"Extracted batch {batch_id} ({batch_details['product']}): "
        f"{units_produced} units produced, {units_defective} defective.",
    )

    # ---- Agent 3: P&L Calculator (Python Decimal only) --------------------
    pnl_entries = []
    for doc in categorized:
        cat = doc["category"]
        if cat == "sales":
            pnl_entries.append({
                **doc,
                "units": doc.get("units_sold", doc.get("units", 0)),
                "rate": doc.get("price", doc.get("rate", 0)),
            })
        elif cat == "material":
            pnl_entries.append({**doc, "amount": doc.get("amount", 0)})
        else:
            pnl_entries.append(doc)

    pnl = PnLCalculatorAgent.calculate(pnl_entries, {
        "units_produced": units_produced,
        "units_defective": units_defective,
    })
    net_profit = _dec(pnl["net_profit"])
    log(
        PnLCalculatorAgent.name,
        "success" if not pnl["is_loss"] else "warning",
        "calculate",
        f"Python Decimal P&L: revenue {_inr(pnl['revenue'])}, total cost "
        f"{_inr(pnl['total_cost'])}, net {'loss' if pnl['is_loss'] else 'profit'} "
        f"{_inr(net_profit)} ({pnl['margin_percent']}% margin), "
        f"cost/good unit {_inr(pnl['cost_per_good_unit'])}.",
    )

    # ---- Agent 4: Anomaly Detector ----------------------------------------
    # Attach the Python-computed Decimal amount to every categorized document so
    # the UI can display per-document figures without doing money math in JS.
    all_entries = []
    for doc in categorized:
        entry = _entry_amounts(doc)
        doc["computed_amount"] = entry["amount"]
        all_entries.append(entry)
    anomalies = AnomalyDetectorAgent.detect(all_entries, {
        "net_profit": pnl["net_profit"],
        "margin_percent": pnl["margin_percent"],
    })
    # Stable ids for anomaly review payloads.
    for index, anomaly in enumerate(anomalies):
        anomaly["anomaly_id"] = f"ANM-{index + 1:02d}"
    if anomalies:
        log(
            AnomalyDetectorAgent.name,
            "warning",
            "warning",
            f"Flagged {len(anomalies)} anomaly(ies) for human review: "
            + "; ".join(a["flag"] for a in anomalies[:2])
            + ("…" if len(anomalies) > 2 else ""),
        )
    else:
        log(
            AnomalyDetectorAgent.name,
            "success",
            "check_circle",
            "No production anomalies detected in this batch.",
        )

    # ---- Agent 5: Reinvestment Proposer (PROPOSED only) -------------------
    reinvestment = ReinvestmentProposerAgent.propose(anomalies, {
        "net_profit": pnl["net_profit"],
        "margin_percent": pnl["margin_percent"],
    })
    for index, option in enumerate(reinvestment):
        option["proposal_id"] = f"INV-PROP-{uuid.uuid4().hex[:6].upper()}"
        option["action_key"] = (
            f"{batch_id}:OPTION-{index + 1}:consider_investment_{option.get('theme') or index + 1}"
        )
    if reinvestment:
        log(
            ReinvestmentProposerAgent.name,
            "info",
            "trending_up",
            f"Proposed {len(reinvestment)} reinvestment option(s) (PROPOSED only, human decides): "
            + ", ".join(o["option"] for o in reinvestment),
        )
    else:
        log(
            ReinvestmentProposerAgent.name,
            "success",
            "check_circle",
            "No reinvestment proposals triggered by this batch's anomalies.",
        )

    # ---- Proposed actions (never executed without approval) ---------------
    def build_action(invoice_id, action, label, group, icon, severity, amount=0, extra=None):
        return {
            "action_key": f"{batch_id}:{invoice_id}:{action}",
            "batch_id": batch_id,
            "invoice_id": invoice_id,
            "vendor": None,
            "action": action,
            "label": label,
            "group": group,
            "icon": icon,
            "severity": severity,
            "amount": str(_money(amount)),
            "status": "PROPOSED",
            "payload": extra or {},
        }

    action_defs.append(build_action(
        "BATCH", "approve_costs", "Approve batch costs & P&L baseline",
        "costs", "verified_user", "info", pnl["total_cost"],
        {"net_profit": pnl["net_profit"], "margin_percent": pnl["margin_percent"]},
    ))
    if anomalies:
        action_defs.append(build_action(
            "BATCH", "review_anomalies", f"Review {len(anomalies)} anomaly flag(s)",
            "anomaly", "warning", "warning", 0,
            {"anomalies": [{"anomaly_id": a["anomaly_id"], "flag": a["flag"], "evidence": a["evidence"]} for a in anomalies]},
        ))
    for index, option in enumerate(reinvestment):
        action_defs.append(build_action(
            f"OPTION-{index + 1}",
            f"consider_investment_{option.get('theme') or index + 1}",
            f"Consider: {option['option']}",
            "invest", "trending_up", "info", option["estimated_cost"],
            {
                "option": option["option"],
                "estimated_cost": option["estimated_cost"],
                "expected_impact": option["expected_impact"],
                "status": "PROPOSED",
                "disclaimer": "Decision aid only. Not a guaranteed return.",
            },
        ))

    log(
        "Production Audit Layer",
        "success",
        "verified_user",
        "Run paused at AWAITING_APPROVAL. Agents never approve costs, post entries, "
        "or spend on reinvestment without a human.",
    )

    pipeline = []
    for index, (stage, label, agent_name) in enumerate(PIPELINE_STAGES):
        if index < len(PIPELINE_STAGES) - 1:
            status = "done"
        else:
            status = "active"
        pipeline.append({
            "stage": stage,
            "label": label,
            "agent": agent_name,
            "status": status,
        })

    agent_details = {
        "categorizer": f"{len(categorized)} document(s) classified across {len(by_category)} categories",
        "extractor": f"Batch {batch_id} · {units_produced} units ({units_defective} defective)",
        "pnl": f"Net {'loss' if pnl['is_loss'] else 'profit'} {_inr(net_profit)} · margin {pnl['margin_percent']}% · Decimal only",
        "anomaly": f"{len(anomalies)} anomaly flag(s) raised for review",
        "reinvestment": f"{len(reinvestment)} option(s) proposed · PROPOSED only",
    }
    agents = []
    for definition in AGENT_DEFS:
        item = dict(definition)
        item["status"] = "done"
        item["detail"] = agent_details[definition["key"]]
        agents.append(item)

    created_at = _now_iso()
    elapsed_ms = int((datetime.now() - started).total_seconds() * 1000)

    result = {
        "layer": "production-ai",
        "batch_id": batch_id,
        "status": "AWAITING_APPROVAL",
        "product": batch_details["product"],
        "batch_date": batch_details["batch_date"],
        "units_produced": units_produced,
        "units_defective": units_defective,
        "good_units": pnl.get("good_units", units_produced - units_defective),
        "agents": agents,
        "pipeline": pipeline,
        "activity_log": activity,
        "batch_details": batch_details,
        "categorized_documents": categorized,
        "categorization_summary": {
            "total": len(categorized),
            "by_category": by_category,
        },
        "pnl": pnl,
        "anomalies": anomalies,
        "anomaly_count": len(anomalies),
        "reinvestment_options": reinvestment,
        "proposed_actions": action_defs,
        "disclaimer": "Decision aid only. Not a guaranteed return. All figures computed in Python.",
        "message": "AI analysis complete. Human approval required for any action.",
        "created_at": created_at,
        "elapsed_ms": elapsed_ms,
    }

    with get_connection() as conn:
        existing = _query_one(
            conn, "SELECT batch_id FROM production_ai_runs WHERE batch_id = ?", (batch_id,)
        )
        params = (
            result["product"],
            units_produced,
            units_defective,
            result["batch_date"],
            "AWAITING_APPROVAL",
            json.dumps(result, ensure_ascii=False),
            json.dumps(activity, ensure_ascii=False),
            _now_iso(),
            batch_id,
        )
        if existing:
            execute_query(
                conn,
                """
                UPDATE production_ai_runs SET
                    product = ?, units_produced = ?, units_defective = ?,
                    batch_date = ?, status = ?, result_json = ?,
                    activity_json = ?, updated_at = ?
                WHERE batch_id = ?
                """,
                params,
            )
            execute_query(
                conn,
                "DELETE FROM audit_log WHERE batch_id = ? AND action LIKE 'production_%'",
                (batch_id,),
            )
        else:
            execute_query(
                conn,
                """
                INSERT INTO production_ai_runs
                    (product, units_produced, units_defective, batch_date, status,
                     result_json, activity_json, updated_at, batch_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                params + (created_at,),
            )
        _audit_log(
            conn, batch_id, "production_analysis_completed",
            f"Production AI layer completed: {len(categorized)} documents classified, "
            f"net {'loss' if pnl['is_loss'] else 'profit'} {_inr(net_profit)}, "
            f"{len(anomalies)} anomaly flag(s), {len(reinvestment)} proposal(s). "
            "Awaiting human approval.",
            amount=pnl["total_cost"],
        )
        commit(conn)

    return result


# ---------------------------------------------------------------------------
# Read / approve (human gate)
# ---------------------------------------------------------------------------

def _row_to_result(row):
    result = json.loads(row.get("result_json") or "{}")
    result["status"] = row.get("status") or result.get("status")
    result["updated_at"] = row.get("updated_at")
    return result


def get_production_run(batch_id):
    with get_connection() as conn:
        row = _query_one(
            conn, "SELECT * FROM production_ai_runs WHERE batch_id = ?", (batch_id,)
        )
        if not row:
            return None
        logs = _query_all(
            conn,
            "SELECT * FROM audit_log WHERE batch_id = ? ORDER BY created_at, log_id",
            (batch_id,),
        )
    result = _row_to_result(row)
    result["found"] = True
    result["audit_log"] = logs
    return result


def list_production_runs():
    with get_connection() as conn:
        rows = _query_all(
            conn,
            "SELECT * FROM production_ai_runs ORDER BY updated_at DESC",
        )
    runs = []
    for row in rows:
        result = _row_to_result(row)
        pnl = result.get("pnl") or {}
        runs.append({
            "batch_id": row["batch_id"],
            "product": row.get("product"),
            "batch_date": row.get("batch_date"),
            "units_produced": row.get("units_produced"),
            "units_defective": row.get("units_defective"),
            "status": row.get("status"),
            "revenue": pnl.get("revenue"),
            "total_cost": pnl.get("total_cost"),
            "net_profit": pnl.get("net_profit"),
            "margin_percent": pnl.get("margin_percent"),
            "is_loss": pnl.get("is_loss"),
            "anomaly_count": result.get("anomaly_count", 0),
            "updated_at": row.get("updated_at"),
        })
    return runs


def approve_production_run(batch_id, approved_keys=None, rejected_keys=None,
                           actor="Finance Lead (Human)"):
    """Human approval gate for a production AI run.

    Only runs in AWAITING_APPROVAL status can be decided. Approval records
    decisions; it never moves money and never auto-executes investment spend.
    """
    with get_connection() as conn:
        row = _query_one(
            conn, "SELECT * FROM production_ai_runs WHERE batch_id = ?", (batch_id,)
        )
        if not row:
            return 404, {"error": f"Production run {batch_id} not found"}
        if row.get("status") != "AWAITING_APPROVAL":
            return 400, {
                "error": (
                    f"Production run {batch_id} is in '{row.get('status')}' status. "
                    "Decisions can only be recorded while status is AWAITING_APPROVAL."
                ),
                "status": row.get("status"),
            }

        result = _row_to_result(row)
        actions = result.get("proposed_actions") or []
        approved_set = set(approved_keys) if approved_keys is not None else None
        rejected_set = set(rejected_keys or [])

        executed = []
        rejected = []
        skipped = []
        messages = []
        now = _now_iso()

        for action in actions:
            key = action["action_key"]
            current = action.get("status", "PROPOSED")
            if current != "PROPOSED":
                skipped.append(key)
                continue
            if key in rejected_set:
                action["status"] = "REJECTED"
                rejected.append(key)
                msg = f"Rejected: {action['label']}."
                messages.append(msg)
                _audit_log(
                    conn, batch_id, "production_action_rejected", msg,
                    actor=actor, invoice_id=action.get("invoice_id"),
                    amount=action.get("amount", 0),
                )
                continue
            if approved_set is not None and key not in approved_set:
                skipped.append(key)
                continue

            action["status"] = "EXECUTED"
            executed.append(key)
            action_name = action.get("action", "")
            if action_name == "approve_costs":
                msg = (
                    f"{actor} approved the batch cost & P&L baseline for {batch_id} "
                    f"(net {'loss' if result['pnl'].get('is_loss') else 'profit'} "
                    f"{_inr(result['pnl'].get('net_profit', 0))})."
                )
            elif action_name == "review_anomalies":
                msg = f"{actor} acknowledged {result.get('anomaly_count', 0)} anomaly flag(s) for review."
            elif action_name.startswith("consider_investment_"):
                msg = (
                    f"{actor} noted '{action['payload'].get('option')}' as PROPOSED for planning "
                    "(no spend executed)."
                )
            else:
                msg = f"{actor} approved: {action['label']}."
            messages.append(msg)
            _audit_log(
                conn, batch_id, "production_action_approved", msg,
                actor=actor, invoice_id=action.get("invoice_id"),
                amount=action.get("amount", 0),
            )

        if not actions:
            # Defensive: a valid run always has actions, but never auto-approve.
            return 400, {"error": f"Production run {batch_id} has no proposed actions."}

        if approved_keys is None:
            any_approved = bool(executed)
        else:
            any_approved = bool(executed)

        new_status = "REPORTED" if any_approved else "REJECTED"
        result["status"] = new_status
        result["proposed_actions"] = actions
        result["decided_at"] = now
        result["decided_by"] = actor
        result["executed_keys"] = executed
        result["rejected_keys"] = rejected
        result["skipped_keys"] = skipped
        result["messages"] = messages

        activity = json.loads(row.get("activity_json") or "[]")
        activity.append({
            "ts": _now_hms(),
            "agent": actor,
            "level": "success" if any_approved else "warning",
            "icon": "verified_user" if any_approved else "block",
            "message": (
                f"Human decision recorded: {len(executed)} approved, {len(rejected)} rejected. "
                f"Status {new_status}."
            ),
        })

        execute_query(
            conn,
            """
            UPDATE production_ai_runs SET
                status = ?, result_json = ?, activity_json = ?, updated_at = ?
            WHERE batch_id = ?
            """,
            (
                new_status,
                json.dumps(result, ensure_ascii=False),
                json.dumps(activity, ensure_ascii=False),
                now,
                batch_id,
            ),
        )
        _audit_log(
            conn, batch_id, "production_reported",
            f"Production run {batch_id} marked {new_status} after human decision by {actor}.",
            actor=actor,
        )
        commit(conn)

        logs = _query_all(
            conn,
            "SELECT * FROM audit_log WHERE batch_id = ? ORDER BY created_at, log_id",
            (batch_id,),
        )

    return 200, {
        "batch_id": batch_id,
        "status": new_status,
        "messages": messages,
        "executed_keys": executed,
        "rejected_keys": rejected,
        "skipped_keys": skipped,
        "audit_log": logs,
    }
