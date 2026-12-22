"""Read-only chat tools for Ask LedgerLens.

Every data-reading function uses the db.py abstraction layer which supports
both SQLite (local) and Neon Postgres (production). The only write in this
module is ``propose_payment``, which inserts into the ``proposals`` table
and never touches ``bank_ledger``, ``vendor_memory`` or any audit/payment table.
"""

import calendar
import csv
import os
import re
import uuid
from datetime import date, datetime
from pathlib import Path

from db import get_connection, execute_query, fetch_all, fetch_one, commit

DB_PATH = os.getenv("LEDGERLENS_DB", "data/bank_ledger.db")
BASE_DIR = Path(__file__).resolve().parent


# ---------------------------------------------------------------------------
# Connections and small helpers
# ---------------------------------------------------------------------------
def _connect():
    """Open a database connection (read-write if needed, read-only otherwise)."""
    return get_connection()


def _rows(cur):
    return [dict(row) for row in cur.fetchall()]


def _latest_batch(cur):
    row = cur.execute(
        "SELECT batch_id FROM audit_findings ORDER BY created_at DESC, rowid DESC LIMIT 1"
    ).fetchone()
    return row["batch_id"] if row else None


def _latest_finding(cur, invoice_id):
    return cur.execute(
        """
        SELECT * FROM audit_findings
        WHERE invoice_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
        """,
        (invoice_id,),
    ).fetchone()


def _norm(value):
    return re.sub(r"[^a-z0-9]", "", (value or "").lower())


def _vendor_names(cur):
    rows = cur.execute(
        """
        SELECT vendor_name AS name FROM bank_ledger
        UNION SELECT vendor AS name FROM audit_findings
        UNION SELECT vendor_name AS name FROM vendor_memory
        """
    ).fetchall()
    return sorted({r["name"] for r in rows if r["name"]})


def _resolve_vendor(cur, vendor):
    """Return (canonical_name, candidates). candidates non-empty means ambiguous."""
    vendor = (vendor or "").strip()
    if not vendor:
        return None, []
    names = _vendor_names(cur)

    exact = [n for n in names if n.lower() == vendor.lower()]
    if len(exact) == 1:
        return exact[0], []

    norm = _norm(vendor)
    if norm:
        matches = [n for n in names if norm == _norm(n) or norm in _norm(n)]
        if len(matches) == 1:
            return matches[0], []
        if len(matches) > 1:
            return None, matches
    return None, []


def _invoice_metadata():
    """Read invoice/due dates from the workspace CSVs (never executes text)."""
    merged = {}
    # Uploaded file first, then workspace sample as fallback.
    for name in ("uploaded_invoices.csv", "invoices.csv"):
        path = BASE_DIR / "data" / name
        if not path.exists():
            continue
        try:
            with path.open(newline="", encoding="utf-8") as fh:
                for row in csv.DictReader(fh):
                    inv = (row.get("invoice_id") or "").strip()
                    if not inv or inv in merged:
                        continue
                    merged[inv] = {
                        "invoice_date": row.get("invoice_date") or row.get("date"),
                        "due_date": row.get("due_date"),
                    }
        except (OSError, csv.Error):
            continue
    return merged


