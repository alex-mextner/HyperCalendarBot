"""Setup receipts and case admission through the actual stage-smoke entry point."""

import json
import stat
import sys
import unittest
from unittest import mock

from stage_onboarding_support import Transcript, USERNAME, onboarding
from stage_smoke_support import BASE_CASES, SHA, STAGE_PEER, Base, smoke


class CaseTransport(smoke.QaCliTransport):
    def __init__(self):
        super().__init__("/trusted/qa", STAGE_PEER, USERNAME)
        self.case_sends = []

    async def exchange(self, text, timeout, settle):
        self.case_sends.append(text)
        return [("pong" if text == "/ping" else "ok", 0.1)]


class StageOnboardingRunTests(Base):
    def setUp(self):
        super().setUp()
        self.cases = self.write("cases.json", json.dumps(BASE_CASES))
        self.receipt = self.dir / "receipt.json"
        self.argv = [
            "run",
            "--cases-json",
            self.cases,
            "--username",
            USERNAME,
            "--peer",
            STAGE_PEER,
            "--sha",
            SHA,
            "--receipt",
            self.receipt,
            "--prepare-onboarding",
        ]
        self.transport = CaseTransport()

    def run_setup(self, transcript, argv=None):
        with transcript.patched(), mock.patch.dict(sys.modules, {"stage_onboarding": onboarding}):
            return self.call(argv or self.argv, transport_factory=lambda: self.transport)

    def test_failed_setup_preserves_separate_receipt_and_executes_zero_cases(self):
        transcript = Transcript(self)
        transcript.failures[3] = 1
        transcript.overrides[3] = {"ok": False, "error": "unknown click acknowledgement"}
        code, out, _ = self.run_setup(transcript)
        self.assertEqual(code, 1)
        self.assertIn("STAGE_SMOKE_FAILED", out)
        self.assertIn("cases=0 failed=0", out)
        self.assertEqual(self.transport.case_sends, [])
        final = json.loads(self.receipt.read_text())
        setup_path = self.dir / "receipt.json.setup.json"
        setup = json.loads(setup_path.read_text())
        self.assertIs(final["passed"], False)
        self.assertEqual(final["cases"], [])
        self.assertEqual(final["setup"], setup["setup"])
        self.assertEqual(setup["setup"]["status"], "failed")
        self.assertEqual(setup["setup"]["steps"][-1]["outcome"], "unconfirmed")
        self.assertEqual(stat.S_IMODE(setup_path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.receipt.stat().st_mode), 0o600)
        self.assertFalse(self.dir.joinpath("receipt.json.setup.json.tmp").exists())

    def test_complete_setup_admits_original_cases_in_order_and_writes_progress_before_io(self):
        transcript = Transcript(self)

        def observe_dispatch(action):
            if action in ("send", "click"):
                saved = json.loads(self.dir.joinpath("receipt.json.setup.json").read_text())
                self.assertEqual(saved["cases"], [])
                self.assertIs(saved["passed"], False)
                self.assertEqual(saved["setup"]["steps"][-1]["action"], action)
                self.assertEqual(saved["setup"]["steps"][-1]["outcome"], "unconfirmed")

        transcript.on_call = observe_dispatch
        code, out, _ = self.run_setup(transcript)
        self.assertEqual(code, 0)
        self.assertIn("STAGE_SMOKE_PASSED", out)
        self.assertEqual(self.transport.case_sends, [case["send"] for case in BASE_CASES])
        receipt = json.loads(self.receipt.read_text())
        self.assertEqual(
            [case["name"] for case in receipt["cases"]], [case["name"] for case in BASE_CASES]
        )
        self.assertEqual(receipt["setup"]["status"], "passed")
        self.assertIs(receipt["passed"], True)

    def test_owner_refusal_preserves_last_uncertain_write_without_business_cases(self):
        transcript = Transcript(self)
        transcript.failures[3] = 2
        transcript.overrides[3] = {"ok": False, "error": "verified owner mismatch"}
        code, out, _ = self.run_setup(transcript)
        self.assertEqual(code, smoke.REFUSED)
        self.assertNotIn("STAGE_SMOKE_PASSED", out)
        self.assertEqual(self.transport.case_sends, [])
        self.assertFalse(self.receipt.exists())
        progress = json.loads(self.dir.joinpath("receipt.json.setup.json").read_text())
        self.assertIs(progress["passed"], False)
        self.assertEqual(progress["cases"], [])
        self.assertEqual(progress["setup"]["status"], "failed")
        self.assertEqual(progress["setup"]["reason"], "guard_refused")
        self.assertEqual(progress["setup"]["steps"][-1]["outcome"], "unconfirmed")
        self.assertEqual(len(transcript.calls), 4)

    def test_qa_logged_out_retains_setup_evidence_and_the_unavailable_exit(self):
        for unavailable_at in [0, 3]:
            with self.subTest(unavailable_at=unavailable_at):
                transcript = Transcript(self)
                transcript.failures[unavailable_at] = 3
                transcript.overrides[unavailable_at] = {
                    "ok": False,
                    "error": "synthetic logged-out QA transport",
                }
                code, out, err = self.run_setup(transcript)
                self.assertEqual(code, smoke.UNAVAILABLE)
                self.assertEqual(code, 69)
                self.assertIn("STAGE_SMOKE_UNAVAILABLE", err)
                self.assertNotIn("STAGE_SMOKE_PASSED", out)
                self.assertNotIn("STAGE_SMOKE_FAILED", out)
                self.assertEqual(self.transport.case_sends, [])
                self.assertFalse(self.receipt.exists())
                setup_path = self.dir / "receipt.json.setup.json"
                progress = json.loads(setup_path.read_text())
                self.assertIs(progress["passed"], False)
                self.assertEqual(progress["cases"], [])
                self.assertEqual(progress["setup"]["status"], "failed")
                self.assertEqual(progress["setup"]["reason"], "transport_unconfirmed")
                self.assertEqual(progress["setup"]["steps"][-1]["outcome"], "unconfirmed")
                self.assertEqual(len(transcript.calls), unavailable_at + 1)
                self.assertNotIn("synthetic logged-out", setup_path.read_text())
                self.assertEqual(stat.S_IMODE(setup_path.stat().st_mode), 0o600)

    def test_nonstage_target_is_refused_before_any_setup_io(self):
        transcript = Transcript(self)
        argv = list(self.argv)
        argv[argv.index("--username") + 1] = "ProductionCalendarBot"
        code, _, _ = self.run_setup(transcript, argv)
        self.assertEqual(code, smoke.REFUSED)
        self.assertEqual(transcript.calls, [])
        self.assertEqual(self.transport.case_sends, [])


if __name__ == "__main__":
    unittest.main()
