"""Real setup state machine and qa argv contract; run only in established CI."""

import subprocess
import unittest

from stage_onboarding_support import Transcript, message


class StageOnboardingTests(unittest.TestCase):
    def test_complete_ui_flow_requires_saved_state_on_a_fresh_start(self):
        transcript = Transcript(self)
        result = transcript.execute()
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["phase"], "ready")
        self.assertEqual(result["timezone"], "Europe/Belgrade")
        self.assertEqual(len(transcript.calls), 18)
        self.assertEqual(
            [
                step["message_id"]
                for step in result["steps"]
                if step["outcome"] == "confirmed_outgoing"
            ],
            [100, 103, 109],
        )
        self.assertEqual(
            [step["button"] for step in result["steps"] if step["action"] == "click"],
            ["English", "Yes ✓", "Skip", "No thanks"],
        )
        self.assertEqual(
            result["steps"][-1],
            {
                "phase": "ready",
                "action": "observe",
                "outcome": "confirmed_incoming",
                "message_id": 110,
            },
        )
        self.assertTrue(
            all(record["status"] == "in_progress" for record in transcript.progress[:-1])
        )

    def test_invalid_or_stale_incoming_response_never_reaches_a_click(self):
        responses = [
            message(100, "Choose your language", buttons=["English"]),
            message(101, "Choose your language", outgoing=True, buttons=["English"]),
            message(True, "Choose your language", buttons=["English"]),
            message(101.5, "Choose your language", buttons=["English"]),
            {"ok": True, "message": {"id": 101, "out": False, "text": None}},
            {
                "ok": True,
                "message": {
                    "id": 101,
                    "out": False,
                    "text": "Choose your language",
                    "buttons": "English",
                },
            },
        ]
        for response in responses:
            with self.subTest(response=response):
                transcript = Transcript(self)
                transcript.overrides[1] = response
                result = transcript.execute()
                self.assertEqual(result["status"], "failed")
                self.assertEqual(len(transcript.calls), 2)
                self.assertFalse(any(call["action"] == "click" for call in transcript.calls))

    def test_unconfirmed_outgoing_status_never_establishes_the_watermark(self):
        for status in [None, "pending", "failed", "unknown"]:
            with self.subTest(status=status):
                transcript = Transcript(self)
                payload = message(100, "/start", outgoing=True)
                payload["message"]["status"] = status
                transcript.overrides[0] = payload
                result = transcript.execute()
                self.assertEqual(result["reason"], "outgoing_status_unconfirmed")
                self.assertEqual(len(transcript.calls), 1)
                self.assertEqual(result["steps"][-1]["outcome"], "unconfirmed")

    def test_edited_language_message_is_not_a_fresh_timezone_prompt(self):
        transcript = Transcript(self)
        transcript.overrides[4] = message(101, "What city are you in?")
        result = transcript.execute()
        self.assertEqual(result["reason"], "stale_or_invalid_message_id")
        self.assertEqual(len(transcript.calls), 5)

    def test_late_onboarding_reply_cannot_confirm_final_saved_state(self):
        transcript = Transcript(self)
        transcript.overrides[17] = message(108, "Welcome back!")
        result = transcript.execute()
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["reason"], "stale_or_invalid_message_id")
        self.assertEqual(result["steps"][-1]["phase"], "verify_saved_onboarding")

    def test_reread_requires_the_same_card_and_unique_exact_button(self):
        responses = [
            message(102, "Choose your language", buttons=["English"]),
            message(101, "Choose your language", buttons=["English", " English "]),
            message(101, "Choose your language", buttons=["English alternative"]),
            message(101, "Another prompt", buttons=["English"]),
        ]
        for response in responses:
            with self.subTest(response=response):
                transcript = Transcript(self)
                transcript.overrides[2] = response
                result = transcript.execute()
                self.assertEqual(result["status"], "failed")
                self.assertEqual(len(transcript.calls), 3)
                self.assertFalse(any(call["action"] == "click" for call in transcript.calls))

    def test_click_result_does_not_promote_a_different_button_or_id_to_success(self):
        for response in [
            {"ok": True, "message_id": True, "button": "English"},
            {"ok": True, "message_id": 102, "button": "English"},
            {"ok": True, "message_id": 101, "button": "English alternative"},
            {"ok": True, "message_id": 101, "button": None},
        ]:
            with self.subTest(response=response):
                transcript = Transcript(self)
                transcript.overrides[3] = response
                result = transcript.execute()
                self.assertEqual(result["status"], "failed")
                self.assertEqual(len(transcript.calls), 4)
                self.assertEqual(result["steps"][-1]["outcome"], "unconfirmed")

    def test_unknown_send_or_click_is_attempted_once_and_not_replayed(self):
        for index in [0, 3, 14]:
            with self.subTest(index=index):
                transcript = Transcript(self)
                transcript.failures[index] = 1
                transcript.overrides[index] = {"ok": False, "error": "response lost"}
                result = transcript.execute()
                self.assertEqual(result["status"], "failed")
                self.assertEqual(result["reason"], "ui_result_unconfirmed")
                self.assertEqual(len(transcript.calls), index + 1)
                self.assertEqual(result["steps"][-1]["outcome"], "unconfirmed")
                self.assertNotIn("response lost", str(result))

    def test_lost_click_process_ack_stops_without_reclick(self):
        transcript = Transcript(self)
        transcript.exceptions[3] = subprocess.TimeoutExpired(["qa", "click"], 85)
        with self.assertRaises(ConnectionError):
            transcript.execute()
        result = transcript.progress[-1]
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["reason"], "transport_unconfirmed")
        self.assertEqual(len(transcript.calls), 4)
        self.assertEqual(result["steps"][-1]["outcome"], "unconfirmed")

    def test_one_absolute_deadline_includes_each_subprocess_grace(self):
        transcript = Transcript(self)
        transcript.advance = 80
        result = transcript.execute()
        self.assertEqual(result["reason"], "setup_deadline")
        self.assertEqual(result["budget_s"], 300)
        self.assertEqual(len(transcript.calls), 3)
        self.assertTrue(all(call["timeout"] <= 300 - call["at"] for call in transcript.calls))
        self.assertFalse(any(call["action"] == "click" for call in transcript.calls))

    def test_uncertain_write_evidence_is_recorded_before_dispatch(self):
        transcript = Transcript(self)

        def observe_dispatch(action):
            if action in ("send", "click"):
                self.assertEqual(transcript.progress[-1]["steps"][-1]["action"], action)
                self.assertEqual(transcript.progress[-1]["steps"][-1]["outcome"], "unconfirmed")

        transcript.on_call = observe_dispatch
        self.assertEqual(transcript.execute()["status"], "passed")


if __name__ == "__main__":
    unittest.main()