# ---------------------------------------------------------------------------
# Tool: explain_finding
# ---------------------------------------------------------------------------
def explain_finding(invoice_id):
    """Return the audit finding, duplicate ledger row and vendor's last payments."""
    invoice_id = (invoice_id or "").strip().upper()
    with get_connection() as conn:
        cur = conn.cursor()

        finding = _latest_finding(cur, invoice_id)
        if not finding:
            return {
                "tool": "explain_finding",
                "invoice_id": invoice_id,
                "found": False,
                "message": "No stored audit finding for this invoice. Run an audit first.",
                "evidence": [],
            }

        finding = dict(finding)
        vendor = finding["vendor"]
        ledger_row = cur.execute(
            "SELECT * FROM bank_ledger WHERE invoice_id = ?", (invoice_id,)
        ).fetchone()
        ledger_row = dict(ledger_row) if ledger_row else None

        previous = _rows(
            cur.execute(
                """
                SELECT invoice_id, vendor_name, amount_paid, paid_date
                FROM bank_ledger
                WHERE vendor_name = ? AND invoice_id <> ?
                ORDER BY paid_date DESC, invoice_id DESC
                LIMIT 5
                """,
                (vendor, invoice_id),
            )
        )
        memory = cur.execute(
            "SELECT * FROM vendor_memory WHERE vendor_name = ?", (vendor,)
        ).fetchone()
        memory = dict(memory) if memory else None
        meta = _invoice_metadata().get(invoice_id, {})

    previous_amount = previous[0]["amount_paid"] if previous else None
    drift = None
    if previous_amount:
        drift = {
            "previous_invoice_id": previous[0]["invoice_id"],
            "previous_amount": previous_amount,
            "difference": round(finding["claimed_total"] - previous_amount, 2),
            "percent_change": round(
                (finding["claimed_total"] - previous_amount) / previous_amount * 100, 2
            ),
        }

    evidence = [{"source": "audit_findings", **finding}]
    if ledger_row:
        evidence.append({"source": "bank_ledger", **ledger_row})
    for row in previous:
        evidence.append({"source": "bank_ledger_history", **row})
    if memory:
        evidence.append({"source": "vendor_memory", **memory})

    return {
        "tool": "explain_finding",
        "invoice_id": invoice_id,
        "found": True,
        "finding": finding,
        "ledger_row": ledger_row,
        "previous_payments": previous,
        "previous_payment_count": len(previous),
        "price_drift": drift,
        "vendor_memory": memory,
        "invoice_date": meta.get("invoice_date"),
        "due_date": meta.get("due_date"),
        "evidence": evidence,
    }


# ---------------------------------------------------------------------------
# Tool: get_vendor_summary
# ---------------------------------------------------------------------------
def get_vendor_summary(vendor):
    """Totals, recent payments, latest pending bills and memory for a vendor."""
    with get_connection() as conn:
        cur = conn.cursor()

        canonical, candidates = _resolve_vendor(cur, vendor)
        if not canonical:
            evidence = [{"source": "vendor_match", "vendor_name": c} for c in candidates]
            return {
                "tool": "get_vendor_summary",
                "vendor": vendor,
                "found": False,
                "ambiguous": bool(candidates),
                "candidates": candidates,
                "evidence": evidence,
            }

        totals = cur.execute(
            """
            SELECT COUNT(*) AS payment_count, COALESCE(SUM(amount_paid), 0) AS total_paid
            FROM bank_ledger WHERE vendor_name = ?
            """,
            (canonical,),
        ).fetchone()
        payments = _rows(
            cur.execute(
                """
                SELECT invoice_id, vendor_name, amount_paid, paid_date
                FROM bank_ledger WHERE vendor_name = ?
                ORDER BY paid_date DESC, invoice_id DESC
                LIMIT 10
                """,
                (canonical,),
            )
        )

        batch_id = _latest_batch(cur)
        pending = []
        if batch_id:
            pending = _rows(
                cur.execute(
                    """
                    SELECT * FROM audit_findings
                    WHERE batch_id = ? AND vendor = ?
                    ORDER BY invoice_id
                    """,
                    (batch_id, canonical),
                )
            )
            # Bills approved after the snapshot are already in bank_ledger.
            if pending:
                ids = [row["invoice_id"] for row in pending]
                paid_ids = {
                    row["invoice_id"]
                    for row in cur.execute(
                        f"SELECT invoice_id FROM bank_ledger WHERE invoice_id IN ({','.join('?' * len(ids))})",
                        ids,
                    )
                }
                pending = [row for row in pending if row["invoice_id"] not in paid_ids]

        memory = cur.execute(
            "SELECT * FROM vendor_memory WHERE vendor_name = ?", (canonical,)
        ).fetchone()
        memory = dict(memory) if memory else None

    meta = _invoice_metadata()
    for row in pending:
        row.update(meta.get(row["invoice_id"], {}))

    evidence = []
    for row in payments:
        evidence.append({"source": "bank_ledger", **row})
    for row in pending:
        evidence.append({"source": "audit_findings", **row})
    if memory:
        evidence.append({"source": "vendor_memory", **memory})

    return {
        "tool": "get_vendor_summary",
        "vendor": canonical,
        "found": True,
        "ambiguous": False,
        "payment_count": totals["payment_count"],
        "total_paid": round(float(totals["total_paid"]), 2),
        "payments": payments,
        "pending_count": len(pending),
        "pending_bills": pending,
        "memory": memory,
        "evidence": evidence,
    }


