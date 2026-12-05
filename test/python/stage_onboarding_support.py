"""Scripted qa subprocess boundary for the real fixed Stage onboarding helper."""

import asyncio
import copy
import importlib.util
import json
import subprocess
from types import SimpleNamespace
from unittest import mock

from stage_smoke_support import ROOT, STAGE_PEER, smoke

SPEC = importlib.util.spec_from_file_location(
    "stage_onboarding", ROOT / "scripts/stage_onboarding.py"
)
onboarding = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(onboarding)
USERNAME = "HyperCalendarStageBot"


def message(message_id, text, *, outgoing=False, buttons=()):
    return {
        "ok": True,
        "message": {
            "id": message_id,
            "out": outgoing,
            "text": text,
            "status": "succeeded" if outgoing else None,
            "buttons": list(buttons),
        },
    }


def expected_flow():
    language = message(101, "Choose your language", buttons=["English", "Русский"])
    zone = message(
        104, "Your timezone: Europe/Belgrade (UTC+01:00)", buttons=["Yes ✓", "No, different city"]
    )
    country = message(106, "Want to see public holidays?", buttons=["Yes, RS", "Skip"])
    agenda = message(107, "Choose a time for the daily agenda", buttons=["08:00", "No thanks"])
    return [
        ("send", ["--text", "/start"], message(100, "/start", outgoing=True)),
        (
            "wait",
            ["--after", "100", "--from", "peer", "--contains", "Choose your language"],
            language,
        ),
        ("wait", ["--message", "101", "--from", "peer"], language),
        (
            "click",
            ["--message", "101", "--button", "English"],
            {"ok": True, "message_id": 101, "button": "English"},
        ),
        (
            "wait",
            ["--after", "101", "--from", "peer", "--contains", "What city are you in?"],
            message(102, "What city are you in?"),
        ),
        ("send", ["--text", "Europe/Belgrade"], message(103, "Europe/Belgrade", outgoing=True)),
        ("wait", ["--after", "103", "--from", "peer", "--contains", "Europe/Belgrade"], zone),
        ("wait", ["--message", "104", "--from", "peer"], zone),
        (
            "click",
            ["--message", "104", "--button", "Yes ✓"],
            {"ok": True, "message_id": 104, "button": "Yes ✓"},
        ),
        (
            "wait",
            ["--after", "104", "--from", "peer", "--contains", "Want to see public holidays"],
            country,
        ),
        ("wait", ["--message", "106", "--from", "peer"], country),
        (
            "click",
            ["--message", "106", "--button", "Skip"],
            {"ok": True, "message_id": 106, "button": "Skip"},
        ),
        (
            "wait",
            [
                "--after",
                "106",
                "--from",
                "peer",
                "--contains",
                "Choose a time for the daily agenda",
            ],
            agenda,
        ),
        ("wait", ["--message", "107", "--from", "peer"], agenda),
        (
            "click",
            ["--message", "107", "--button", "No thanks"],
            {"ok": True, "message_id": 107, "button": "No thanks"},
        ),
        (
            "wait",
            ["--after", "107", "--from", "peer", "--contains", "All set!"],
            message(108, "All set!"),
        ),
        ("send", ["--text", "/start"], message(109, "/start", outgoing=True)),
        (
            "wait",
            ["--after", "109", "--from", "peer", "--contains", "Welcome back"],
            message(110, "Welcome back!"),
        ),
    ]


class Clock:
    def __init__(self):
        self.value = 0.0

    def __call__(self):
        return self.value


class Transcript:
    """Only the external CLI process is replaced; its argument builder stays real."""

    def __init__(self, test):
        self.test = test
        self.flow = copy.deepcopy(expected_flow())
        self.calls = []
        self.overrides = {}
        self.failures = {}
        self.exceptions = {}
        self.clock = Clock()
        self.advance = 0.1
        self.on_call = None
        self.progress = []

    def transport(self):
        return smoke.QaCliTransport("/trusted/qa", STAGE_PEER, USERNAME)

    def run(self, argv, **kwargs):
        index = len(self.calls)
        self.test.assertLess(index, len(self.flow), "unexpected extra UI action")
        action, expected_flags, default = self.flow[index]
        flags = argv[8:]
        if action == "wait":
            self.test.assertEqual(flags[-2], "--timeout")
            self.test.assertGreater(float(flags[-1]), 0)
            self.test.assertLessEqual(float(flags[-1]), onboarding.SETUP_CALL_SECONDS)
            flags = flags[:-2]
        self.test.assertEqual(
            argv[:8],
            [
                "/trusted/qa",
                "telegram",
                "chat",
                action,
                "--peer",
                STAGE_PEER,
                "--username",
                USERNAME,
            ],
        )
        self.test.assertEqual(flags, expected_flags)
        self.test.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
        self.test.assertIs(kwargs["check"], False)
        self.test.assertIs(kwargs["capture_output"], True)
        self.test.assertIs(kwargs["text"], True)
        self.calls.append(
            {"action": action, "argv": list(argv), "timeout": kwargs["timeout"], "at": self.clock()}
        )
        if self.on_call:
            self.on_call(action)
        self.clock.value += self.advance
        if index in self.exceptions:
            raise self.exceptions[index]
        code = self.failures.get(index, 0)
        payload = self.overrides.get(index, default)
        return SimpleNamespace(
            returncode=code, stdout="qa output\n" + json.dumps(payload), stderr=""
        )

    def patched(self):
        return mock.patch.object(smoke.subprocess, "run", side_effect=self.run)

    def execute(self):
        with self.patched():
            return asyncio.run(
                onboarding.prepare_onboarding(
                    self.transport(),
                    self.progress.append,
                    refusal_errors=(smoke.Refused,),
                    clock=self.clock,
                )
            )
