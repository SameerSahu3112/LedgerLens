"""Tests for the Production Audit AI layer (production_ai + analysis/batch APIs)."""

import sqlite3
from decimal import Decimal

import production_ai

VENDOR_AGENTS = {
    "Extractor",
    "Math & GST Auditor",
    "Ledger Investigator",
    "Vendor Memory Agent",
    "Policy & Risk Scorer",
}
PRODUCTION_AGENTS = {
    "Document Categorizer",
    "Batch Extractor",
    "P&L Calculator",
    "Anomaly Detector",
    "Reinvestment Proposer",
}
VENDOR_PIPELINE = [
    "INGESTED",
    "MATH_CHECKED",
    "LEDGER_CHECKED",
    "RISK_SCORED",
    "AWAITING_APPROVAL",
]
PRODUCTION_PIPELINE = [
    "REPORTED",
    "COSTED",
    "SOLD",
    "PROFIT_COMPUTED",
    "INSIGHTS_PROPOSED",
]


def _bank_ledger_count(db):
    conn = sqlite3.connect(db)
    try:
        return conn.execute("SELECT COUNT(*) FROM bank_ledger").fetchone()[0]
    finally:
        conn.close()


def test_demo_production_pnl_agents_and_distinct_pipeline(client, db):
    demo = client.get("/api/demo/production")
    assert demo.status_code == 200
    demo_body = demo.json()
    assert len(demo_body["documents"]) == 8
    assert demo_body["meta"]["batch_id"] == "PB-AI-DEMO-001"
    assert demo_body["meta"]["product"] == "Eco Notebooks"

    ledger_before = _bank_ledger_count(db)
    response = client.post("/api/ai/analyze-production", json={})
    assert response.status_code == 200
    body = response.json()

    assert body["layer"] == "production-ai"
    assert body["batch_id"] == "PB-AI-DEMO-001"
    assert body["status"] == "AWAITING_APPROVAL"
    assert body["product"] == "Eco Notebooks"
    assert body["batch_date"] == "2026-12-10"
    assert body["units_produced"] == 1000
    assert body["units_defective"] == 50
    assert body["good_units"] == 950

    pnl = body["pnl"]
    assert pnl["material_cost"] == "21600.00"
    assert pnl["labour_cost"] == "11000.00"
    assert pnl["utility_cost"] == "5350.00"
    assert pnl["overhead_cost"] == "7000.00"
    assert pnl["total_cost"] == "44950.00"
    assert pnl["revenue"] == "57250.00"
    assert pnl["gross_profit"] == "35650.00"
    assert pnl["net_profit"] == "12300.00"
    assert pnl["margin_percent"] == "21.48"
    assert pnl["cost_per_good_unit"] == "47.32"
    assert pnl["is_loss"] is False
    assert pnl["good_units"] == 950

    assert [a["name"] for a in body["agents"]] == [
        "Document Categorizer",
        "Batch Extractor",
        "P&L Calculator",
        "Anomaly Detector",
        "Reinvestment Proposer",
    ]
    assert all(a["status"] == "done" for a in body["agents"])
    assert [p["stage"] for p in body["pipeline"]] == PRODUCTION_PIPELINE
    assert [p["status"] for p in body["pipeline"]] == [
        "done",
        "done",
        "done",
        "done",
        "active",
    ]

    docs = body["categorized_documents"]
    assert len(docs) == 8
    assert body["categorization_summary"]["total"] == 8
    assert body["categorization_summary"]["by_category"] == {
        "material": 1,
        "labour": 1,
        "utility": 2,
        "overhead": 2,
        "sales": 2,
    }
    assert all(doc.get("category") for doc in docs)
    assert all("computed_amount" in doc for doc in docs)
    # Python-computed amounts attached for the UI; sales = units * price.
    sales_docs = [d for d in docs if d["category"] == "sales"]
    assert sum(Decimal(str(d["computed_amount"])) for d in sales_docs) == Decimal(
        "57250"
    )

    assert body["anomaly_count"] == 3
    assert len(body["anomalies"]) == 3
    assert [a["anomaly_id"] for a in body["anomalies"]] == ["ANM-01", "ANM-02", "ANM-03"]
    assert all(a.get("severity") and a.get("flag") and a.get("evidence") for a in body["anomalies"])

    reinvest = body["reinvestment_options"]
    assert len(reinvest) == 1
    assert reinvest[0]["option"] == "Smart metering system"
    assert Decimal(str(reinvest[0]["estimated_cost"])) == Decimal("25000")
    assert reinvest[0]["status"] == "PROPOSED"

    actions = body["proposed_actions"]
    keys = [a["action_key"] for a in actions]
    assert len(keys) == len(set(keys)) == 3
    assert all(a["status"] == "PROPOSED" for a in actions)
    assert all(
        a["action_key"] == f"{a['batch_id']}:{a['invoice_id']}:{a['action']}"
        for a in actions
    )
    by_group = {a["group"]: a for a in actions}
    assert set(by_group) == {"costs", "anomaly", "invest"}
    assert by_group["costs"]["action_key"] == "PB-AI-DEMO-001:BATCH:approve_costs"
    assert by_group["costs"]["amount"] == "44950.00"
    assert by_group["anomaly"]["action_key"] == "PB-AI-DEMO-001:BATCH:review_anomalies"
    assert by_group["invest"]["action_key"].startswith(
        "PB-AI-DEMO-001:OPTION-1:consider_investment_"
    )
    assert by_group["invest"]["amount"] == "25000.00"
    assert by_group["invest"]["payload"]["status"] == "PROPOSED"

    # Analysis persists only in the production table and never moves money.
    persisted = client.get("/api/production/batches/PB-AI-DEMO-001")
    assert persisted.status_code == 200
    persisted_body = persisted.json()
    assert persisted_body["found"] is True
    assert persisted_body["status"] == "AWAITING_APPROVAL"
    assert persisted_body["audit_log"]
    assert any(
        log["action"] == "production_analysis_completed"
        for log in persisted_body["audit_log"]
    )
    assert _bank_ledger_count(db) == ledger_before

    conn = sqlite3.connect(db)
    try:
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM production_ai_runs WHERE batch_id = ?",
                ("PB-AI-DEMO-001",),
            ).fetchone()[0]
            == 1
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM audit_batches WHERE batch_id = ?",
                ("PB-AI-DEMO-001",),
            ).fetchone()[0]
            == 0
        )
    finally:
        conn.close()


