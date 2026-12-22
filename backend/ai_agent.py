"""AI Agents for Production Costing & P&L.

Each agent has ONE job. The LLM never does math — all figures are computed
in Python (production_tools.py). Agents only classify, extract, flag, and
propose; humans must approve everything.
"""

import os
import re
import uuid
from collections import Counter
from decimal import Decimal

DB_PATH = os.getenv("LEDGERLENS_DB", "data/bank_ledger.db")

# ---------------------------------------------------------------------------
# Agent 1: Document Categorizer
# Classifies each uploaded document into material/labour/utility/overhead/sales
# ---------------------------------------------------------------------------
CATEGORY_KEYWORDS = {
    "material": [
        "raw material", "raw", "material", "paper", "fabric", "steel",
        "plastic", "wood", "glass", "chemical", "ingredient", "vendor",
        "supplier", "purchase", "procurement", "sku", "part", "ink",
    ],
    "labour": [
        "labour", "labor", "wages", "salary", "payroll", "worker", "employee",
        "staff", "overtime", "shift", "contract labour", "contract labor",
        "manpower", "hr",
    ],
    "utility": [
        "electricity", "power", "water", "gas", "fuel", "diesel", "petrol",
        "utility", "energy", "consumption", "meter", "tariff", "heating",
        "cooling", "lighting",
    ],
    "overhead": [
        "rent", "maintenance", "transport", "packaging", "insurance",
        "tax", "license", "permit", "office", "repair", "service charge",
        "miscellaneous", "admin", "administrative", "machinery", "premises",
        "quarterly", "factory",
    ],
    "sales": [
        "sales", "revenue", "customer", "client", "order", "purchase order",
        "po", "delivery", "shipment", "invoice to", "sold", "selling",
        "receipt", "payment received",
    ],
}


class DocumentCategorizerAgent:
    """Categorizes uploaded bills/documents into cost categories."""

    name = "Document Categorizer"
    role = "Classifies each bill into material / labour / utility / overhead / sales"

    @staticmethod
    def categorize(text: str) -> dict:
        text_lower = (text or "").lower()
        scores = {}
        for category, keywords in CATEGORY_KEYWORDS.items():
            score = sum(1 for kw in keywords if kw in text_lower)
            if score > 0:
                scores[category] = score

        if not scores:
            return {
                "agent": DocumentCategorizerAgent.name,
                "category": "overhead",
                "confidence": 0.0,
                "reason": "No matching keywords; defaulting to overhead",
            }

        best_category = max(scores, key=scores.get)
        total = sum(scores.values())
        confidence = scores[best_category] / total

        return {
            "agent": DocumentCategorizerAgent.name,
            "category": best_category,
            "confidence": round(confidence, 2),
            "reason": f"Matched {scores[best_category]} keyword(s) for {best_category}",
        }


# ---------------------------------------------------------------------------
# Agent 2: Batch Extractor
# Extracts batch details (product, units, batch ID, date) from document text
# ---------------------------------------------------------------------------
class BatchExtractorAgent:
    """Extracts production batch details from unstructured document text."""

    name = "Batch Extractor"
    role = "Extracts product name, units produced, batch ID, and date from bills"

    @staticmethod
    def extract(text: str, existing_data: dict = None) -> dict:
        text_lower = (text or "").lower()
        existing_data = existing_data or {}

        product_match = re.search(
            r"(?:product|item|sku|part|model)\s*[:=]\s*([^\n,;]+)", text_lower
        )
        extracted_product = None
        if product_match:
            candidate = product_match.group(1).strip().title()
            if 2 < len(candidate) < 50:
                extracted_product = candidate

        qty_match = re.search(
            r"(?:qty|quantity|units produced|produced)\s*[:=]?\s*(\d+)", text_lower
        )
        if not qty_match:
            # Only explicit production quantities; do not grab utility meter units.
            qty_match = re.search(
                r"(\d+)\s*(?:units produced|units manufactured|pcs produced)",
                text_lower,
            )
        extracted_qty = int(qty_match.group(1)) if qty_match else None

        batch_match = re.search(
            r"(?:batch|lot)\s*(?:no|number|#)?\s*[:=]?\s*([a-z0-9\-]+)", text_lower
        )
        extracted_batch = batch_match.group(1).upper() if batch_match else None

        date_match = re.search(r"(\d{4}[-/]\d{2}[-/]\d{2})", text or "")
        extracted_date = date_match.group(1) if date_match else None

        return {
            "agent": BatchExtractorAgent.name,
            "product": extracted_product or existing_data.get("product"),
            "units_produced": extracted_qty or existing_data.get("units_produced"),
            "batch_id": extracted_batch or existing_data.get("batch_id"),
            "batch_date": extracted_date or existing_data.get("batch_date"),
            "confidence": 0.7 if extracted_product else 0.3,
        }


