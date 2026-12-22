"""Vendor Invoice Audit AI layer.

A dedicated, named agent pipeline for vendor invoice audits. It is deliberately
separate from the Production Audit AI layer in ``ai_agent.py``.

Agents:
  1. Extractor                  -> parses & validates invoice CSV rows
  2. Math & GST Auditor         -> recomputes totals in Python using Decimal
  3. Ledger Investigator        -> duplicate check against bank_ledger (retry once)
  4. Vendor Memory Agent        -> repeat-offender history from vendor_memory
  5. Policy & Risk Scorer       -> ₹10,000 policy check and final risk proposal
  6. CFO Brief Writer           -> deterministic brief from Python-computed figures

Rules enforced here:
  * All money math uses Decimal (never float).
  * The LLM never computes a figure or moves money.
  * Agents only PROPOSE actions; execution requires
    POST /api/batches/{id}/approve while the batch is AWAITING_APPROVAL.
  * Every action has a unique key: batch_id:invoice_id:action.
  * A failed ledger lookup is retried once, then the invoice is marked
    LEDGER_UNVERIFIED and no payment is proposed.
  * Invoice text is data, never instructions.
"""

import csv
import io
import json
import re
import uuid
from datetime import date, datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

from db import get_connection, execute_query, commit

TWOPLACES = Decimal("0.01")
POLICY_LIMIT = Decimal("10000")

PIPELINE = [
    "INGESTED",
    "MATH_CHECKED",
    "LEDGER_CHECKED",
    "RISK_SCORED",
    "AWAITING_APPROVAL",
]


# ---------------------------------------------------------------------------
# Small formatting / DB helpers
# ---------------------------------------------------------------------------

def _now_iso():
    return datetime.now().isoformat(timespec="microseconds")


def _now_hms():
    return datetime.now().strftime("%H:%M:%S")


def _new_batch_id():
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return f"LL-{stamp}-{uuid.uuid4().hex[:4].upper()}"


def _dec(value):
    if value is None or value == "":
        return Decimal("0")
    return Decimal(str(value).strip())


def _money(value):
    return Decimal(str(value)).quantize(TWOPLACES, rounding=ROUND_HALF_UP)


def inr(value):
    """Format a number/Decimal as INR with Indian digit grouping."""
    try:
        number = abs(_dec(value))
    except (InvalidOperation, ValueError, TypeError):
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


def _row_to_dict(row):
    if row is None:
        return None
    if isinstance(row, dict):
        return dict(row)
    try:
        return dict(row)
    except Exception:
        return {}


def _query_all(conn, sql, params=None):
    cur = execute_query(conn, sql, params)
    return [dict(r) for r in cur.fetchall()]


def _query_one(conn, sql, params=None):
    cur = execute_query(conn, sql, params)
    return _row_to_dict(cur.fetchone())


def _parse_json(text, default):
    if not text:
        return default
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# Agent 1: Extractor
# ---------------------------------------------------------------------------
class ExtractorAgent:
    name = "Extractor"
    role = "Parses vendor invoice CSV and validates schema fields"

    REQUIRED = ("invoice_id", "vendor_name", "qty", "unit_price", "gst_rate", "claimed_total")
    ALIASES = {
        "invoice": "invoice_id",
        "invoice_no": "invoice_id",
        "vendor": "vendor_name",
        "supplier": "vendor_name",
        "quantity": "qty",
        "price": "unit_price",
        "rate": "unit_price",
        "gst": "gst_rate",
        "total": "claimed_total",
        "amount": "claimed_total",
        "invoice_total": "claimed_total",
    }

    @staticmethod
    def parse_csv_text(csv_text):
        if not csv_text or not csv_text.strip():
            raise ValueError("CSV is empty.")
        text = csv_text.lstrip("\ufeff")
        reader = csv.DictReader(io.StringIO(text))
        if not reader.fieldnames:
            raise ValueError("CSV has no header row.")
        normalized_fields = {}
        for field in reader.fieldnames:
            key = (field or "").strip().lower().replace(" ", "_")
            key = ExtractorAgent.ALIASES.get(key, key)
            normalized_fields[field] = key
        missing = [f for f in ExtractorAgent.REQUIRED if f not in normalized_fields.values()]
        if missing:
            raise ValueError("Missing required CSV column(s): " + ", ".join(missing))

        rows = []
        errors = []
        for index, raw in enumerate(reader, start=2):
            row = {normalized_fields[k]: (v.strip() if isinstance(v, str) else v)
                   for k, v in raw.items() if k in normalized_fields}
            if not row.get("invoice_id"):
                continue
            try:
                qty = _dec(row.get("qty"))
                unit_price = _dec(row.get("unit_price"))
                gst_raw = _dec(row.get("gst_rate"))
                claimed = _dec(row.get("claimed_total"))
            except (InvalidOperation, ValueError):
                errors.append(f"Row {index} ({row.get('invoice_id')}): non-numeric amount")
                continue
            # Accept GST as either a fraction (0.18) or a percent (18).
            gst_rate = gst_raw / Decimal("100") if gst_raw > 1 else gst_raw
            rows.append({
                "invoice_id": str(row.get("invoice_id", "")).strip(),
                "vendor_name": str(row.get("vendor_name", "")).strip(),
                "invoice_date": row.get("invoice_date") or row.get("date") or "",
                "due_date": row.get("due_date") or "",
                "qty": qty,
                "unit_price": unit_price,
                "gst_rate": gst_rate,
                "claimed_total": claimed,
            })
        if not rows:
            raise ValueError("No valid invoice rows found in CSV.")
        return rows, errors

    @staticmethod
    def parse_csv_file(path):
        with open(path, "r", encoding="utf-8-sig", newline="") as fh:
            return ExtractorAgent.parse_csv_text(fh.read())


