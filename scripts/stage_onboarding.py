"""Fixed trusted Stage account setup through the installed qa-cli Telegram UI.

This module accepts no PR-supplied selectors, peer, owner ID or callback data. The
transport keeps its validated Stage peer and existing browser-owner guards. Every
write is attempted once; an uncertain send/click stops setup without replay.
"""

import asyncio
import copy
import time
import unicodedata

SETUP_BUDGET_SECONDS = 300
SETUP_CALL_SECONDS = 25
STAGE_TIMEZONE = "Europe/Belgrade"
MAX_MESSAGE_ID = 2**53 - 1


class SetupFailure(Exception):
    """A safe, fixed reason code; never contains qa output or conversation text."""


def normalized(text):
    return " ".join(unicodedata.normalize("NFKC", text).split())


def message_from(payload, *, outgoing, after):
    message = payload.get("message")
    if not isinstance(message, dict):
        raise SetupFailure("missing_message")
    message_id = message.get("id")
    if type(message_id) is not int or not after < message_id <= MAX_MESSAGE_ID:
        raise SetupFailure("stale_or_invalid_message_id")
    if message.get("out") is not outgoing or not isinstance(message.get("text"), str):
        raise SetupFailure("wrong_message_direction_or_shape")
    if outgoing and message.get("status") not in ("succeeded", "read"):
        raise SetupFailure("outgoing_status_unconfirmed")
    buttons = message.get("buttons", [])
    if not isinstance(buttons, list) or any(not isinstance(label, str) for label in buttons):
        raise SetupFailure("invalid_button_shape")
    return {"id": message_id, "text": message["text"], "buttons": buttons}


def require_prompt(message, fragment):
    if normalized(fragment).casefold() not in normalized(message["text"]).casefold():
        raise SetupFailure("unexpected_prompt")


def require_button(message, label):
    if [normalized(button) for button in message["buttons"]].count(normalized(label)) != 1:
        raise SetupFailure("missing_or_ambiguous_button")