# ---------------------------------------------------------------------------
# Agent 3: P&L Calculator (Python only — LLM never computes)
# Computes material, labour, utility, overhead costs; revenue; profit/loss; margin
# ---------------------------------------------------------------------------
class PnLCalculatorAgent:
    """Computes cost and profit/loss using Python — never the LLM."""

    name = "P&L Calculator"
    role = "Computes material/labour/utility/overhead costs, revenue, net profit, margin — in Python only"

    OVERTIME_MULTIPLIER = Decimal("1.5")

    @staticmethod
    def calculate(categorized_entries: list, batch_meta: dict) -> dict:
        """All math in Python. LLM only explains the output."""

        material_cost = Decimal("0")
        labour_cost = Decimal("0")
        utility_cost = Decimal("0")
        overhead_cost = Decimal("0")
        revenue = Decimal("0")

        for e in categorized_entries:
            cat = e.get("category", "")
            amount = Decimal(str(e.get("amount", 0)))
            units = Decimal(str(e.get("units", 0)))
            rate = Decimal(str(e.get("rate", 0)))

            if cat == "material":
                material_cost += amount
            elif cat == "labour":
                reg_h = Decimal(str(e.get("regular_hours", 0) or 0))
                ot_h = Decimal(str(e.get("overtime_hours", 0) or 0))
                if reg_h or ot_h or rate:
                    labour_cost += reg_h * rate + ot_h * rate * PnLCalculatorAgent.OVERTIME_MULTIPLIER
                else:
                    labour_cost += amount
            elif cat == "utility":
                if units or rate:
                    utility_cost += units * rate + Decimal(str(e.get("fixed_charge", 0) or 0))
                else:
                    utility_cost += amount
            elif cat == "overhead":
                overhead_cost += amount
            elif cat == "sales":
                # Sales documents may carry units_sold/price fields instead of
                # units/rate. Normalise both shapes without ever using floats.
                sales_units = Decimal(str(e.get("units", e.get("units_sold", 0)) or 0))
                sales_rate = Decimal(str(e.get("rate", e.get("price", 0)) or 0))
                revenue += sales_units * sales_rate

        total_cost = material_cost + labour_cost + utility_cost + overhead_cost

        units_produced = int(batch_meta.get("units_produced") or 0)
        units_defective = int(batch_meta.get("units_defective") or 0)
        good_units = units_produced - units_defective

        cost_per_good_unit = (
            total_cost / Decimal(str(good_units)) if good_units > 0 else Decimal("0")
        )

        gross_profit = revenue - material_cost
        net_profit = revenue - total_cost  # negative = loss, never clamped
        margin_pct = (
            net_profit / revenue * Decimal("100") if revenue > 0 else Decimal("0")
        )

        return {
            "agent": PnLCalculatorAgent.name,
            "material_cost": str(material_cost.quantize(Decimal("0.01"))),
            "labour_cost": str(labour_cost.quantize(Decimal("0.01"))),
            "utility_cost": str(utility_cost.quantize(Decimal("0.01"))),
            "overhead_cost": str(overhead_cost.quantize(Decimal("0.01"))),
            "total_cost": str(total_cost.quantize(Decimal("0.01"))),
            "cost_per_good_unit": str(cost_per_good_unit.quantize(Decimal("0.01"))),
            "revenue": str(revenue.quantize(Decimal("0.01"))),
            "gross_profit": str(gross_profit.quantize(Decimal("0.01"))),
            "net_profit": str(net_profit.quantize(Decimal("0.01"))),
            "is_loss": net_profit < 0,
            "margin_percent": str(margin_pct.quantize(Decimal("0.01"))),
            "good_units": good_units,
            "units_produced": units_produced,
            "units_defective": units_defective,
            "overtime_multiplier": str(PnLCalculatorAgent.OVERTIME_MULTIPLIER),
        }


