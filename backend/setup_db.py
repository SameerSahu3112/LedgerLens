import os
import sys
import sqlite3
import uuid
from datetime import datetime
from decimal import Decimal

# Load environment variables from .env if present
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

from neon_config import neon_config

DB_PATH = os.getenv("LEDGERLENS_DB", None)
if DB_PATH is None:
    # Try backend/data/ first (when run from root), then root/data/ (when run from backend/)
    backend_data = os.path.join(os.path.dirname(__file__), "data", "bank_ledger.db")
    root_data = os.path.join(os.path.dirname(os.path.dirname(__file__)), "data", "bank_ledger.db")
    if os.path.exists(backend_data):
        DB_PATH = backend_data
    elif os.path.exists(root_data):
        DB_PATH = root_data
    else:
        DB_PATH = backend_data  # Default to backend/data for new installs

# The demo batch lives in frontend/app.js (DEMO_BATCH_21). It is mirrored here
# as synthetic rows so the read-only chat can explain the batch that is on
# screen even before the user uploads a CSV. Keep the two in sync.
DEMO_BATCH_ID = "LL-2026-084"
DEMO_FINDING_CREATED_AT = "2026-12-12T00:00:00.000000"
DEMO_CLEAN = "All checks passed"
DEMO_FINDINGS = [
    ("INV-2041", "Sharma Traders", 18400.0, 18400.0, "FLAGGED",
     "Duplicate (already paid on 2026-12-06); Repeat offender (2 past flags)"),
    ("INV-2048", "Kaveri Cloud Services", 13800.0, 11800.0, "FLAGGED",
     "Math error (expected ₹11,800.00, billed ₹13,800.00)"),
    ("INV-2052", "Narmada Office Supplies", 12400.0, 12400.0, "FLAGGED",
     "Over ₹10,000 policy limit"),
    ("INV-2039", "BluePeak Telecom", 4200.0, 4200.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2040", "Vayu Courier Express", 3150.0, 3150.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2042", "Deccan Paper Mill", 2950.0, 2950.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2043", "Surya Stationery", 2360.0, 2360.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2044", "Indus Facility Care", 3540.0, 3540.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2045", "Lotus Print Studio", 2360.0, 2360.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2046", "Metro Pantry Foods", 1900.0, 1900.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2047", "Aravalli Hardware", 2596.0, 2596.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2049", "Kaveri Cloud Services", 2360.0, 2360.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2050", "Zenith Broadband", 2000.0, 2000.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2051", "Ganga Packaging", 2124.0, 2124.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2053", "Vayu Courier Express", 1770.0, 1770.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2054", "BluePeak Telecom", 1770.0, 1770.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2055", "Apex Cables", 2360.0, 2360.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2056", "Narmada Office Supplies", 1770.0, 1770.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2057", "Surya Stationery", 1699.0, 1699.2, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2058", "Indus Facility Care", 1652.0, 1652.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
    ("INV-2059", "Metro Pantry Foods", 1439.0, 1439.0, "READY_FOR_APPROVAL", DEMO_CLEAN),
]

# Production / P&L / reinvestment seed data (synthetic only).
PRODUCTION_BATCHES = [
    ("PB-2026-001", "Eco Notebooks", 1000, 50, "2026-12-10"),
    ("PB-2026-002", "Premium Folders", 500, 100, "2026-12-11"),
    ("PB-2026-003", "Defective Widgets", 200, 80, "2026-12-12"),
]

# Links approved/paid invoices to production batches as material cost.
# Only invoices already in bank_ledger (settled/paid) may be linked.
MATERIAL_LOTS = [
    ("PB-2026-001", "INV-100", 11800.0),   # PrintHub paper
    ("PB-2026-001", "INV-090", 9800.0),    # PrintHub paper (earlier)
    ("PB-2026-002", "INV-102", 4720.0),    # CloudHost printing
    ("PB-2026-002", "INV-080", 6200.0),    # FastLogistics delivery
    ("PB-2026-003", "INV-070", 4400.0),    # PaperWorks
]

LABOUR_ENTRIES = [
    ("PB-2026-001", "Printing Team", 40.0, 10.0, 200.0),   # 40 reg + 10 OT
    ("PB-2026-002", "Printing Team", 25.0, 5.0, 200.0),    # 25 reg + 5 OT
    ("PB-2026-003", "Assembly Team", 30.0, 0.0, 200.0),    # 30 reg + 0 OT
]

UTILITY_BILLS = [
    ("PB-2026-001", "Electricity", 500.0, 8.0, 500.0, "Dec 2026"),
    ("PB-2026-001", "Water", 50.0, 15.0, 100.0, "Dec 2026"),
    ("PB-2026-002", "Electricity", 200.0, 8.0, 300.0, "Dec 2026"),
    ("PB-2026-002", "Water", 30.0, 15.0, 80.0, "Dec 2026"),
    ("PB-2026-003", "Electricity", 100.0, 8.0, 200.0, "Dec 2026"),
]

OVERHEADS = [
    ("PB-2026-001", "Rent", 5000.0, 1),       # shared
    ("PB-2026-001", "Maintenance", 2000.0, 0), # not shared
    ("PB-2026-002", "Transport", 3000.0, 1),  # shared
    ("PB-2026-002", "Packaging", 1500.0, 0),  # not shared
    ("PB-2026-003", "Maintenance", 1000.0, 0), # not shared
]

SALES = [
    ("PB-2026-001", "Corporate Client A", 900, 60.0, "2026-12-15", "B2B"),
    ("PB-2026-001", "Retail Customer B", 50, 65.0, "2026-12-16", "B2C"),
    ("PB-2026-002", "Office Depot C", 300, 80.0, "2026-12-15", "B2B"),
    ("PB-2026-002", "Walk-in Customer D", 50, 85.0, "2026-12-16", "B2C"),
    ("PB-2026-003", "Distributor E", 100, 60.0, "2026-12-15", "B2B"),
]

CUSTOMER_FEEDBACK = [
    ("S-2026-001", 4, "Delivery was late but quality ok", "late delivery"),
    ("S-2026-002", 5, "Great packaging, no damage", "packaging"),
    ("S-2026-003", 3, "Inconsistent quality between batches", "inconsistent quality"),
    ("S-2026-004", 2, "Late delivery again, very frustrated", "late delivery"),
    ("S-2026-005", 4, "Product quality varies too much", "inconsistent quality"),
    ("S-2026-006", 5, "Packaging protected items well", "packaging"),
    ("S-2026-007", 3, "Quality not consistent", "inconsistent quality"),
    ("S-2026-008", 5, "Excellent service and quality", "good service"),
    ("S-2026-009", 2, "Late and damaged packaging", "late delivery"),
    ("S-2026-010", 4, "Good quality overall", "good service"),
]

INVESTMENT_PROPOSALS = [
    ("Quality inspection machine", 50000.0, "Reduce defects by ~40%", "PROPOSED"),
    ("Packaging upgrade", 30000.0, "Reduce damage by ~50%", "PROPOSED"),
    ("Supplier change for raw paper", 0.0, "Improve material consistency", "PROPOSED"),
]

# Overtime multiplier config (default documented in code).
OVERTIME_MULTIPLIER = 1.5


# ---------------------------------------------------------------------------
# Connection helpers
# ---------------------------------------------------------------------------

def _get_conn():
    """Get a database connection based on DB_BACKEND setting."""
    if neon_config.is_neon_enabled:
        import psycopg2
        from psycopg2.extras import RealDictCursor
        params = neon_config.get_neon_connection_params()
        return psycopg2.connect(**params)
    else:
        import sqlite3
        parent = os.path.dirname(DB_PATH)
        if parent:
            os.makedirs(parent, exist_ok=True)
        conn = sqlite3.connect(DB_PATH)
        conn.row_factory = sqlite3.Row
        return conn


def _placeholder(conn):
    """Return the parameter placeholder for the current backend."""
    if neon_config.is_neon_enabled:
        return "%s"
    return "?"


def _execute_many(conn, query, rows):
    """Execute many rows with the correct placeholder for the backend."""
    cur = conn.cursor()
    placeholder = _placeholder(conn)
    pg_query = query.replace("?", placeholder)
    cur.executemany(pg_query, rows)
    return cur


def _execute_one(conn, query, params=None):
    """Execute one row with the correct placeholder for the backend."""
    cur = conn.cursor()
    placeholder = _placeholder(conn)
    pg_query = query.replace("?", placeholder)
    if params:
        cur.execute(pg_query, params)
    else:
        cur.execute(pg_query)
    return cur


def _init_sqlite(cur):
    """Create all tables in SQLite."""
    cur.execute("""
    CREATE TABLE IF NOT EXISTS bank_ledger (
        invoice_id TEXT PRIMARY KEY,
        vendor_name TEXT,
        amount_paid REAL,
        paid_date TEXT
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS vendor_memory (
        vendor_name TEXT PRIMARY KEY,
        past_flags INTEGER,
        last_issue TEXT
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS audit_findings (
        batch_id TEXT NOT NULL,
        invoice_id TEXT NOT NULL,
        vendor TEXT,
        claimed_total REAL,
        expected_total REAL,
        status TEXT,
        reasons TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (batch_id, invoice_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS loans (
        loan_id TEXT PRIMARY KEY,
        lender TEXT,
        emi_amount REAL,
        due_day INTEGER,
        outstanding REAL
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS proposals (
        proposal_id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL,
        vendor TEXT,
        amount REAL,
        status TEXT NOT NULL DEFAULT 'PROPOSED',
        created_at TEXT NOT NULL
    )
    """)

    # Production / P&L / reinvestment tables
    cur.execute("""
    CREATE TABLE IF NOT EXISTS production_batches (
        batch_id TEXT PRIMARY KEY,
        product TEXT NOT NULL,
        units_produced INTEGER NOT NULL DEFAULT 0,
        units_defective INTEGER NOT NULL DEFAULT 0,
        batch_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'COSTED'
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS material_lots (
        lot_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        invoice_id TEXT NOT NULL,
        amount REAL NOT NULL,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS labour_entries (
        entry_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        team TEXT NOT NULL,
        regular_hours REAL NOT NULL DEFAULT 0,
        overtime_hours REAL NOT NULL DEFAULT 0,
        rate REAL NOT NULL DEFAULT 0,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS utility_bills (
        bill_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        utility_type TEXT NOT NULL,
        units REAL NOT NULL DEFAULT 0,
        rate REAL NOT NULL DEFAULT 0,
        fixed_charge REAL NOT NULL DEFAULT 0,
        period TEXT NOT NULL,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS overheads (
        overhead_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        category TEXT NOT NULL,
        amount REAL NOT NULL DEFAULT 0,
        shared INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS sales (
        sale_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        customer TEXT NOT NULL,
        units_sold INTEGER NOT NULL DEFAULT 0,
        price REAL NOT NULL DEFAULT 0,
        sale_date TEXT NOT NULL,
        channel TEXT NOT NULL,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS customer_feedback (
        feedback_id TEXT PRIMARY KEY,
        sale_id TEXT NOT NULL,
        rating INTEGER NOT NULL,
        text TEXT NOT NULL,
        theme TEXT NOT NULL,
        FOREIGN KEY (sale_id) REFERENCES sales(sale_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS investment_proposals (
        proposal_id TEXT PRIMARY KEY,
        option TEXT NOT NULL,
        estimated_cost REAL NOT NULL DEFAULT 0,
        expected_impact TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PROPOSED',
        created_at TEXT NOT NULL
    )
    """)

    # Vendor audit batch lifecycle, proposed actions and append-only audit log
    cur.execute("""
    CREATE TABLE IF NOT EXISTS audit_batches (
        batch_id TEXT PRIMARY KEY,
        source TEXT,
        source_name TEXT,
        status TEXT NOT NULL,
        invoice_count INTEGER NOT NULL DEFAULT 0,
        flagged_count INTEGER NOT NULL DEFAULT 0,
        clean_count INTEGER NOT NULL DEFAULT 0,
        unverified_count INTEGER NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        summary_json TEXT,
        activity_json TEXT,
        agents_json TEXT,
        pipeline_json TEXT,
        results_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS proposed_actions (
        action_key TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        invoice_id TEXT,
        vendor TEXT,
        action TEXT NOT NULL,
        amount REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'PROPOSED',
        payload_json TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS audit_log (
        log_id TEXT PRIMARY KEY,
        batch_id TEXT,
        actor TEXT,
        action TEXT NOT NULL,
        invoice_id TEXT,
        vendor TEXT,
        amount REAL NOT NULL DEFAULT 0,
        message TEXT,
        created_at TEXT NOT NULL
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS production_ai_runs (
        batch_id TEXT PRIMARY KEY,
        product TEXT,
        units_produced INTEGER NOT NULL DEFAULT 0,
        units_defective INTEGER NOT NULL DEFAULT 0,
        batch_date TEXT,
        status TEXT NOT NULL DEFAULT 'AWAITING_APPROVAL',
        result_json TEXT,
        activity_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
    """)


def _init_neon(cur):
    """Create all tables in Neon Postgres."""
    cur.execute("""
    CREATE TABLE IF NOT EXISTS bank_ledger (
        invoice_id TEXT PRIMARY KEY,
        vendor_name TEXT,
        amount_paid DOUBLE PRECISION,
        paid_date TEXT
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS vendor_memory (
        vendor_name TEXT PRIMARY KEY,
        past_flags INTEGER,
        last_issue TEXT
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS audit_findings (
        batch_id TEXT NOT NULL,
        invoice_id TEXT NOT NULL,
        vendor TEXT,
        claimed_total DOUBLE PRECISION,
        expected_total DOUBLE PRECISION,
        status TEXT,
        reasons TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (batch_id, invoice_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS loans (
        loan_id TEXT PRIMARY KEY,
        lender TEXT,
        emi_amount DOUBLE PRECISION,
        due_day INTEGER,
        outstanding DOUBLE PRECISION
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS proposals (
        proposal_id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL,
        vendor TEXT,
        amount DOUBLE PRECISION,
        status TEXT NOT NULL DEFAULT 'PROPOSED',
        created_at TEXT NOT NULL
    )
    """)

    # Production / P&L / reinvestment tables
    cur.execute("""
    CREATE TABLE IF NOT EXISTS production_batches (
        batch_id TEXT PRIMARY KEY,
        product TEXT NOT NULL,
        units_produced INTEGER NOT NULL DEFAULT 0,
        units_defective INTEGER NOT NULL DEFAULT 0,
        batch_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'COSTED'
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS material_lots (
        lot_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        invoice_id TEXT NOT NULL,
        amount DOUBLE PRECISION NOT NULL,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS labour_entries (
        entry_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        team TEXT NOT NULL,
        regular_hours DOUBLE PRECISION NOT NULL DEFAULT 0,
        overtime_hours DOUBLE PRECISION NOT NULL DEFAULT 0,
        rate DOUBLE PRECISION NOT NULL DEFAULT 0,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS utility_bills (
        bill_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        utility_type TEXT NOT NULL,
        units DOUBLE PRECISION NOT NULL DEFAULT 0,
        rate DOUBLE PRECISION NOT NULL DEFAULT 0,
        fixed_charge DOUBLE PRECISION NOT NULL DEFAULT 0,
        period TEXT NOT NULL,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS overheads (
        overhead_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        category TEXT NOT NULL,
        amount DOUBLE PRECISION NOT NULL DEFAULT 0,
        shared INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS sales (
        sale_id TEXT PRIMARY KEY,
        production_batch_id TEXT NOT NULL,
        customer TEXT NOT NULL,
        units_sold INTEGER NOT NULL DEFAULT 0,
        price DOUBLE PRECISION NOT NULL DEFAULT 0,
        sale_date TEXT NOT NULL,
        channel TEXT NOT NULL,
        FOREIGN KEY (production_batch_id) REFERENCES production_batches(batch_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS customer_feedback (
        feedback_id TEXT PRIMARY KEY,
        sale_id TEXT NOT NULL,
        rating INTEGER NOT NULL,
        text TEXT NOT NULL,
        theme TEXT NOT NULL,
        FOREIGN KEY (sale_id) REFERENCES sales(sale_id)
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS investment_proposals (
        proposal_id TEXT PRIMARY KEY,
        option TEXT NOT NULL,
        estimated_cost DOUBLE PRECISION NOT NULL DEFAULT 0,
        expected_impact TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PROPOSED',
        created_at TEXT NOT NULL
    )
    """)

    # Vendor audit batch lifecycle, proposed actions and append-only audit log
    cur.execute("""
    CREATE TABLE IF NOT EXISTS audit_batches (
        batch_id TEXT PRIMARY KEY,
        source TEXT,
        source_name TEXT,
        status TEXT NOT NULL,
        invoice_count INTEGER NOT NULL DEFAULT 0,
        flagged_count INTEGER NOT NULL DEFAULT 0,
        clean_count INTEGER NOT NULL DEFAULT 0,
        unverified_count INTEGER NOT NULL DEFAULT 0,
        total_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
        summary_json TEXT,
        activity_json TEXT,
        agents_json TEXT,
        pipeline_json TEXT,
        results_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS proposed_actions (
        action_key TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        invoice_id TEXT,
        vendor TEXT,
        action TEXT NOT NULL,
        amount DOUBLE PRECISION NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'PROPOSED',
        payload_json TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS audit_log (
        log_id TEXT PRIMARY KEY,
        batch_id TEXT,
        actor TEXT,
        action TEXT NOT NULL,
        invoice_id TEXT,
        vendor TEXT,
        amount DOUBLE PRECISION NOT NULL DEFAULT 0,
        message TEXT,
        created_at TEXT NOT NULL
    )
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS production_ai_runs (
        batch_id TEXT PRIMARY KEY,
        product TEXT,
        units_produced INTEGER NOT NULL DEFAULT 0,
        units_defective INTEGER NOT NULL DEFAULT 0,
        batch_date TEXT,
        status TEXT NOT NULL DEFAULT 'AWAITING_APPROVAL',
        result_json TEXT,
        activity_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
    """)


def init_db(db_path=DB_PATH):
    """Create the LedgerLens tables and seed synthetic demo data.

    Safe to run repeatedly: all seed writes use INSERT OR REPLACE (SQLite)
    or INSERT ... ON CONFLICT (Neon Postgres).
    """
    if neon_config.is_neon_enabled:
        return _init_neon_db()
    else:
        return _init_sqlite_db(db_path)


def _init_sqlite_db(db_path):
    """Initialize SQLite database."""
    parent = os.path.dirname(db_path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    _init_sqlite(cur)

    # Seed existing tables
    cur.executemany(
        "INSERT OR REPLACE INTO bank_ledger VALUES (?, ?, ?, ?)",
        [
            ("INV-100", "PrintHub", 11800.0, "2026-11-28"),
            ("INV-102", "CloudHost", 4720.0, "2026-12-08"),
            ("INV-2041", "Sharma Traders", 18400.0, "2026-12-06"),
            ("INV-090", "PrintHub", 9800.0, "2026-10-15"),
            ("INV-095", "PrintHub", 11500.0, "2026-11-10"),
            ("INV-080", "FastLogistics", 6200.0, "2026-10-20"),
            ("INV-085", "FastLogistics", 7100.0, "2026-11-05"),
            ("INV-070", "PaperWorks", 4400.0, "2026-10-12"),
            ("INV-060", "CloudHost", 3540.0, "2026-10-01"),
            ("INV-050", "AlphaTech", 16000.0, "2026-09-15"),
        ],
    )

    cur.executemany(
        "INSERT OR REPLACE INTO vendor_memory VALUES (?, ?, ?)",
        [
            ("FastLogistics", 2, "Repeated GST overcharge in Nov 2026"),
            ("Sharma Traders", 2, "Duplicate invoice INV-2041 (₹18,400) · 12 Dec 2026"),
            ("Kaveri Cloud Services", 1, "GST math overcharge (+₹2,000) · 12 Dec 2026"),
            ("BluePeak Telecom", 0, "No issues recorded"),
        ],
    )

    cur.executemany(
        "INSERT OR REPLACE INTO loans VALUES (?, ?, ?, ?, ?)",
        [
            ("LOAN-001", "HDFC Bank Business Loan", 18500.0, 5, 240000.0),
            ("LOAN-002", "ICICI Equipment Loan", 12750.0, 20, 105000.0),
        ],
    )

    cur.executemany(
        """
        INSERT OR REPLACE INTO audit_findings
            (batch_id, invoice_id, vendor, claimed_total, expected_total,
             status, reasons, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [(DEMO_BATCH_ID, *row, DEMO_FINDING_CREATED_AT) for row in DEMO_FINDINGS],
    )

    # Seed production tables
    cur.executemany(
        """
        INSERT OR REPLACE INTO production_batches
            (batch_id, product, units_produced, units_defective, batch_date, status)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        [(b[0], b[1], b[2], b[3], b[4], 'COSTED') for b in PRODUCTION_BATCHES],
    )

    cur.executemany(
        """
        INSERT OR REPLACE INTO material_lots
            (lot_id, production_batch_id, invoice_id, amount)
        VALUES (?, ?, ?, ?)
        """,
        [(f"LOT-{i:03d}", m[0], m[1], m[2]) for i, m in enumerate(MATERIAL_LOTS, start=1)],
    )

    cur.executemany(
        """
        INSERT OR REPLACE INTO labour_entries
            (entry_id, production_batch_id, team, regular_hours, overtime_hours, rate)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        [(f"LAB-{i:03d}", l[0], l[1], l[2], l[3], l[4]) for i, l in enumerate(LABOUR_ENTRIES, start=1)],
    )

    cur.executemany(
        """
        INSERT OR REPLACE INTO utility_bills
            (bill_id, production_batch_id, utility_type, units, rate, fixed_charge, period)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        [(f"UTL-{i:03d}", u[0], u[1], u[2], u[3], u[4], u[5]) for i, u in enumerate(UTILITY_BILLS, start=1)],
    )

    cur.executemany(
        """
        INSERT OR REPLACE INTO overheads
            (overhead_id, production_batch_id, category, amount, shared)
        VALUES (?, ?, ?, ?, ?)
        """,
        [(f"OH-{i:03d}", o[0], o[1], o[2], o[3]) for i, o in enumerate(OVERHEADS, start=1)],
    )

    cur.executemany(
        """
        INSERT OR REPLACE INTO sales
            (sale_id, production_batch_id, customer, units_sold, price, sale_date, channel)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        [(f"S-2026-{i:03d}", s[0], s[1], s[2], s[3], s[4], s[5]) for i, s in enumerate(SALES, start=1)],
    )

    cur.executemany(
        """
        INSERT OR REPLACE INTO customer_feedback
            (feedback_id, sale_id, rating, text, theme)
        VALUES (?, ?, ?, ?, ?)
        """,
        [(f"FB-{i:03d}", f[0], f[1], f[2], f[3]) for i, f in enumerate(CUSTOMER_FEEDBACK, start=1)],
    )

    cur.executemany(
        """
        INSERT OR REPLACE INTO investment_proposals
            (proposal_id, option, estimated_cost, expected_impact, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        [(f"INV-{i:03d}", p[0], p[1], p[2], p[3], DEMO_FINDING_CREATED_AT) for i, p in enumerate(INVESTMENT_PROPOSALS, start=1)],
    )

    conn.commit()
    conn.close()
    return db_path


def _init_neon_db():
    """Initialize Neon Postgres database."""
    conn = _get_conn()
    cur = conn.cursor()

    _init_neon(cur)

    # Seed existing tables
    cur.executemany(
        "INSERT INTO bank_ledger VALUES (%s, %s, %s, %s) ON CONFLICT (invoice_id) DO UPDATE SET vendor_name=EXCLUDED.vendor_name, amount_paid=EXCLUDED.amount_paid, paid_date=EXCLUDED.paid_date",
        [
            ("INV-100", "PrintHub", 11800.0, "2026-11-28"),
            ("INV-102", "CloudHost", 4720.0, "2026-12-08"),
            ("INV-2041", "Sharma Traders", 18400.0, "2026-12-06"),
            ("INV-090", "PrintHub", 9800.0, "2026-10-15"),
            ("INV-095", "PrintHub", 11500.0, "2026-11-10"),
            ("INV-080", "FastLogistics", 6200.0, "2026-10-20"),
            ("INV-085", "FastLogistics", 7100.0, "2026-11-05"),
            ("INV-070", "PaperWorks", 4400.0, "2026-10-12"),
            ("INV-060", "CloudHost", 3540.0, "2026-10-01"),
            ("INV-050", "AlphaTech", 16000.0, "2026-09-15"),
        ],
    )

    cur.executemany(
        "INSERT INTO vendor_memory VALUES (%s, %s, %s) ON CONFLICT (vendor_name) DO UPDATE SET past_flags=EXCLUDED.past_flags, last_issue=EXCLUDED.last_issue",
        [
            ("FastLogistics", 2, "Repeated GST overcharge in Nov 2026"),
            ("Sharma Traders", 2, "Duplicate invoice INV-2041 (₹18,400) · 12 Dec 2026"),
            ("Kaveri Cloud Services", 1, "GST math overcharge (+₹2,000) · 12 Dec 2026"),
            ("BluePeak Telecom", 0, "No issues recorded"),
        ],
    )

    cur.executemany(
        "INSERT INTO loans VALUES (%s, %s, %s, %s, %s) ON CONFLICT (loan_id) DO UPDATE SET lender=EXCLUDED.lender, emi_amount=EXCLUDED.emi_amount, due_day=EXCLUDED.due_day, outstanding=EXCLUDED.outstanding",
        [
            ("LOAN-001", "HDFC Bank Business Loan", 18500.0, 5, 240000.0),
            ("LOAN-002", "ICICI Equipment Loan", 12750.0, 20, 105000.0),
        ],
    )

    cur.executemany(
        """
        INSERT INTO audit_findings
            (batch_id, invoice_id, vendor, claimed_total, expected_total,
             status, reasons, created_at)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        ON CONFLICT (batch_id, invoice_id) DO UPDATE SET vendor=EXCLUDED.vendor, claimed_total=EXCLUDED.claimed_total, expected_total=EXCLUDED.expected_total, status=EXCLUDED.status, reasons=EXCLUDED.reasons, created_at=EXCLUDED.created_at
        """,
        [(DEMO_BATCH_ID, *row, DEMO_FINDING_CREATED_AT) for row in DEMO_FINDINGS],
    )

    # Seed production tables
    cur.executemany(
        """
        INSERT INTO production_batches
            (batch_id, product, units_produced, units_defective, batch_date, status)
        VALUES (%s, %s, %s, %s, %s, %s)
        ON CONFLICT (batch_id) DO UPDATE SET product=EXCLUDED.product, units_produced=EXCLUDED.units_produced, units_defective=EXCLUDED.units_defective, batch_date=EXCLUDED.batch_date, status=EXCLUDED.status
        """,
        [(b[0], b[1], b[2], b[3], b[4], 'COSTED') for b in PRODUCTION_BATCHES],
    )

    cur.executemany(
        """
        INSERT INTO material_lots
            (lot_id, production_batch_id, invoice_id, amount)
        VALUES (%s, %s, %s, %s)
        ON CONFLICT (lot_id) DO UPDATE SET production_batch_id=EXCLUDED.production_batch_id, invoice_id=EXCLUDED.invoice_id, amount=EXCLUDED.amount
        """,
        [(f"LOT-{i:03d}", m[0], m[1], m[2]) for i, m in enumerate(MATERIAL_LOTS, start=1)],
    )

    cur.executemany(
        """
        INSERT INTO labour_entries
            (entry_id, production_batch_id, team, regular_hours, overtime_hours, rate)
        VALUES (%s, %s, %s, %s, %s, %s)
        ON CONFLICT (entry_id) DO UPDATE SET production_batch_id=EXCLUDED.production_batch_id, team=EXCLUDED.team, regular_hours=EXCLUDED.regular_hours, overtime_hours=EXCLUDED.overtime_hours, rate=EXCLUDED.rate
        """,
        [(f"LAB-{i:03d}", l[0], l[1], l[2], l[3], l[4]) for i, l in enumerate(LABOUR_ENTRIES, start=1)],
    )

    cur.executemany(
        """
        INSERT INTO utility_bills
            (bill_id, production_batch_id, utility_type, units, rate, fixed_charge, period)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
        ON CONFLICT (bill_id) DO UPDATE SET production_batch_id=EXCLUDED.production_batch_id, utility_type=EXCLUDED.utility_type, units=EXCLUDED.units, rate=EXCLUDED.rate, fixed_charge=EXCLUDED.fixed_charge, period=EXCLUDED.period
        """,
        [(f"UTL-{i:03d}", u[0], u[1], u[2], u[3], u[4], u[5]) for i, u in enumerate(UTILITY_BILLS, start=1)],
    )

    cur.executemany(
        """
        INSERT INTO overheads
            (overhead_id, production_batch_id, category, amount, shared)
        VALUES (%s, %s, %s, %s, %s)
        ON CONFLICT (overhead_id) DO UPDATE SET production_batch_id=EXCLUDED.production_batch_id, category=EXCLUDED.category, amount=EXCLUDED.amount, shared=EXCLUDED.shared
        """,
        [(f"OH-{i:03d}", o[0], o[1], o[2], o[3]) for i, o in enumerate(OVERHEADS, start=1)],
    )

    cur.executemany(
        """
        INSERT INTO sales
            (sale_id, production_batch_id, customer, units_sold, price, sale_date, channel)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
        ON CONFLICT (sale_id) DO UPDATE SET production_batch_id=EXCLUDED.production_batch_id, customer=EXCLUDED.customer, units_sold=EXCLUDED.units_sold, price=EXCLUDED.price, sale_date=EXCLUDED.sale_date, channel=EXCLUDED.channel
        """,
        [(f"S-2026-{i:03d}", s[0], s[1], s[2], s[3], s[4], s[5]) for i, s in enumerate(SALES, start=1)],
    )

    cur.executemany(
        """
        INSERT INTO customer_feedback
            (feedback_id, sale_id, rating, text, theme)
        VALUES (%s, %s, %s, %s, %s)
        ON CONFLICT (feedback_id) DO UPDATE SET sale_id=EXCLUDED.sale_id, rating=EXCLUDED.rating, text=EXCLUDED.text, theme=EXCLUDED.theme
        """,
        [(f"FB-{i:03d}", f[0], f[1], f[2], f[3]) for i, f in enumerate(CUSTOMER_FEEDBACK, start=1)],
    )

    cur.executemany(
        """
        INSERT INTO investment_proposals
            (proposal_id, option, estimated_cost, expected_impact, status, created_at)
        VALUES (%s, %s, %s, %s, %s, %s)
        ON CONFLICT (proposal_id) DO UPDATE SET option=EXCLUDED.option, estimated_cost=EXCLUDED.estimated_cost, expected_impact=EXCLUDED.expected_impact, status=EXCLUDED.status, created_at=EXCLUDED.created_at
        """,
        [(f"INV-{i:03d}", p[0], p[1], p[2], p[3], DEMO_FINDING_CREATED_AT) for i, p in enumerate(INVESTMENT_PROPOSALS, start=1)],
    )

    conn.commit()
    cur.close()
    conn.close()
    return neon_config.database_url or DB_PATH


init_db()

if __name__ == "__main__":
    if neon_config.is_neon_enabled:
        print(f"Created Neon database: {neon_config.database_url}")
    else:
        print(f"Created {DB_PATH} successfully!")
