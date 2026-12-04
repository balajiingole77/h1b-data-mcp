"""Tests for load_lca.py. Run: python -m unittest discover -s loader"""
import contextlib
import io
import os
import sqlite3
import sys
import tempfile
import unittest

from openpyxl import Workbook

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import load_lca  # noqa: E402

HEADER = [
    "CASE_NUMBER", "CASE_STATUS", "RECEIVED_DATE", "DECISION_DATE", "VISA_CLASS", "JOB_TITLE",
    "SOC_CODE", "SOC_TITLE", "FULL_TIME_POSITION", "TOTAL_WORKER_POSITIONS", "EMPLOYER_NAME",
    "EMPLOYER_CITY", "EMPLOYER_STATE", "EMPLOYER_PHONE", "EMPLOYER_FEIN", "EMPLOYER_POC_LAST_NAME",
    "EMPLOYER_POC_EMAIL", "AGENT_ATTORNEY_LAST_NAME", "AGENT_ATTORNEY_EMAIL_ADDRESS",
    "LAWFIRM_NAME_BUSINESS_NAME", "WORKSITE_CITY", "WORKSITE_STATE", "WAGE_RATE_OF_PAY_FROM",
    "WAGE_RATE_OF_PAY_TO", "WAGE_UNIT_OF_PAY", "PREVAILING_WAGE", "PW_UNIT_OF_PAY", "PW_WAGE_LEVEL",
    "H-1B_DEPENDENT", "WILLFUL_VIOLATOR", "PREPARER_EMAIL",
]

PII = ["poc-person@example.com", "attorney-person@example.com", "preparer@example.com", "Smithers", "12-3456789", "555-0100"]


def row(case, status="Certified", employer="Acme Widgets, Inc.", title="Software Engineer",
        wage=120000, unit="Year", city="SEATTLE", state="wa", decision="2026-01-15"):
    return [
        case, status, "2025-12-01", decision, "H-1B", title, "15-1252.00", "Software Developers",
        "Y", 1, employer, "Seattle", "WA", "555-0100", "12-3456789", "Smithers",
        "poc-person@example.com", "Smithers", "attorney-person@example.com", "Big Law LLP",
        city, state, wage, None, unit, 110000, "Year", "II", "No", "No", "preparer@example.com",
    ]


def write_xlsx(path, rows, header=HEADER):
    wb = Workbook()
    ws = wb.active
    ws.append(header)
    for r in rows:
        ws.append(r)
    wb.save(path)


class LoaderTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "t.sqlite")

    def tearDown(self):
        self.tmp.cleanup()

    def path(self, name):
        return os.path.join(self.tmp.name, name)

    def run_loader(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = load_lca.main([*args, "--db", self.db])
        return code, out.getvalue()

    def query(self, sql, *params):
        with contextlib.closing(sqlite3.connect(self.db)) as c:
            return c.execute(sql, params).fetchall()

    def test_parse_source(self):
        self.assertEqual(load_lca.parse_source("LCA_Disclosure_Data_FY2026_Q4.xlsx"), (2026, 4))
        self.assertEqual(load_lca.parse_source("LCA_Dislclosure_Data_FY2026_Q2.xlsx"), (2026, 2))
        self.assertEqual(load_lca.parse_source("H-1B_Disclosure_Data_FY2019.xlsx"), (2019, 4))
        self.assertEqual(load_lca.parse_source("H-1B_Disclosure_Data_FY17.xlsx"), (2017, 4))
        with self.assertRaises(ValueError):
            load_lca.parse_source("random.xlsx")

    def test_employer_key(self):
        self.assertEqual(load_lca.employer_key("Acme Widgets, Inc."), "ACME WIDGETS")
        self.assertEqual(load_lca.employer_key("ACME WIDGETS INC"), "ACME WIDGETS")
        self.assertEqual(load_lca.employer_key("The A & B Co. L.L.C."), "A AND B")
        self.assertIsNone(load_lca.employer_key(None))

    def test_load_annualizes_and_never_stores_personal_data(self):
        f = self.path("LCA_Disclosure_Data_FY2026_Q2.xlsx")
        write_xlsx(f, [
            row("I-200-1"),
            row("I-200-2", wage=50, unit="Hour"),
            row("I-200-3", wage=85, unit="Year"),  # mislabeled hourly rate: kept, wage_annual NULL
        ])
        code, out = self.run_loader(f)
        self.assertEqual(code, 0, out)
        wages = dict(self.query("SELECT case_number, wage_annual FROM lca_cases"))
        self.assertEqual(wages["I-200-1"], 120000)
        self.assertEqual(wages["I-200-2"], 104000)
        self.assertIsNone(wages["I-200-3"])
        self.assertEqual(self.query("SELECT wage_nulled FROM load_manifest")[0][0], 1)
        self.assertEqual(self.query("SELECT worksite_city, worksite_state FROM lca_cases LIMIT 1")[0], ("Seattle", "WA"))
        with contextlib.closing(sqlite3.connect(self.db)) as c:
            dump = "\n".join(c.iterdump())
        for value in PII:
            self.assertNotIn(value, dump, f"personal data leaked into the database: {value}")
        self.assertIn("Big Law LLP", dump)

    def test_newer_cumulative_file_wins_in_any_order(self):
        q2 = self.path("LCA_Disclosure_Data_FY2026_Q2.xlsx")
        q4 = self.path("LCA_Disclosure_Data_FY2026_Q4.xlsx")
        write_xlsx(q2, [row("I-1", status="Certified"), row("I-2")])
        write_xlsx(q4, [row("I-1", status="Certified - Withdrawn", decision="2026-06-01"), row("I-2"), row("I-3")])
        self.assertEqual(self.run_loader(q4)[0], 0)
        self.assertEqual(self.run_loader(q2)[0], 0)  # older file loaded second must not overwrite
        status = dict(self.query("SELECT case_number, case_status FROM lca_cases"))
        self.assertEqual(status, {"I-1": "Certified - Withdrawn", "I-2": "Certified", "I-3": "Certified"})
        stats = self.query("SELECT employer_name, filings, certified, withdrawn FROM employer_stats")
        self.assertEqual(stats, [("Acme Widgets, Inc.", 3, 2, 1)])

    def test_rerun_is_skipped_and_force_is_idempotent(self):
        f = self.path("LCA_Disclosure_Data_FY2025_Q4.xlsx")
        write_xlsx(f, [row("I-1"), row("I-2")])
        self.run_loader(f)
        _, out = self.run_loader(f)
        self.assertIn("skipped_already_loaded", out)
        self.run_loader(f, "--force")
        self.assertEqual(self.query("SELECT COUNT(*) FROM lca_cases")[0][0], 2)

    def test_missing_required_column_fails_loud(self):
        f = self.path("LCA_Disclosure_Data_FY2026_Q1.xlsx")
        header = [h for h in HEADER if h != "WAGE_UNIT_OF_PAY"]
        write_xlsx(f, [], header=header)
        with self.assertRaises(SystemExit) as ctx, contextlib.redirect_stderr(io.StringIO()):
            load_lca.main([f, "--db", self.db])
        self.assertIn("wage_unit", str(ctx.exception))

    def test_high_skip_rate_fails(self):
        f = self.path("LCA_Disclosure_Data_FY2026_Q3.xlsx")
        write_xlsx(f, [row("I-1")] + [row(None) for _ in range(3)])
        code, out = self.run_loader(f)
        self.assertEqual(code, 1)
        self.assertIn('"files_failed": 1', out)

    def test_dry_run_writes_nothing(self):
        f = self.path("LCA_Disclosure_Data_FY2026_Q4.xlsx")
        write_xlsx(f, [row("I-1")])
        code, out = self.run_loader(f, "--dry-run")
        self.assertEqual(code, 0)
        self.assertIn("dry_run", out)
        self.assertFalse(os.path.exists(self.db))


if __name__ == "__main__":
    unittest.main()