# ---------------------------------------------------------------------------
# Agent 4: Anomaly Detector (Damage Control)
# Flags issues for human review — LLM only explains them
# ---------------------------------------------------------------------------
class AnomalyDetectorAgent:
    """Detects anomalies in production entries for damage control."""

    name = "Anomaly Detector"
    role = "Flags round-number estimates, high consumption, OT anomalies, losses, low margin"

    @staticmethod
    def detect(categorized_entries: list, pnl_data: dict = None) -> list:
        anomalies = []

        for e in categorized_entries:
            cat = e.get("category", "").lower()
            amount = Decimal(str(e.get("amount", 0)))
            units = Decimal(str(e.get("units", 0)))

            # Round-number amount > 1000 on utility/overhead bills (possible estimate).
            # Sales and material invoices legitimately carry round contract values.
            if cat in ("utility", "overhead") and amount > 1000 and amount == int(amount):
                anomalies.append({
                    "agent": AnomalyDetectorAgent.name,
                    "category": cat,
                    "type": "round_number",
                    "flag": f"Round-number {cat} amount (possible estimate)",
                    "evidence": f"₹{amount:,.0f}",
                    "severity": "medium",
                    "action": "Verify with actual meter reading or invoice",
                })

            # High utility consumption
            if cat == "utility" and units > 500:
                anomalies.append({
                    "agent": AnomalyDetectorAgent.name,
                    "category": cat,
                    "type": "high_consumption",
                    "flag": "High utility consumption vs norm",
                    "evidence": f"{units} units consumed",
                    "severity": "high",
                    "action": "Check for meter fault or wastage",
                })

            # Overtime exceeding regular hours
            if cat == "labour":
                ot = Decimal(str(e.get("overtime_hours", 0)))
                reg = Decimal(str(e.get("regular_hours", 0)))
                if ot > reg and reg > 0:
                    anomalies.append({
                        "agent": AnomalyDetectorAgent.name,
                        "category": cat,
                        "type": "overtime_anomaly",
                        "flag": "Overtime hours exceed regular hours",
                        "evidence": f"Regular: {reg}h, Overtime: {ot}h",
                        "severity": "medium",
                        "action": "Review shift scheduling",
                    })

        # Loss / low margin from P&L
        if pnl_data:
            net = Decimal(str(pnl_data.get("net_profit", 0)))
            margin = Decimal(str(pnl_data.get("margin_percent", 0)))
            if net < 0:
                anomalies.append({
                    "agent": AnomalyDetectorAgent.name,
                    "category": "pnl",
                    "type": "loss_detected",
                    "flag": "Batch operating at a loss",
                    "evidence": f"Net profit: ₹{net:,.2f}",
                    "severity": "critical",
                    "action": "Review pricing, material costs, or production efficiency",
                })
            if 0 <= margin < 10:
                anomalies.append({
                    "agent": AnomalyDetectorAgent.name,
                    "category": "pnl",
                    "type": "low_margin",
                    "flag": "Low profit margin",
                    "evidence": f"Margin: {margin:.1f}%",
                    "severity": "high",
                    "action": "Consider price increase or cost reduction",
                })

        return anomalies


# ---------------------------------------------------------------------------
# Agent 5: Reinvestment Proposer
# Ranks options based on anomalies — LLM only explains
# ---------------------------------------------------------------------------
class ReinvestmentProposerAgent:
    """Ranks reinvestment options based on detected anomalies."""

    name = "Reinvestment Proposer"
    role = "Ranks investment options by anomaly theme — PROPOSED status only, human decides"

    THEME_MAP = {
        "round_number": "metering",
        "high_consumption": "energy_efficiency",
        "overtime_anomaly": "labour_efficiency",
        "loss_detected": "profitability",
        "low_margin": "profitability",
    }

    OPTION_MAP = {
        "energy_efficiency": {
            "option": "Energy-efficient equipment upgrade",
            "estimated_cost": 50000,
            "expected_impact": "Reduce utility costs by ~30%",
        },
        "metering": {
            "option": "Smart metering system",
            "estimated_cost": 25000,
            "expected_impact": "Accurate utility billing, eliminate estimate errors",
        },
        "labour_efficiency": {
            "option": "Workforce management system",
            "estimated_cost": 40000,
            "expected_impact": "Optimize overtime, improve productivity",
        },
        "profitability": {
            "option": "Cost analysis & pricing review",
            "estimated_cost": 15000,
            "expected_impact": "Identify loss-making products, adjust pricing",
        },
    }

    @staticmethod
    def propose(anomalies: list, pnl_data: dict = None) -> list:
        theme_counts = Counter()
        for a in anomalies:
            theme = ReinvestmentProposerAgent.THEME_MAP.get(a.get("type"))
            if theme:
                theme_counts[theme] += 1

        options = []
        for theme, count in theme_counts.most_common():
            if theme in ReinvestmentProposerAgent.OPTION_MAP:
                opt = ReinvestmentProposerAgent.OPTION_MAP[theme].copy()
                opt["agent"] = ReinvestmentProposerAgent.name
                opt["theme"] = theme
                opt["theme_count"] = count
                opt["status"] = "PROPOSED"
                options.append(opt)

        return options


