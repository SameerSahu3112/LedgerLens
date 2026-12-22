import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
# Data files are at project root (one level above backend/)
PROJECT_ROOT = Path(__file__).resolve().parents[2]

# Point every module at an isolated database before they are imported.
TEST_DB = str(Path(tempfile.mkdtemp(prefix="ledgerlens-test-")) / "test.db")
os.environ["LEDGERLENS_DB"] = TEST_DB
# Tests always run against isolated SQLite, even if a local .env selects Neon.
os.environ["DB_BACKEND"] = "sqlite"

# Force the deterministic fallback: port 9 is closed, so Ollama is "down".
os.environ["OLLAMA_BASE_URL"] = "http://127.0.0.1:9"
os.environ["OLLAMA_MODEL"] = "test-model"
os.environ["OLLAMA_TIMEOUT"] = "1"

import pytest  # noqa: E402

import audit_tools  # noqa: E402
import setup_db  # noqa: E402


@pytest.fixture()
def db():
    """Fresh seeded database plus one audit snapshot for every test."""
    if os.path.exists(TEST_DB):
        os.remove(TEST_DB)
    setup_db.init_db(TEST_DB)
    audit_tools.run_audit(str(PROJECT_ROOT / "data" / "invoices.csv"), batch_id="LL-TEST")
    return TEST_DB


@pytest.fixture()
def client(db):
    from starlette.testclient import TestClient

    import app as app_module

    return TestClient(app_module.app)