# ---------------------------------------------------------------------------
# Tool: list_pending
# ---------------------------------------------------------------------------
def list_pending():
    """Flagged and clean bills from the most recent audit, with due dates."""
    with get_connection() as conn:
        cur = conn.cursor()
        batch_id = _latest_batch(cur)
        if not batch_id:
            return {
                "tool": "list_pending",
                "batch_id": None,
                "found": False,
                "pending_count": 0,
                "bills": [],
                "message": "No audit has been stored yet. Run an audit first.",
                "evidence": [],
            }

        bills = _rows(
            cur.execute(
                """
                SELECT * FROM audit_findings
                WHERE batch_id = ?
                ORDER BY CASE status WHEN 'FLAGGED' THEN 0 ELSE 1 END, invoice_id
                """,
                (batch_id,),
            )
        )

        # A bill can be approved after the audit snapshot was taken. bank_ledger is
        # the source of truth for "already paid", so drop those from pending.
        settled_id = [b["invoice_id"] for b in bills] or [""]
        unique_ids = list(set(settled_id))
        paid = {
            row["invoice_id"]: row
            for row in _rows(
                cur.execute(
                    f"""
                    SELECT invoice_id, amount_paid, paid_date FROM bank_ledger
                    WHERE invoice_id IN ({','.join('?' * len(unique_ids))})
                    """,
                    tuple(unique_ids),
                )
            )
        }

    today = date.today().isoformat()
    meta = _invoice_metadata()
    for row in bills:
        row.update(meta.get(row["invoice_id"], {}))
        row["overdue"] = bool(row.get("due_date") and row["due_date"] < today)

    settled = [b for b in bills if b["invoice_id"] in paid]
    pending = [b for b in bills if b["invoice_id"] not in paid]

    # A bill that was clean (READY_FOR_APPROVAL) at audit time and is now in
    # bank_ledger was paid after the audit snapshot. Duplicates were already
    # FLAGGED at snapshot time. Comparing audit status avoids clock/date skew
    # between a stored snapshot and a recorded payment date.
    settled_since = [
        b for b in settled
        if b.get("status") == "READY_FOR_APPROVAL"
    ]

    flagged = [b for b in pending if b["status"] == "FLAGGED"]
    ready = [b for b in pending if b["status"] == "READY_FOR_APPROVAL"]
    return {
        "tool": "list_pending",
        "batch_id": batch_id,
        "found": True,
        "pending_count": len(pending),
        "flagged_count": len(flagged),
        "ready_count": len(ready),
        "overdue_count": sum(1 for b in pending if b["overdue"]),
        "settled_count": len(settled),
        "settled_since_count": len(settled_since),
        "settled": [{**row, "payment": paid[row["invoice_id"]]} for row in settled],
        "bills": pending,
        "evidence": [{"source": "audit_findings", **row} for row in pending]
        + [
            {"source": "bank_ledger", **paid[row["invoice_id"]], "audit_status": row["status"]}
            for row in settled
        ],
    }


# ---------------------------------------------------------------------------
# Tool: get_payment_history
# ---------------------------------------------------------------------------
def get_payment_history(vendor, from_date, to_date):
    """Settled payments for one vendor inside an inclusive date range."""
    with get_connection() as conn:
        cur = conn.cursor()
        canonical, candidates = _resolve_vendor(cur, vendor)
        if not canonical:
            return {
                "tool": "get_payment_history",
                "vendor": vendor,
                "found": False,
                "ambiguous": bool(candidates),
                "candidates": candidates,
                "evidence": [{"source": "vendor_match", "vendor_name": c} for c in candidates],
            }

        payments = _rows(
            cur.execute(
                """
                SELECT invoice_id, vendor_name, amount_paid, paid_date
                FROM bank_ledger
                WHERE vendor_name = ? AND paid_date >= ? AND paid_date <= ?
                ORDER BY paid_date DESC, invoice_id DESC
                """,
                (canonical, from_date, to_date),
            )
        )

    total = round(sum(float(p["amount_paid"]) for p in payments), 2)
    return {
        "tool": "get_payment_history",
        "vendor": canonical,
        "found": True,
        "from_date": from_date,
        "to_date": to_date,
        "payment_count": len(payments),
        "total_paid": total,
        "payments": payments,
        "evidence": [{"source": "bank_ledger", **p} for p in payments],
    }