def test_production_approval_records_decisions_never_moves_money_and_blocks_second_run(
    client, db
):
    ledger_before = _bank_ledger_count(db)
    analysis = client.post(
        "/api/ai/analyze-production", json={"batch_id": "PB-AI-TEST-1"}
    )
    assert analysis.status_code == 200
    body = analysis.json()
    assert body["batch_id"] == "PB-AI-TEST-1"
    actions = body["proposed_actions"]
    assert len(actions) == 3
    keys = {a["group"]: a["action_key"] for a in actions}
    anomaly_key = keys["anomaly"]
    approved_keys = [keys["costs"], keys["invest"]]
    rejected_keys = [anomaly_key]

    approval = client.post(
        "/api/production/batches/PB-AI-TEST-1/approve",
        json={
            "approved_keys": approved_keys,
            "rejected_keys": rejected_keys,
            "actor": "Test Reviewer",
        },
    )
    assert approval.status_code == 200
    result = approval.json()
    assert result["status"] == "REPORTED"
    assert result["executed_keys"] == approved_keys
    assert result["rejected_keys"] == rejected_keys
    assert result["skipped_keys"] == []
    assert len(result["messages"]) == 3
    assert any("no spend executed" in m for m in result["messages"])
    assert any(log["action"] == "production_action_approved" for log in result["audit_log"])
    assert any(log["action"] == "production_action_rejected" for log in result["audit_log"])
    assert any(log["action"] == "production_reported" for log in result["audit_log"])

    # Nothing was posted to bank_ledger, no money moved, only the run was decided.
    assert _bank_ledger_count(db) == ledger_before

    persisted = client.get("/api/production/batches/PB-AI-TEST-1").json()
    assert persisted["status"] == "REPORTED"
    assert persisted["decided_by"] == "Test Reviewer"
    states = {a["action_key"]: a["status"] for a in persisted["proposed_actions"]}
    assert states[keys["costs"]] == "EXECUTED"
    assert states[keys["invest"]] == "EXECUTED"
    assert states[anomaly_key] == "REJECTED"

    # A decided run cannot be approved a second time.
    second = client.post("/api/production/batches/PB-AI-TEST-1/approve", json={})
    assert second.status_code == 400
    error = second.json()
    assert error["status"] == "REPORTED"
    assert "AWAITING_APPROVAL" in error["error"]
    assert _bank_ledger_count(db) == ledger_before
    still = client.get("/api/production/batches/PB-AI-TEST-1").json()
    assert still["status"] == "REPORTED"
    assert {a["action_key"]: a["status"] for a in still["proposed_actions"]} == states


def test_production_all_rejected_and_unknown_batch(client, db):
    ledger_before = _bank_ledger_count(db)
    analysis = client.post(
        "/api/ai/analyze-production", json={"batch_id": "PB-AI-TEST-REJECT"}
    )
    assert analysis.status_code == 200
    all_keys = [a["action_key"] for a in analysis.json()["proposed_actions"]]

    rejection = client.post(
        "/api/production/batches/PB-AI-TEST-REJECT/approve",
        json={"approved_keys": [], "rejected_keys": all_keys},
    )
    assert rejection.status_code == 200
    body = rejection.json()
    assert body["status"] == "REJECTED"
    assert body["executed_keys"] == []
    assert body["rejected_keys"] == all_keys
    assert _bank_ledger_count(db) == ledger_before

    second = client.post(
        "/api/production/batches/PB-AI-TEST-REJECT/approve", json={}
    )
    assert second.status_code == 400
    assert second.json()["status"] == "REJECTED"

    missing = client.post("/api/production/batches/PB-NOPE/approve", json={})
    assert missing.status_code == 404
    assert client.get("/api/production/batches/PB-NOPE").status_code == 404