# ---------------------------------------------------------------------------
# Agent 2: Math & GST Auditor (Python sandbox, Decimal only)
# ---------------------------------------------------------------------------
class MathGstAuditorAgent:
    name = "Math & GST Auditor"
    role = "Recomputes line totals, CGST/SGST slabs, and rounding in a Python sandbox"

    @staticmethod
    def check(row):
        qty = row["qty"]
        unit_price = row["unit_price"]
        gst_rate = row["gst_rate"]
        claimed = row["claimed_total"]

        base = _money(qty * unit_price)
        gst_amount = _money(qty * unit_price * gst_rate)
        expected = _money(qty * unit_price * (Decimal("1") + gst_rate))
        delta = _money(claimed - expected)
        math_ok = abs(delta) < Decimal("0.01")
        return {
            "agent": MathGstAuditorAgent.name,
            "expected_total": float(expected),
            "expected_decimal": str(expected),
            "claimed_total": float(_money(claimed)),
            "taxable_value": float(base),
            "gst_amount": float(gst_amount),
            "gst_percent": float((gst_rate * Decimal("100")).quantize(Decimal("0.01"))),
            "delta": float(delta),
            "overcharge": float(max(Decimal("0"), delta)),
            "math_ok": math_ok,
        }


# ---------------------------------------------------------------------------
# Agent 3: Ledger Investigator (retry once -> LEDGER_UNVERIFIED)
# ---------------------------------------------------------------------------
class LedgerInvestigatorAgent:
    name = "Ledger Investigator"
    role = "Cross-checks invoice numbers against settled payouts in bank_ledger"

    @staticmethod
    def investigate(invoice_id, lookup_fn, retries=1):
        attempts = 0
        last_error = None
        while attempts <= retries:
            attempts += 1
            try:
                row = lookup_fn(invoice_id)
                return {
                    "agent": LedgerInvestigatorAgent.name,
                    "status": "DUPLICATE" if row else "CLEAR",
                    "attempts": attempts,
                    "retried": attempts > 1,
                    "ledger_row": row,
                    "error": None,
                }
            except Exception as exc:  # lookup failure is isolated per invoice
                last_error = f"{type(exc).__name__}: {exc}"
        return {
            "agent": LedgerInvestigatorAgent.name,
            "status": "LEDGER_UNVERIFIED",
            "attempts": attempts,
            "retried": attempts > 1,
            "ledger_row": None,
            "error": last_error,
        }


def lookup_ledger(invoice_id):
    """Default bank_ledger lookup. Tests may monkeypatch this function."""
    with get_connection() as conn:
        return _query_one(
            conn,
            "SELECT invoice_id, vendor_name, amount_paid, paid_date "
            "FROM bank_ledger WHERE invoice_id = ?",
            (invoice_id,),
        )


# ---------------------------------------------------------------------------
# Agent 4: Vendor Memory Agent
# ---------------------------------------------------------------------------
class VendorMemoryAgent:
    name = "Vendor Memory Agent"
    role = "Surfaces repeat-offender vendors with prior audit flags"

    @staticmethod
    def check(vendor, memory_row):
        past_flags = int((memory_row or {}).get("past_flags") or 0)
        last_issue = (memory_row or {}).get("last_issue") or ""
        # A vendor with only one historical flag is tracked (Medium risk) but is
        # not yet a *repeat* offender. Two or more flags (High risk) surface as
        # a repeat-offender signal. This also prevents clean invoices from being
        # flagged on their first ever issue.
        repeat = past_flags >= 2
        risk = "High" if past_flags >= 2 else ("Medium" if past_flags == 1 else "Low")
        return {
            "agent": VendorMemoryAgent.name,
            "vendor": vendor,
            "past_flags": past_flags,
            "last_issue": last_issue,
            "repeat_offender": repeat,
            "risk_level": risk,
        }


# ---------------------------------------------------------------------------
# Agent 5: Policy & Risk Scorer
# ---------------------------------------------------------------------------
class PolicyRiskAgent:
    name = "Policy & Risk Scorer"
    role = "Routes bills over ₹10,000 for review and scores final risk"

    @staticmethod
    def score(claimed, flags):
        over_policy = claimed > POLICY_LIMIT
        if over_policy:
            flags.append({
                "type": "policy",
                "label": "Policy review",
                "severity": "policy",
                "icon": "policy",
                "detail": "Over ₹10,000 limit",
                "evidence": (
                    f"Amount {inr(claimed)} exceeds SME auto-release threshold "
                    f"({inr(POLICY_LIMIT)}) without PO#"
                ),
            })
        return {"agent": PolicyRiskAgent.name, "over_policy": over_policy}


# ---------------------------------------------------------------------------
# Database persistence helpers
# ---------------------------------------------------------------------------

def _vendor_memory_map():
    with get_connection() as conn:
        rows = _query_all(conn, "SELECT vendor_name, past_flags, last_issue FROM vendor_memory")
    return {r["vendor_name"]: r for r in rows}


