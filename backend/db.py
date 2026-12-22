"""Database abstraction layer for LedgerLens.

Supports both SQLite (local development) and Neon Postgres (production).
All configuration comes from neon_config.py — no hardcoded secrets.
"""

import os
import sqlite3
from contextlib import contextmanager
from typing import Any, Dict, List, Optional

from neon_config import neon_config


# ---------------------------------------------------------------------------
# Connection helpers
# ---------------------------------------------------------------------------

def _is_sqlite() -> bool:
    """Return True if using SQLite backend."""
    return not neon_config.is_neon_enabled


def _connect_sqlite(db_path: Optional[str] = None) -> sqlite3.Connection:
    """Open a SQLite connection (read-write)."""
    path = db_path or neon_config.local_db_path
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    return conn


def _connect_neon() -> Any:
    """Open a Neon Postgres connection using psycopg2 or psycopg."""
    use_psycopg3 = False
    try:
        import psycopg2
        from psycopg2.extras import RealDictCursor
    except ImportError:
        try:
            import psycopg as psycopg2
            from psycopg.rows import dict_row
            use_psycopg3 = True
        except ImportError:
            raise ImportError(
                "Neon Postgres requires psycopg2 or psycopg3. "
                "Install with: pip install psycopg2-binary"
            )

    params = neon_config.get_neon_connection_params()
    if not params:
        raise ValueError("DATABASE_URL is not configured for Neon backend")

    if use_psycopg3:
        conn = psycopg2.connect(**params, row_factory=dict_row)
    else:
        conn = psycopg2.connect(**params, cursor_factory=RealDictCursor)
    conn.autocommit = False
    return conn


@contextmanager
def get_connection(readonly: bool = False):
    """Context manager for database connections.

    Yields a connection object that works with both SQLite and Neon Postgres.
    For SQLite, returns a sqlite3.Connection.
    For Neon, returns a psycopg2 connection.
    """
    if _is_sqlite():
        conn = _connect_sqlite()
        try:
            yield conn
        finally:
            conn.close()
    else:
        conn = _connect_neon()
        try:
            yield conn
        finally:
            conn.close()


def execute_query(conn: Any, query: str, params: Optional[tuple] = None) -> Any:
    """Execute a query and return the cursor. Handles placeholder differences
    between SQLite (?) and PostgreSQL (%s)."""
    if _is_sqlite():
        cur = conn.cursor()
        if params:
            cur.execute(query, params)
        else:
            cur.execute(query)
        return cur
    else:
        # Neon Postgres uses %s placeholders
        pg_query = query.replace("?", "%s")
        cur = conn.cursor()
        if params:
            cur.execute(pg_query, params)
        else:
            cur.execute(pg_query)
        return cur


def fetch_all(conn: Any, query: str, params: Optional[tuple] = None) -> List[Dict[str, Any]]:
    """Execute a query and return all rows as dictionaries."""
    cur = execute_query(conn, query, params)
    rows = cur.fetchall()
    if _is_sqlite():
        return [dict(row) for row in rows]
    else:
        return [dict(row) for row in rows]


def fetch_one(conn: Any, query: str, params: Optional[tuple] = None) -> Optional[Dict[str, Any]]:
    """Execute a query and return one row as a dictionary."""
    cur = execute_query(conn, query, params)
    row = cur.fetchone()
    if row is None:
        return None
    if _is_sqlite():
        return dict(row)
    else:
        return dict(row)


def commit(conn: Any) -> None:
    """Commit the current transaction."""
    conn.commit()


# ---------------------------------------------------------------------------
# Schema migration helpers
# ---------------------------------------------------------------------------

def quote_identifier(name: str) -> str:
    """Quote a SQL identifier safely for the current backend."""
    if _is_sqlite():
        return f'"{name}"'
    else:
        return f'"{name}"'


def get_column_type_sql(column_type: str) -> str:
    """Get the appropriate SQL type for the current backend."""
    type_map = {
        "TEXT": "TEXT" if _is_sqlite() else "TEXT",
        "INTEGER": "INTEGER" if _is_sqlite() else "INTEGER",
        "REAL": "REAL" if _is_sqlite() else "DOUBLE PRECISION",
        "BOOLEAN": "INTEGER" if _is_sqlite() else "BOOLEAN",
        "TIMESTAMP": "TEXT" if _is_sqlite() else "TIMESTAMP",
        "SERIAL": "INTEGER" if _is_sqlite() else "SERIAL",
        "UUID": "TEXT" if _is_sqlite() else "UUID",
    }
    return type_map.get(column_type, "TEXT")


def get_placeholder() -> str:
    """Get the parameter placeholder for the current backend."""
    return "?" if _is_sqlite() else "%s"