# ---------------------------------------------------------------------------
# Convenience wrappers for API endpoints
# ---------------------------------------------------------------------------

def categorize_document(text: str) -> dict:
    return DocumentCategorizerAgent.categorize(text)


def extract_batch_details(text: str, existing_data: dict = None) -> dict:
    return BatchExtractorAgent.extract(text, existing_data)


def compute_pnl(categorized_entries: list, batch_meta: dict) -> dict:
    return PnLCalculatorAgent.calculate(categorized_entries, batch_meta)


def detect_anomalies(categorized_entries: list, pnl_data: dict = None) -> list:
    return AnomalyDetectorAgent.detect(categorized_entries, pnl_data)


def propose_reinvestment(anomalies: list, pnl_data: dict = None) -> list:
    return ReinvestmentProposerAgent.propose(anomalies, pnl_data)


# Demo data for instant demo
DEMO_PRODUCTION_DOCUMENTS = [
    {
        "text": "Electricity bill for December 2026 - 500 units at ₹8/unit plus fixed charge ₹500",
        "amount": 4500, "units": 500, "rate": 8, "fixed_charge": 500,
    },
    {
        "text": "Water utility bill - 50 units at ₹15/unit plus fixed charge ₹100",
        "amount": 850, "units": 50, "rate": 15, "fixed_charge": 100,
    },
    {
        "text": "Labour wages for assembly team - 40 regular hours + 10 overtime hours at ₹200/hour",
        "amount": 11000, "regular_hours": 40, "overtime_hours": 10, "rate": 200,
    },
    {
        "text": "Raw material purchase - paper and ink supplies from PrintHub vendor",
        "amount": 21600, "invoice_id": "INV-100", "vendor": "PrintHub",
    },
    {
        "text": "Rent for factory premises December 2026",
        "amount": 5000, "category": "Rent", "shared": True,
    },
    {
        "text": "Maintenance contract for machinery quarterly service",
        "amount": 2000, "category": "Maintenance", "shared": False,
    },
    {
        "text": "Sales to Corporate Client A - 900 units at ₹60/unit",
        "amount": 54000, "customer": "Corporate Client A", "units_sold": 900, "price": 60, "channel": "B2B",
    },
    {
        "text": "Sales to Retail Customer B - 50 units at ₹65/unit",
        "amount": 3250, "customer": "Retail Customer B", "units_sold": 50, "price": 65, "channel": "B2C",
    },
]

DEMO_BATCH_META = {
    "batch_id": "PB-AI-DEMO-001",
    "product": "Eco Notebooks",
    "units_produced": 1000,
    "units_defective": 50,
    "batch_date": "2026-12-10",
}

if __name__ == "__main__":
    # Quick test
    print(DocumentCategorizerAgent.categorize("Electricity bill - 500 units"))
    print(BatchExtractorAgent.extract("Product: Eco Notebooks, Qty: 1000 units"))
    print(PnLCalculatorAgent.calculate(
        [
            {"category": "material", "amount": 21600},
            {"category": "labour", "amount": 0, "regular_hours": 40, "overtime_hours": 10, "rate": 200},
            {"category": "utility", "amount": 0, "units": 500, "rate": 8, "fixed_charge": 500},
            {"category": "overhead", "amount": 7000},
            {"category": "sales", "amount": 0, "units": 950, "rate": 60},
        ],
        {"units_produced": 1000, "units_defective": 50},
    ))
    print(AnomalyDetectorAgent.detect(
        [{"category": "utility", "amount": 4500, "units": 500}],
        {"net_profit": "-6400", "margin_percent": "-106.67"},
    ))
    print(ReinvestmentProposerAgent.propose(
        [{"type": "high_consumption"}, {"type": "loss_detected"}],
        {"net_profit": "-6400", "margin_percent": "-106.67"},
    ))