# ---------------------------------------------------------------------------
# Tool: get_next_emi
# ---------------------------------------------------------------------------
def _next_due_date(due_day, today):
    year, month = today.year, today.month
    last_day = calendar.monthrange(year, month)[1]
    day = min(max(int(due_day), 1), last_day)
    candidate = date(year, month, day)
    if candidate < today:
        month += 1
        if month > 12:
            month = 1
            year += 1
        last_day = calendar.monthrange(year, month)[1]
        candidate = date(year, month, min(max(int(due_day), 1), last_day))
    return candidate


def get_next_emi():
    """Next loan EMI date and amount. Reports dates/amounts only, no advice."""
    with get_connection() as conn:
        cur = conn.cursor()
        loans = _rows(cur.execute("SELECT * FROM loans ORDER BY loan_id"))

    today = date.today()
    upcoming = []
    for loan in loans:
        due = _next_due_date(loan["due_day"], today)
        upcoming.append({
            **loan,
            "next_due_date": due.isoformat(),
            "days_until_due": (due - today).days,
        })
    upcoming.sort(key=lambda item: item["next_due_date"])
    return {
        "tool": "get_next_emi",
        "found": bool(upcoming),
        "today": today.isoformat(),
        "loan_count": len(upcoming),
        "next": upcoming[0] if upcoming else None,
        "upcoming": upcoming,
        "evidence": [{"source": "loans", **row} for row in upcoming],
    }


# ---------------------------------------------------------------------------
# Tool: propose_payment  (the ONLY chat write, and only to proposals)
# ---------------------------------------------------------------------------
def propose_payment(invoice_id):
    """Create a PROPOSAL row. Never pays, never writes to bank_ledger."""
    invoice_id = (invoice_id or "").strip().upper()

    with get_connection() as conn:
        cur = conn.cursor()
        finding = _latest_finding(cur, invoice_id)
        paid = cur.execute(
            "SELECT invoice_id FROM bank_ledger WHERE invoice_id = ?", (invoice_id,)
        ).fetchone()

        if not finding:
            return {
                "tool": "propose_payment",
                "invoice_id": invoice_id,
                "created": False,
                "message": "No audit finding for this invoice, so no proposal was created.",
                "evidence": [],
            }
        if paid:
            return {
                "tool": "propose_payment",
                "invoice_id": invoice_id,
                "created": False,
                "already_paid": True,
                "message": "This invoice is already settled in bank_ledger. No proposal created.",
                "evidence": [{"source": "bank_ledger", "invoice_id": invoice_id}],
            }

        finding = dict(finding)
        existing = cur.execute(
            "SELECT * FROM proposals WHERE invoice_id = ? AND status = 'PROPOSED'",
            (invoice_id,),
        ).fetchone()
        if existing:
            proposal = {
                "proposal_id": existing[0],
                "invoice_id": existing[1],
                "vendor": existing[2],
                "amount": existing[3],
                "status": existing[4],
                "created_at": existing[5],
            }
            return {
                "tool": "propose_payment",
                "invoice_id": invoice_id,
                "created": True,
                "duplicate_proposal": True,
                "proposal": proposal,
                "message": "A proposal already exists and is waiting on the approval screen.",
                "evidence": [{"source": "proposals", **proposal}],
            }

        proposal = {
            "proposal_id": f"PROP-{uuid.uuid4().hex[:8].upper()}",
            "invoice_id": invoice_id,
            "vendor": finding["vendor"],
            "amount": finding["claimed_total"],
            "status": "PROPOSED",
            "created_at": datetime.now().isoformat(timespec="seconds"),
        }
        cur.execute(
            "INSERT INTO proposals VALUES (?, ?, ?, ?, ?, ?)",
            (
                proposal["proposal_id"],
                proposal["invoice_id"],
                proposal["vendor"],
                proposal["amount"],
                proposal["status"],
                proposal["created_at"],
            ),
        )
        commit(conn)
        return {
            "tool": "propose_payment",
            "invoice_id": invoice_id,
            "created": True,
            "proposal": proposal,
            "message": "Proposal created for human approval. No payment was made.",
            "evidence": [{"source": "proposals", **proposal}],
        }


def list_vendors():
    """Distinct vendor names known to the ledger, findings or memory."""
    with get_connection() as conn:
        cur = conn.cursor()
        return _vendor_names(cur)


def list_proposals():
    """Proposals created from chat, for display on the approval screen."""
    with get_connection() as conn:
        cur = conn.cursor()
        rows = _rows(
            cur.execute(
                "SELECT * FROM proposals ORDER BY created_at DESC, proposal_id DESC"
            )
        )
    return {"proposals": rows, "count": len(rows)}