def test_production_runs_memory_feedback_invest_and_pnl_endpoints(client, db):
    analysis = client.post("/api/ai/analyze-production", json={})
    assert analysis.status_code == 200

    runs = client.get("/api/production/runs")
    assert runs.status_code == 200
    runs_body = runs.json()
    assert runs_body["count"] == 1
    assert len(runs_body["runs"]) == 1
    run = runs_body["runs"][0]
    assert run["batch_id"] == "PB-AI-DEMO-001"
    assert run["product"] == "Eco Notebooks"
    assert run["status"] == "AWAITING_APPROVAL"
    assert run["revenue"] == "57250.00"
    assert run["total_cost"] == "44950.00"
    assert run["net_profit"] == "12300.00"
    assert run["margin_percent"] == "21.48"
    assert run["is_loss"] is False
    assert run["anomaly_count"] == 3

    feedback = client.post("/api/feedback/analyze", json={})
    assert feedback.status_code == 200
    feedback_body = feedback.json()
    assert feedback_body["total_feedback"] == 10
    assert feedback_body["average_rating"] == "3.70"
    themes = feedback_body["themes"]
    assert sum(t["count"] for t in themes) == 10
    assert all("share_percent" in t for t in themes)
    assert feedback_body["dominant_theme"] == max(
        themes, key=lambda t: t["count"]
    )["theme"]
    # Feedback analysis is POST-only; GET must not return data.
    assert client.get("/api/feedback/analyze").status_code == 405

    invest = client.get("/api/invest/options")
    assert invest.status_code == 200
    invest_body = invest.json()
    assert invest_body["count"] == len(invest_body["options"])
    assert invest_body["count"] >= 1
    assert invest_body["disclaimer"]
    assert [o["rank"] for o in invest_body["options"]] == list(
        range(1, invest_body["count"] + 1)
    )
    assert all(o["status"] == "PROPOSED" for o in invest_body["options"])

    pnl_summary = client.get("/api/pnl/summary")
    assert pnl_summary.status_code == 200
    pnl_body = pnl_summary.json()
    assert pnl_body["count"] == 3
    by_batch = {b["batch_id"]: b for b in pnl_body["batches"]}
    assert set(by_batch) == {"PB-2026-001", "PB-2026-002", "PB-2026-003"}
    assert by_batch["PB-2026-001"]["net_profit"] == "12300.00"
    assert by_batch["PB-2026-001"]["is_loss"] is False
    assert by_batch["PB-2026-003"]["net_profit"] == "-6400.00"
    assert by_batch["PB-2026-003"]["is_loss"] is True


def test_vendor_and_production_ai_layers_are_distinct(client, db):
    vendor = client.post(
        "/api/audit", json={"source": "demo", "batch_id": "LL-LAYER-TEST"}
    )
    assert vendor.status_code == 200
    vendor_body = vendor.json()
    production = client.post(
        "/api/ai/analyze-production", json={"batch_id": "PB-AI-LAYER-TEST"}
    )
    assert production.status_code == 200
    production_body = production.json()

    vendor_agent_names = {a["name"] for a in vendor_body["agents"]}
    production_agent_names = {a["name"] for a in production_body["agents"]}
    assert vendor_agent_names == VENDOR_AGENTS
    assert production_agent_names == PRODUCTION_AGENTS
    assert vendor_agent_names.isdisjoint(production_agent_names)
    assert vendor_agent_names.isdisjoint(PRODUCTION_AGENTS)
    assert production_agent_names.isdisjoint(VENDOR_AGENTS)

    vendor_stages = [p["stage"] for p in vendor_body["pipeline"]]
    production_stages = [p["stage"] for p in production_body["pipeline"]]
    assert vendor_stages == VENDOR_PIPELINE
    assert production_stages == PRODUCTION_PIPELINE
    assert set(vendor_stages).isdisjoint(set(production_stages))

    # Distinct persistence: each layer writes only its own table and actions.
    conn = sqlite3.connect(db)
    try:
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM audit_batches WHERE batch_id = ?",
                ("LL-LAYER-TEST",),
            ).fetchone()[0]
            == 1
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM production_ai_runs WHERE batch_id = ?",
                ("LL-LAYER-TEST",),
            ).fetchone()[0]
            == 0
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM production_ai_runs WHERE batch_id = ?",
                ("PB-AI-LAYER-TEST",),
            ).fetchone()[0]
            == 1
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM audit_batches WHERE batch_id = ?",
                ("PB-AI-LAYER-TEST",),
            ).fetchone()[0]
            == 0
        )
    finally:
        conn.close()

    vendor_actions = vendor_body["proposed_actions"]
    production_actions = production_body["proposed_actions"]
    assert vendor_actions[0]["action_key"].startswith("LL-LAYER-TEST:INV-")
    assert production_actions[0]["action_key"].startswith("PB-AI-LAYER-TEST:BATCH:")
    assert production_body["layer"] == "production-ai"
    assert vendor_body["status"] == "AWAITING_APPROVAL"
    assert production_body["status"] == "AWAITING_APPROVAL"