class OnboardingSetup:
    def __init__(self, transport, on_progress, clock):
        self.transport = transport
        self.on_progress = on_progress
        self.clock = clock
        self.started = clock()
        self.deadline = self.started + SETUP_BUDGET_SECONDS
        self.phase = "start"
        self.watermark = 0
        self.steps = []
        self.status = "in_progress"
        self.reason = None

    def snapshot(self):
        record = {
            "kind": "fixed_stage_ui_onboarding",
            "status": self.status,
            "phase": self.phase,
            "budget_s": SETUP_BUDGET_SECONDS,
            "elapsed_s": round(max(0, self.clock() - self.started), 3),
            "language": "en",
            "timezone": STAGE_TIMEZONE,
            "steps": copy.deepcopy(self.steps),
        }
        if self.reason is not None:
            record["reason"] = self.reason
        self.on_progress(record)
        return record

    async def call(self, action, *flags):
        remaining = self.deadline - self.clock()
        # qa() includes its existing process/open grace. Keep that grace inside
        # the same absolute setup budget, instead of resetting it per step.
        available = remaining - self.transport.call_grace
        if available < 1:
            raise SetupFailure("setup_deadline")
        timeout = min(SETUP_CALL_SECONDS, available)
        if action == "wait":
            flags = (*flags, "--timeout", f"{timeout:g}")
        code, payload = await asyncio.to_thread(self.transport.qa, action, *flags, timeout=timeout)
        if self.clock() > self.deadline:
            raise SetupFailure("setup_deadline")
        if code != 0 or not isinstance(payload, dict) or payload.get("ok") is not True:
            raise SetupFailure("ui_result_unconfirmed")
        return payload

    async def send(self, phase, text):
        self.phase = phase
        step = {"phase": phase, "action": "send", "outcome": "unconfirmed"}
        self.steps.append(step)
        self.snapshot()  # If the process ends after dispatch, do not claim not-sent.
        payload = await self.call("send", "--text", text)
        message = message_from(payload, outgoing=True, after=self.watermark)
        if message["text"] != text:
            raise SetupFailure("outgoing_ack_mismatch")
        self.watermark = message["id"]
        step.update(outcome="confirmed_outgoing", message_id=message["id"])
        self.snapshot()
        return message["id"]

    async def wait_prompt(self, phase, after, fragment):
        self.phase = phase
        payload = await self.call(
            "wait", "--after", str(after), "--from", "peer", "--contains", fragment
        )
        message = message_from(payload, outgoing=False, after=after)
        require_prompt(message, fragment)
        self.steps.append(
            {
                "phase": phase,
                "action": "observe",
                "outcome": "confirmed_incoming",
                "message_id": message["id"],
            }
        )
        self.watermark = max(self.watermark, message["id"])
        self.snapshot()
        return message

    async def click(self, phase, message, fragment, label):
        self.phase = phase
        # Re-read the exact observed card immediately before clicking. The CLI
        # independently reopens/verifies this Stage peer and requires a unique
        # visible button. Never search older history or invent a message ID.
        payload = await self.call("wait", "--message", str(message["id"]), "--from", "peer")
        current = message_from(payload, outgoing=False, after=message["id"] - 1)
        if current["id"] != message["id"]:
            raise SetupFailure("button_message_mismatch")
        require_prompt(current, fragment)
        require_button(current, label)
        step = {
            "phase": phase,
            "action": "click",
            "outcome": "unconfirmed",
            "message_id": current["id"],
            "button": label,
        }
        self.steps.append(step)
        self.snapshot()
        clicked = await self.call("click", "--message", str(current["id"]), "--button", label)
        if type(clicked.get("message_id")) is not int or clicked["message_id"] != current["id"]:
            raise SetupFailure("click_ack_mismatch")
        if not isinstance(clicked.get("button"), str):
            raise SetupFailure("click_ack_mismatch")
        if normalized(clicked["button"]) != normalized(label):
            raise SetupFailure("click_label_mismatch")
        # A UI click is not the bot's completed transition; the next prompt must
        # independently confirm it before this setup can pass. The installed CLI
        # can fall back to a unique substring if the exact label changes after
        # our reread. A mismatched result remains an unknown activation; this
        # is not atomic label selection, and setup never retries the click.
        step["outcome"] = "ui_activated"
        self.snapshot()

    async def run(self):
        start = await self.send("start", "/start")
        language = await self.wait_prompt("language_prompt", start, "Choose your language")
        await self.click("choose_english", language, "Choose your language", "English")
        await self.wait_prompt("city_prompt", language["id"], "What city are you in?")
        zone_sent = await self.send("set_timezone", STAGE_TIMEZONE)
        zone = await self.wait_prompt("timezone_prompt", zone_sent, STAGE_TIMEZONE)
        await self.click("confirm_timezone", zone, STAGE_TIMEZONE, "Yes ✓")
        country = await self.wait_prompt(
            "country_prompt", zone["id"], "Want to see public holidays"
        )
        await self.click("skip_country", country, "Want to see public holidays", "Skip")
        agenda = await self.wait_prompt(
            "agenda_prompt", country["id"], "Choose a time for the daily agenda"
        )
        await self.click(
            "decline_agenda", agenda, "Choose a time for the daily agenda", "No thanks"
        )
        await self.wait_prompt("onboarding_complete", agenda["id"], "All set!")
        # The normal /start handler reads the saved onboarding flag. Require its
        # fresh welcome response instead of treating a click as DB confirmation.
        confirmed_start = await self.send("verify_saved_onboarding", "/start")
        await self.wait_prompt("ready", confirmed_start, "Welcome back")


async def prepare_onboarding(transport, on_progress, *, refusal_errors=(), clock=time.monotonic):
    setup = OnboardingSetup(transport, on_progress, clock)
    setup.snapshot()
    try:
        await setup.run()
    except refusal_errors:
        setup.status, setup.reason = "failed", "guard_refused"
        setup.snapshot()
        raise
    except SetupFailure as error:
        setup.status, setup.reason = "failed", str(error)
    except (ConnectionError, OSError):
        setup.status, setup.reason = "failed", "transport_unconfirmed"
        # Preserve the normal smoke entry point's infrastructure-unavailable exit.
        # The durable setup evidence still records an uncertain write without replay.
        setup.snapshot()
        raise
    else:
        setup.status = "passed"
    return setup.snapshot()
