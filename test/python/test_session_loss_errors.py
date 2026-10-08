"""Both personal-session transports must classify Telegram authorization failures identically.

Only a confirmed loss of the authorization may report SESSION_EXPIRED (which makes the bot mark
the stored session unusable). Timeouts, rate limits and recipient privacy errors never do.
All sessions, IDs and messages are synthetic.
"""

import contextlib
import importlib.util
import io
import json
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))

FATAL = {
    "SESSION_REVOKED": "revoked",
    "SESSION_EXPIRED": "expired",
    "AUTH_KEY_UNREGISTERED": "expired",
    "AUTH_KEY_INVALID": "expired",
    "USER_DEACTIVATED": "account_unavailable",
    "USER_DEACTIVATED_BAN": "account_unavailable",
    "AUTH_KEY_DUPLICATED": "local",
}
TRANSIENT = ["USER_PRIVACY_RESTRICTED", "TIMEOUT", ""]


def telegram_error(error_id: str) -> Exception:
    """A Telegram RPC error the way Pyrogram exposes it: the class carries the ID."""
    return type("SyntheticRpcError", (Exception,), {"ID": error_id})("synthetic")


def stub_modules(client) -> dict:
    pyrogram = types.ModuleType("pyrogram")
    pyrogram.Client = lambda **kwargs: client
    errors = types.ModuleType("pyrogram.errors")
    for name in [
        "AuthKeyUnregistered",
        "FloodWait",
        "PasswordHashInvalid",
        "PeerIdInvalid",
        "PhoneCodeExpired",
        "PhoneCodeInvalid",
        "PhoneNumberInvalid",
        "SessionPasswordNeeded",
        "SessionRevoked",
        "UserDeactivated",
    ]:
        setattr(errors, name, type(name, (Exception,), {}))
    enums = types.ModuleType("pyrogram.enums")
    enums.ParseMode = types.SimpleNamespace(DISABLED="disabled")
    account = types.ModuleType("pyrogram.raw.functions.account")
    account.GetAuthorizations = lambda: None
    return {
        "pyrogram": pyrogram,
        "pyrogram.errors": errors,
        "pyrogram.enums": enums,
        "pyrogram.raw.functions.account": account,
    }


def make_client(phase: str, error: Exception):
    client = types.SimpleNamespace(
        connect=AsyncMock(),
        invoke=AsyncMock(),
        disconnect=AsyncMock(),
        send_message=AsyncMock(),
        get_users=AsyncMock(),
        resolve_peer=AsyncMock(),
        storage=types.SimpleNamespace(save=AsyncMock()),
    )
    getattr(client, phase).side_effect = error
    return client


def load(filename: str, modules: dict):
    spec = importlib.util.spec_from_file_location(
        "synthetic_" + filename.replace("-", "_").replace(".py", ""), SCRIPTS / filename
    )
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, modules):
        spec.loader.exec_module(module)
    return module


async def run_sender(phase: str, error: Exception):
    client = make_client(phase, error)
    modules = stub_modules(client)
    module = load("send-as-user.py", modules)
    output = io.StringIO()
    with (
        patch.dict(sys.modules, modules),
        contextlib.redirect_stdout(output),
        contextlib.redirect_stderr(io.StringIO()),
    ):
        try:
            await module.send_message("/tmp/synthetic.session", 5000000001, "synthetic", None)
        except SystemExit:
            pass
    client.disconnect.assert_awaited_once()
    return json.loads(output.getvalue()) if output.getvalue() else None


async def run_keepalive(phase: str, error: Exception):
    client = make_client(phase, error)
    modules = stub_modules(client)
    module = load("connect-session.py", modules)
    output = io.StringIO()
    with (
        patch.dict(sys.modules, modules),
        contextlib.redirect_stdout(output),
        contextlib.redirect_stderr(io.StringIO()),
        self_exit(),
    ):
        await module.cmd_get_authorizations(types.SimpleNamespace(session_path="/tmp/synthetic.session"))
    return json.loads(output.getvalue())


@contextlib.contextmanager
def self_exit():
    try:
        yield
    except SystemExit:
        pass


class SessionLossClassification(unittest.IsolatedAsyncioTestCase):
    async def test_fatal_authorization_errors_report_the_same_reason_in_both_transports(self):
        for error_id, reason in FATAL.items():
            for sender_phase, keepalive_phase in [("connect", "connect"), ("send_message", "invoke")]:
                with self.subTest(error_id=error_id, phase=sender_phase):
                    sent = await run_sender(sender_phase, telegram_error(error_id))
                    checked = await run_keepalive(keepalive_phase, telegram_error(error_id))
                    self.assertEqual(sent["error"], "SESSION_EXPIRED")
                    self.assertEqual(sent["reason"], reason)
                    self.assertEqual(checked["error"], "SESSION_EXPIRED")
                    self.assertEqual(checked["reason"], reason)

    async def test_transient_and_recipient_errors_never_report_a_lost_session(self):
        for error_id in TRANSIENT:
            for error in [telegram_error(error_id), TimeoutError("synthetic")]:
                with self.subTest(error_id=error_id, error=type(error).__name__):
                    with self.assertRaises(type(error)):
                        await run_sender("send_message", error)
                    checked = await run_keepalive("invoke", error)
                    self.assertEqual(checked["error"], "AUTH_QUERY_FAILED")
                    self.assertNotIn("reason", checked)


if __name__ == "__main__":
    unittest.main()