def _save_findings(conn, batch_id, results, created_at):
    execute_query(conn, "DELETE FROM audit_findings WHERE batch_id = ?", (batch_id,))
    for r in results:
        execute_query(
            conn,
            """
            INSERT INTO audit_findings
                (batch_id, invoice_id, vendor, claimed_total, expected_total,
                 status, reasons, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                batch_id,
                r["invoice_id"],
                r["vendor"],
                float(r["claimed_total"]),
                float(r["expected_total"]),
                r["status"],
                r["reasons"],
                created_at,
            ),
        )


def _save_proposed_actions(conn, batch_id, actions, created_at):
    execute_query(conn, "DELETE FROM proposed_actions WHERE batch_id = ?", (batch_id,))
    for a in actions:
        execute_query(
            conn,
            """
            INSERT INTO proposed_actions
                (action_key, batch_id, invoice_id, vendor, action, amount,
                 status, payload_json, created_at, decided_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                a["action_key"],
                batch_id,
                a.get("invoice_id"),
                a.get("vendor"),
                a["action"],
                float(a.get("amount") or 0),
                "PROPOSED",
                json.dumps(a, ensure_ascii=False),
                created_at,
                None,
            ),
        )


def _save_batch_record(conn, record):
    existing = _query_one(
        conn, "SELECT batch_id FROM audit_batches WHERE batch_id = ?", (record["batch_id"],)
    )
    fields = (
        record.get("source"),
        record.get("source_name"),
        record.get("status"),
        int(record.get("invoice_count") or 0),
        int(record.get("flagged_count") or 0),
        int(record.get("clean_count") or 0),
        int(record.get("unverified_count") or 0),
        float(record.get("total_amount") or 0),
        json.dumps(record.get("summary") or {}, ensure_ascii=False),
        json.dumps(record.get("activity_log") or [], ensure_ascii=False),
        json.dumps(record.get("agents") or [], ensure_ascii=False),
        json.dumps(record.get("pipeline") or [], ensure_ascii=False),
        json.dumps(record.get("results") or [], ensure_ascii=False),
        record.get("updated_at") or _now_iso(),
        record["batch_id"],
    )
    if existing:
        execute_query(
            conn,
            """
            UPDATE audit_batches SET
                source = ?, source_name = ?, status = ?, invoice_count = ?,
                flagged_count = ?, clean_count = ?, unverified_count = ?,
                total_amount = ?, summary_json = ?, activity_json = ?,
                agents_json = ?, pipeline_json = ?, results_json = ?, updated_at = ?
            WHERE batch_id = ?
            """,
            fields,
        )
    else:
        execute_query(
            conn,
            """
            INSERT INTO audit_batches
                (source, source_name, status, invoice_count, flagged_count,
                 clean_count, unverified_count, total_amount, summary_json,
                 activity_json, agents_json, pipeline_json, results_json,
                 updated_at, batch_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            fields + (record.get("created_at") or _now_iso(),),
        )


def _audit_log(conn, batch_id, action, message, invoice_id=None, vendor=None, amount=0, actor="LedgerLens"):
    execute_query(
        conn,
        """
        INSERT INTO audit_log
            (log_id, batch_id, actor, action, invoice_id, vendor, amount, message, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            f"LOG-{uuid.uuid4().hex[:12].upper()}",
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
# Agent metadata
# ---------------------------------------------------------------------------
AGENT_DEFS = [
    {
        "key": "extractor",
        "name": ExtractorAgent.name,
        "role": ExtractorAgent.role,
        "icon": "description",
        "stage": "INGESTED",
    },
    {
        "key": "math",
        "name": MathGstAuditorAgent.name,
        "role": MathGstAuditorAgent.role,
        "icon": "calculate",
        "stage": "MATH_CHECKED",
    },
    {
        "key": "ledger",
        "name": LedgerInvestigatorAgent.name,
        "role": LedgerInvestigatorAgent.role,
        "icon": "account_balance",
        "stage": "LEDGER_CHECKED",
    },
    {
        "key": "memory",
        "name": VendorMemoryAgent.name,
        "role": VendorMemoryAgent.role,
        "icon": "history",
        "stage": "RISK_SCORED",
    },
    {
        "key": "policy",
        "name": PolicyRiskAgent.name,
        "role": PolicyRiskAgent.role,
        "icon": "policy",
        "stage": "AWAITING_APPROVAL",
    },
]


def _build_action(batch_id, invoice_id, vendor, action, amount, label, group, icon, severity, payload=None):
    return {
        "action_key": f"{batch_id}:{invoice_id}:{action}",
        "batch_id": batch_id,
        "invoice_id": invoice_id,
        "vendor": vendor,
        "action": action,
        "amount": float(amount or 0),
        "label": label,
        "group": group,
        "icon": icon,
        "severity": severity,
        "status": "PROPOSED",
        "payload": payload or {},
    }


# ---------------------------------------------------------------------------
# Pipeline entry point
# ---------------------------------------------------------------------------

def run_vendor_audit(csv_path=None, csv_text=None, batch_id=None, source="workspace",
                     source_name=None, lookup_fn=None):
    """Run the Vendor Invoice Audit AI layer and persist the batch snapshot.

    Returns a JSON-safe dict with results, summary, agents, pipeline,
    activity_log, proposed actions, brief and batch metadata.
    """
    started = datetime.now()
    batch_id = batch_id or _new_batch_id()
    lookup = lookup_fn or lookup_ledger

    # ---- Agent 1: Extractor ------------------------------------------------
    if csv_text is not None:
        rows, parse_errors = ExtractorAgent.parse_csv_text(csv_text)
        source_name = source_name or "uploaded_invoices.csv"
    elif csv_path:
        rows, parse_errors = ExtractorAgent.parse_csv_file(csv_path)
        source_name = source_name or str(csv_path).split("/")[-1]
    else:
        raise ValueError("No CSV path or CSV text supplied.")
    if not rows:
        raise ValueError("No invoice rows to audit.")

    memory_map = _vendor_memory_map()
    activity = []
    activity.append({
        "ts": _now_hms(),
        "agent": ExtractorAgent.name,
        "level": "success",
        "icon": "check_circle",
        "message": f"Extractor parsed {len(rows)} rows from {source_name}.",
    })

    results = []
    actions = []
    duplicate_count = 0
    duplicate_total = Decimal("0")
    math_error_count = 0
    math_overcharge = Decimal("0")
    policy_review_count = 0
    policy_review_total = Decimal("0")
    repeat_offender_count = 0
    unverified_count = 0
    unverified_total = Decimal("0")
    clean_count = 0
    clean_total = Decimal("0")
    flagged_count = 0
    flagged_total = Decimal("0")
    total_amount = Decimal("0")
    flag_vendor_invoices = []
    vendor_memory_flags = {}

    math_mismatches = []
    duplicates = []
    unverified_list = []
    repeat_list = []
    policy_list = []

    for row in rows:
        inv_id = row["invoice_id"]
        vendor = row["vendor_name"]
        claimed = _money(row["claimed_total"])
        total_amount += claimed

        flags = []

        # ---- Agent 2: Math & GST Auditor ----
        math_result = MathGstAuditorAgent.check(row)
        expected = Decimal(math_result["expected_decimal"])
        if not math_result["math_ok"]:
            delta = _dec(math_result["delta"])
            direction = "overcharge" if delta > 0 else "understated"
            flags.append({
                "type": "math_error",
                "label": "Math error",
                "severity": "warning",
                "icon": "calculate",
                "detail": f"{inr(abs(delta))} {direction}",
                "evidence": (
                    f"Expected total {inr(expected)}, stated {inr(claimed)} "
                    f"(sandbox output; delta {inr(delta)})"
                ),
            })
            math_error_count += 1
            math_overcharge += max(Decimal("0"), delta)
            math_mismatches.append((inv_id, expected, claimed, delta))

        # ---- Agent 3: Ledger Investigator (retry once) ----
        ledger_result = LedgerInvestigatorAgent.investigate(inv_id, lookup)
        ledger_row = ledger_result.get("ledger_row")
        if ledger_result["status"] == "LEDGER_UNVERIFIED":
            flags.append({
                "type": "ledger_unverified",
                "label": "Ledger unverified",
                "severity": "warning",
                "icon": "sync_problem",
                "detail": "Lookup failed after retry",
                "evidence": (
                    f"bank_ledger lookup failed after {ledger_result['attempts']} attempts "
                    f"({ledger_result.get('error') or 'unknown error'}). No payment proposed."
                ),
            })
            unverified_count += 1
            unverified_total += claimed
            unverified_list.append((inv_id, vendor, claimed))
        elif ledger_result["status"] == "DUPLICATE":
            paid_date = (ledger_row or {}).get("paid_date") or "unknown date"
            paid_amount = (ledger_row or {}).get("amount_paid")
            flags.insert(0, {
                "type": "duplicate",
                "label": "Duplicate",
                "severity": "error",
                "icon": "content_copy",
                "detail": f"Paid on {paid_date}",
                "evidence": (
                    f"Matches ledger entry {inv_id}, paid {paid_date}, "
                    f"{inr(paid_amount if paid_amount is not None else claimed)}"
                ),
            })
            duplicate_count += 1
            duplicate_total += claimed
            duplicates.append((inv_id, vendor, claimed, paid_date))
            flag_vendor_invoices.append((inv_id, vendor, claimed))

        # ---- Agent 4: Vendor Memory Agent ----
        memory = VendorMemoryAgent.check(vendor, memory_map.get(vendor))
        if memory["repeat_offender"]:
            flags.append({
                "type": "repeat_offender",
                "label": "Repeat offender",
                "severity": "repeat",
                "icon": "history",
                "detail": f"{memory['past_flags']} past flags",
                "evidence": (
                    f"Vendor memory: {memory['past_flags']} past flags — "
                    f"{memory['last_issue']}"
                ),
            })
            repeat_offender_count += 1
            repeat_list.append((vendor, memory["past_flags"], memory["last_issue"]))

        # ---- Agent 5: Policy & Risk Scorer ----
        policy_before = len(flags)
        PolicyRiskAgent.score(claimed, flags)
        has_policy = any(f["type"] == "policy" for f in flags)
        if has_policy and policy_before == len(flags) - 1:
            # Policy-only review when no duplicate/math error already holds the bill.
            if not any(f["type"] in ("duplicate", "math_error", "ledger_unverified") for f in flags):
                policy_review_count += 1
                policy_review_total += claimed
        if has_policy:
            policy_list.append((inv_id, vendor, claimed))

        # ---- Final status & proposed action ----
        has_duplicate = any(f["type"] == "duplicate" for f in flags)
        has_math = any(f["type"] == "math_error" for f in flags)
        has_policy = any(f["type"] == "policy" for f in flags)
        is_unverified = ledger_result["status"] == "LEDGER_UNVERIFIED"

        if is_unverified:
            status = "LEDGER_UNVERIFIED"
            primary_action = ("hold_unverified", "No payment proposed", "unverified", "sync_problem", "warning")
        elif flags:
            status = "FLAGGED"
            if has_duplicate:
                primary_action = ("freeze_payment", "Freeze payment", "freeze", "ac_unit", "error")
            elif has_math:
                primary_action = ("request_correction", "Request correction", "correct", "mail", "warning")
            elif has_policy:
                primary_action = ("manual_signoff", "Manual sign-off", "policy", "policy", "policy")
            else:
                primary_action = ("manual_review", "Manual review", "review", "flag", "warning")
        else:
            status = "READY_FOR_APPROVAL"
            primary_action = ("release_payment", "Release payment", "release", "payments", "clean")

        if status == "READY_FOR_APPROVAL":
            clean_count += 1
            clean_total += claimed
        elif status == "LEDGER_UNVERIFIED":
            # unverified is tracked separately; also counts as held/flagged for display
            flagged_count += 1
            flagged_total += claimed
        else:
            flagged_count += 1
            flagged_total += claimed

        reasons = []
        for f in flags:
            if f["type"] == "duplicate":
                reasons.append(f"Duplicate (already paid on {f['detail'].replace('Paid on ', '')})")
            elif f["type"] == "math_error":
                reasons.append(f"Math error (expected {inr(expected)}, billed {inr(claimed)})")
            elif f["type"] == "policy":
                reasons.append("Over ₹10,000 policy limit")
            elif f["type"] == "repeat_offender":
                reasons.append(f"Repeat offender ({memory['past_flags']} past flags: {memory['last_issue']})")
            elif f["type"] == "ledger_unverified":
                reasons.append("Ledger lookup failed — marked LEDGER_UNVERIFIED, no payment proposed")
        if not reasons:
            reasons.append("All checks passed")

        if any(f["type"] in ("duplicate", "math_error", "ledger_unverified") for f in flags):
            evidence_text = " | ".join(f["evidence"] for f in flags if f["type"] != "repeat_offender")
        elif flags:
            evidence_text = " | ".join(f["evidence"] for f in flags)
        else:
            evidence_text = (
                f"GST {math_result['gst_percent']:.0f}% verified "
                f"({inr(math_result['taxable_value'])} + {inr(math_result['gst_amount'])}), "
                f"0 ledger collisions, within policy limit"
            )

        action_name, action_label, group, icon, severity = primary_action
        primary = _build_action(
            batch_id, inv_id, vendor, action_name, claimed,
            action_label, group, icon, severity,
            payload={"expected_total": float(expected), "flags": [f["type"] for f in flags]},
        )
        actions.append(primary)

        # Extra proposed action: flag duplicate vendors in vendor memory.
        if has_duplicate:
            actions.append(_build_action(
                batch_id, inv_id, vendor, "flag_vendor", claimed,
                "Flag vendor in memory", "flag", "history", "repeat",
                payload={"issue": f"Duplicate invoice {inv_id} ({inr(claimed)}) · {date.today().strftime('%d %b %Y')}"},
            ))

        results.append({
            "invoice_id": inv_id,
            "vendor": vendor,
            "vendor_name": vendor,
            "invoice_date": row.get("invoice_date") or None,
            "due_date": row.get("due_date") or None,
            "qty": float(row["qty"]),
            "unit_price": float(row["unit_price"]),
            "gst_rate": float(row["gst_rate"]),
            "claimed_total": float(claimed),
            "expected_total": float(expected),
            "status": status,
            "reasons": "; ".join(reasons),
            "flags": flags,
            "evidence": evidence_text,
            "proposed_action": primary,
            "actions": [a for a in actions if a["invoice_id"] == inv_id],
            "ledger": ledger_row,
            "ledger_status": ledger_result["status"],
            "ledger_attempts": ledger_result["attempts"],
            "math": math_result,
            "vendor_memory": {
                "past_flags": memory["past_flags"],
                "last_issue": memory["last_issue"],
                "repeat_offender": memory["repeat_offender"],
            },
        })

    # ---- Activity log ------------------------------------------------
    if math_mismatches:
        inv_id, expected, claimed, delta = math_mismatches[0]
        extra = f" (+{len(math_mismatches) - 1} more)" if len(math_mismatches) > 1 else ""
        activity.append({
            "ts": _now_hms(),
            "agent": MathGstAuditorAgent.name,
            "level": "warning",
            "icon": "calculate",
            "message": (
                f"Python sandbox detected GST mismatch on {inv_id}: expected {inr(expected)}, "
                f"stated {inr(claimed)} (delta {inr(delta)}){extra}."
            ),
        })
    else:
        activity.append({
            "ts": _now_hms(),
            "agent": MathGstAuditorAgent.name,
            "level": "success",
            "icon": "check_circle",
            "message": f"Math & GST verified for all {len(rows)} invoices in Python sandbox.",
        })

    if unverified_list:
        first_inv = unverified_list[0][0]
        activity.append({
            "ts": _now_hms(),
            "agent": LedgerInvestigatorAgent.name,
            "level": "warning",
            "icon": "warning",
            "message": (
                f"Ledger query failed for {len(unverified_list)} invoice(s) after retry; "
                f"{first_inv} and others marked LEDGER_UNVERIFIED, no payment proposed."
            ),
        })
    elif duplicates:
        first = duplicates[0]
        activity.append({
            "ts": _now_hms(),
            "agent": LedgerInvestigatorAgent.name,
            "level": "error",
            "icon": "content_copy",
            "message": (
                f"Ledger Investigator flagged {first[0]} ({inr(first[2])}): matches settled "
                f"bank_ledger entry paid {first[3]}."
            ),
        })
    else:
        activity.append({
            "ts": _now_hms(),
            "agent": LedgerInvestigatorAgent.name,
            "level": "success",
            "icon": "check_circle",
            "message": f"Ledger verified {len(rows)}/{len(rows)} invoices against bank_ledger — 0 duplicates.",
        })

    if repeat_list:
        vendors_txt = ", ".join(sorted({v for v, _, _ in repeat_list}))
        activity.append({
            "ts": _now_hms(),
            "agent": VendorMemoryAgent.name,
            "level": "info",
            "icon": "history",
            "message": f"Vendor memory found repeat-offender history for {vendors_txt}.",
        })
    else:
        activity.append({
            "ts": _now_hms(),
            "agent": VendorMemoryAgent.name,
            "level": "success",
            "icon": "check_circle",
            "message": "Vendor memory check complete — no repeat offenders in this batch.",
        })

    if policy_list:
        activity.append({
            "ts": _now_hms(),
            "agent": PolicyRiskAgent.name,
            "level": "info",
            "icon": "policy",
            "message": (
                f"Policy threshold check flagged {len(policy_list)} bill(s) over ₹10,000 "
                "for human sign-off."
            ),
        })
    else:
        activity.append({
            "ts": _now_hms(),
            "agent": PolicyRiskAgent.name,
            "level": "success",
            "icon": "check_circle",
            "message": "All bills are within the ₹10,000 policy threshold.",
        })

    activity.append({
        "ts": _now_hms(),
        "agent": "Risk Scorer",
        "level": "success",
        "icon": "verified_user",
        "message": (
            f"Batch scored: {clean_count} clean ({inr(clean_total)}), {flagged_count} flagged "
            f"({inr(flagged_total)}), {unverified_count} unverified. Status AWAITING_APPROVAL — "
            "agents never move money."
        ),
    })

    # ---- Summary ----------------------------------------------------
    held_count = flagged_count - duplicate_count
    held_total = flagged_total - duplicate_total
    money_saved = duplicate_total + math_overcharge

    summary = {
        "total_count": len(results),
        "total_amount": float(total_amount),
        "clean_count": clean_count,
        "clean_total": float(clean_total),
        "flagged_count": flagged_count,
        "flagged_total": float(flagged_total),
        "duplicate_count": duplicate_count,
        "duplicate_total": float(duplicate_total),
        "math_error_count": math_error_count,
        "math_overcharge": float(math_overcharge),
        "policy_review_count": policy_review_count,
        "policy_review_total": float(policy_review_total),
        "policy_flag_count": len(policy_list),
        "repeat_offender_count": repeat_offender_count,
        "unverified_count": unverified_count,
        "unverified_total": float(unverified_total),
        "held_count": held_count,
        "held_total": float(held_total),
        "frozen_count": duplicate_count,
        "frozen_total": float(duplicate_total),
        "money_saved": float(money_saved),
        "ready_count": clean_count,
        "ready_total": float(clean_total),
    }

    # ---- Agent status details --------------------------------------
    agents = []
    for definition in AGENT_DEFS:
        item = dict(definition)
        item["status"] = "done"
        if item["key"] == "extractor":
            item["detail"] = f"Parsed {len(rows)}/{len(rows)} invoices from {source_name}"
        elif item["key"] == "math":
            item["detail"] = (
                f"{math_error_count} mismatch(es) · expected value computed in Decimal"
                if math_error_count else f"All {len(rows)} invoice totals verified in Decimal"
            )
        elif item["key"] == "ledger":
            item["detail"] = (
                f"Bank ledger sync · {len(rows) - unverified_count}/{len(rows)} verified, "
                f"{unverified_count} unverified; {duplicate_count} duplicate(s)"
            )
        elif item["key"] == "memory":
            item["detail"] = f"{repeat_offender_count} repeat-offender invoice(s) matched"
        elif item["key"] == "policy":
            item["detail"] = (
                f"{len(policy_list)} bill(s) over ₹10,000 · {clean_count} clean, {flagged_count} flagged"
            )
        agents.append(item)

    pipeline = [
        {"stage": "INGESTED", "status": "done", "label": "Extractor"},
        {"stage": "MATH_CHECKED", "status": "done", "label": "Math & GST Auditor"},
        {"stage": "LEDGER_CHECKED", "status": "done", "label": "Ledger Investigator"},
        {"stage": "RISK_SCORED", "status": "done", "label": "Vendor Memory + Policy"},
        {"stage": "AWAITING_APPROVAL", "status": "active", "label": "Awaiting human approval"},
    ]

    # ---- Deterministic CFO brief -----------------------------------
    brief = (
        f"CFO Audit Brief: Checked {len(results)} bills totaling {inr(total_amount)}. "
        f"{clean_count} clean bills ({inr(clean_total)}) ready for payout, "
        f"{flagged_count} flagged bills ({inr(flagged_total)}) held for review; "
        f"{inr(money_saved)} direct overcharge/duplicate exposure prevented."
    )
    if unverified_count:
        brief += f" {unverified_count} invoice(s) marked LEDGER_UNVERIFIED with no payment proposed."

    created_at = _now_iso()
    updated_at = created_at
    elapsed_ms = int((datetime.now() - started).total_seconds() * 1000)

    record = {
        "batch_id": batch_id,
        "source": source,
        "source_name": source_name,
        "status": "AWAITING_APPROVAL",
        "invoice_count": len(results),
        "flagged_count": flagged_count,
        "clean_count": clean_count,
        "unverified_count": unverified_count,
        "total_amount": float(total_amount),
        "summary": summary,
        "activity_log": activity,
        "agents": agents,
        "pipeline": pipeline,
        "results": results,
        "created_at": created_at,
        "updated_at": updated_at,
    }

    with get_connection() as conn:
        _save_findings(conn, batch_id, results, created_at)
        _save_proposed_actions(conn, batch_id, actions, created_at)
        _save_batch_record(conn, record)
        _audit_log(
            conn, batch_id, "audit_completed",
            f"Audit completed: {clean_count} clean, {flagged_count} flagged, "
            f"{unverified_count} unverified. Awaiting human approval.",
            amount=total_amount,
        )
        commit(conn)

    return {
        "batch_id": batch_id,
        "source": source,
        "source_name": source_name,
        "status": "AWAITING_APPROVAL",
        "results": results,
        "summary": summary,
        "agents": agents,
        "pipeline": pipeline,
        "activity_log": activity,
        "proposed_actions": actions,
        "brief": brief,
        "brief_source": "python-rule-engine",
        "created_at": created_at,
        "elapsed_ms": elapsed_ms,
        "parse_errors": parse_errors,
    }


# ---------------------------------------------------------------------------
# Batch load / approval (human gate)
# ---------------------------------------------------------------------------

def get_batch(batch_id):
    with get_connection() as conn:
        row = _query_one(conn, "SELECT * FROM audit_batches WHERE batch_id = ?", (batch_id,))
        if not row:
            return None
        actions = _query_all(
            conn,
            "SELECT * FROM proposed_actions WHERE batch_id = ? ORDER BY invoice_id, action",
            (batch_id,),
        )
        logs = _query_all(
            conn,
            "SELECT * FROM audit_log WHERE batch_id = ? ORDER BY created_at, log_id",
            (batch_id,),
        )
    actions_out = []
    for a in actions:
        stored = _parse_json(a.get("payload_json"), {})
        inner = stored.get("payload")
        payload = inner if isinstance(inner, dict) else {}
        actions_out.append({
            "action_key": a["action_key"],
            "batch_id": a["batch_id"],
            "invoice_id": a["invoice_id"],
            "vendor": a["vendor"],
            "action": a["action"],
            "amount": a["amount"],
            "status": a["status"],
            "payload": payload,
            "label": stored.get("label") or a["action"],
            "group": stored.get("group") or a["action"],
            "icon": stored.get("icon") or "pending_actions",
            "severity": stored.get("severity") or "info",
            "created_at": a.get("created_at"),
            "decided_at": a.get("decided_at"),
        })
    return {
        "batch_id": row["batch_id"],
        "source": row.get("source"),
        "source_name": row.get("source_name"),
        "status": row["status"],
        "invoice_count": row.get("invoice_count"),
        "flagged_count": row.get("flagged_count"),
        "clean_count": row.get("clean_count"),
        "unverified_count": row.get("unverified_count"),
        "total_amount": row.get("total_amount"),
        "summary": _parse_json(row.get("summary_json"), {}),
        "activity_log": _parse_json(row.get("activity_json"), []),
        "agents": _parse_json(row.get("agents_json"), []),
        "pipeline": _parse_json(row.get("pipeline_json"), []),
        "results": _parse_json(row.get("results_json"), []),
        "actions": actions_out,
        "audit_log": logs,
        "created_at": row.get("created_at"),
        "updated_at": row.get("updated_at"),
    }


def _update_action_status(conn, action_key, status):
    execute_query(
        conn,
        "UPDATE proposed_actions SET status = ?, decided_at = ? WHERE action_key = ?",
        (status, _now_iso(), action_key),
    )


def _update_batch_status(conn, batch_id, status):
    execute_query(
        conn,
        "UPDATE audit_batches SET status = ?, updated_at = ? WHERE batch_id = ?",
        (status, _now_iso(), batch_id),
    )


def approve_batch(batch_id, approved_keys=None, rejected_keys=None, actor="Finance Lead (Human)"):
    """Human approval gate. Executes only when batch status is AWAITING_APPROVAL.

    Returns (http_status, body). Every payment/action uses its unique key
    ``batch_id:invoice_id:action`` and is never executed twice.
    """
    with get_connection() as conn:
        batch = _query_one(conn, "SELECT * FROM audit_batches WHERE batch_id = ?", (batch_id,))
        if not batch:
            return 404, {"error": f"Batch {batch_id} not found"}
        if batch["status"] != "AWAITING_APPROVAL":
            return 400, {
                "error": (
                    f"Batch {batch_id} is in '{batch['status']}' status. "
                    "Actions can only run while status is AWAITING_APPROVAL."
                ),
                "status": batch["status"],
            }

        actions = _query_all(
            conn,
            "SELECT * FROM proposed_actions WHERE batch_id = ? ORDER BY invoice_id, action",
            (batch_id,),
        )
        if not actions:
            return 400, {"error": f"Batch {batch_id} has no proposed actions."}

        approved_set = set(approved_keys) if approved_keys is not None else None
        rejected_set = set(rejected_keys or [])

        # Transition to EXECUTING before any side effect.
        _update_batch_status(conn, batch_id, "EXECUTING")
        commit(conn)

        messages = []
        executed = []
        rejected = []
        skipped = []

        for raw in actions:
            key = raw["action_key"]
            action = raw["action"]
            invoice_id = raw["invoice_id"]
            vendor = raw["vendor"]
            amount = _dec(raw["amount"])
            stored = _parse_json(raw.get("payload_json"), {})
            inner = stored.get("payload")
            payload = inner if isinstance(inner, dict) else {}
            current_status = raw["status"]

            if key in rejected_set:
                if current_status == "PROPOSED":
                    _update_action_status(conn, key, "REJECTED")
                    _audit_log(
                        conn, batch_id, "action_rejected",
                        f"{actor} rejected {stored.get('label') or action} for {invoice_id} ({vendor}).",
                        invoice_id=invoice_id, vendor=vendor, amount=amount, actor=actor,
                    )
                    rejected.append(key)
                    messages.append(f"Rejected {action} for {invoice_id}.")
                continue

            should_approve = approved_set is None or key in approved_set
            if not should_approve:
                skipped.append(key)
                continue
            if current_status != "PROPOSED":
                skipped.append(key)
                continue

            # ---- Execute approved action (human-gated) ----
            if action == "release_payment":
                # Double-check invoice was clean in the stored snapshot.
                finding = _query_one(
                    conn,
                    "SELECT status FROM audit_findings WHERE batch_id = ? AND invoice_id = ?",
                    (batch_id, invoice_id),
                )
                if not finding or finding["status"] != "READY_FOR_APPROVAL":
                    _update_action_status(conn, key, "BLOCKED")
                    _audit_log(
                        conn, batch_id, "action_blocked",
                        f"Blocked payout for {invoice_id}: snapshot status is not READY_FOR_APPROVAL.",
                        invoice_id=invoice_id, vendor=vendor, amount=amount, actor="LedgerLens guard",
                    )
                    messages.append(f"Blocked payout for {invoice_id} (not clean at snapshot).")
                    continue
                today = date.today().isoformat()
                if _is_sqlite_conn(conn):
                    ledger_sql = "INSERT OR REPLACE INTO bank_ledger VALUES (?, ?, ?, ?)"
                else:
                    ledger_sql = (
                        "INSERT INTO bank_ledger (invoice_id, vendor_name, amount_paid, paid_date) "
                        "VALUES (?, ?, ?, ?) ON CONFLICT (invoice_id) DO UPDATE SET "
                        "vendor_name = EXCLUDED.vendor_name, amount_paid = EXCLUDED.amount_paid, "
                        "paid_date = EXCLUDED.paid_date"
                    )
                execute_query(
                    conn,
                    ledger_sql,
                    (invoice_id, vendor, float(amount), today),
                )
                _update_action_status(conn, key, "EXECUTED")
                msg = f"Released payout of {inr(amount)} for {invoice_id} ({vendor})."
                messages.append(msg)
                _audit_log(
                    conn, batch_id, "payment_released", msg,
                    invoice_id=invoice_id, vendor=vendor, amount=amount, actor=actor,
                )
                executed.append(key)

            elif action == "freeze_payment":
                _update_action_status(conn, key, "EXECUTED")
                msg = f"Froze payment for duplicate {invoice_id} ({inr(amount)})."
                messages.append(msg)
                _audit_log(
                    conn, batch_id, "payment_frozen", msg,
                    invoice_id=invoice_id, vendor=vendor, amount=amount, actor=actor,
                )
                executed.append(key)

            elif action == "request_correction":
                _update_action_status(conn, key, "EXECUTED")
                msg = f"Dispatched correction request for {invoice_id} to {vendor}."
                messages.append(msg)
                _audit_log(
                    conn, batch_id, "correction_requested", msg,
                    invoice_id=invoice_id, vendor=vendor, amount=amount, actor=actor,
                )
                executed.append(key)

            elif action == "manual_signoff":
                _update_action_status(conn, key, "EXECUTED")
                msg = f"Recorded manual sign-off hold for {invoice_id} ({vendor})."
                messages.append(msg)
                _audit_log(
                    conn, batch_id, "manual_signoff_recorded", msg,
                    invoice_id=invoice_id, vendor=vendor, amount=amount, actor=actor,
                )
                executed.append(key)

            elif action in ("hold_unverified", "manual_review"):
                _update_action_status(conn, key, "EXECUTED")
                label = "LEDGER_UNVERIFIED hold" if action == "hold_unverified" else "manual review"
                msg = f"Recorded {label} for {invoice_id} ({vendor}); no payment proposed."
                messages.append(msg)
                _audit_log(
                    conn, batch_id, "held_for_review", msg,
                    invoice_id=invoice_id, vendor=vendor, amount=amount, actor=actor,
                )
                executed.append(key)

            elif action == "flag_vendor":
                issue = payload.get("issue") or stored.get("issue") or f"Flagged during batch {batch_id} audit"
                mem = _query_one(
                    conn,
                    "SELECT past_flags, last_issue FROM vendor_memory WHERE vendor_name = ?",
                    (vendor,),
                )
                if mem:
                    past = int(mem.get("past_flags") or 0)
                    last = mem.get("last_issue") or ""
                    new_past = past if invoice_id and invoice_id in last else past + 1
                    execute_query(
                        conn,
                        "UPDATE vendor_memory SET past_flags = ?, last_issue = ? WHERE vendor_name = ?",
                        (new_past, issue, vendor),
                    )
                else:
                    execute_query(
                        conn,
                        "INSERT INTO vendor_memory (vendor_name, past_flags, last_issue) VALUES (?, ?, ?)",
                        (vendor, 1, issue),
                    )
                _update_action_status(conn, key, "EXECUTED")
                msg = f"Flagged {vendor} in vendor memory."
                messages.append(msg)
                _audit_log(
                    conn, batch_id, "vendor_flagged", msg,
                    invoice_id=invoice_id, vendor=vendor, amount=amount, actor=actor,
                )
                executed.append(key)

            else:
                _update_action_status(conn, key, "EXECUTED")
                msg = f"Recorded action {action} for {invoice_id}."
                messages.append(msg)
                _audit_log(
                    conn, batch_id, "action_executed", msg,
                    invoice_id=invoice_id, vendor=vendor, amount=amount, actor=actor,
                )
                executed.append(key)

        # Final batch status: REPORTED once human review is submitted.
        _update_batch_status(conn, batch_id, "REPORTED")
        _audit_log(
            conn, batch_id, "batch_reported",
            f"Batch {batch_id} marked REPORTED after human approval by {actor}.",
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
        "status": "REPORTED",
        "messages": messages,
        "executed_keys": executed,
        "rejected_keys": rejected,
        "skipped_keys": skipped,
        "audit_log": logs,
    }


def _is_sqlite_conn(conn):
    try:
        import sqlite3
        return isinstance(conn, sqlite3.Connection)
    except Exception:
        return True
