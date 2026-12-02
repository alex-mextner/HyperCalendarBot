#!/usr/bin/env python3
"""Send a Telegram message using a user's Pyrogram session."""

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

from recipient_identity import RecipientMismatch, send_to_recipient
from session_errors import session_loss_reason

from pyrogram import Client
from pyrogram.enums import ParseMode
from pyrogram.errors import (
    AuthKeyUnregistered,
    FloodWait,
    PeerIdInvalid,
    SessionRevoked,
    UserDeactivated,
)

API_ID = int(os.environ.get("MTPROTO_API_ID", "0"))
API_HASH = os.environ.get("MTPROTO_API_HASH", "")


def report_session_loss(error: BaseException, reason: str) -> None:
    print(json.dumps({"error": "SESSION_EXPIRED", "message": str(error), "reason": reason}))
    sys.exit(1)


async def send_message(
    session_path: str, user_id: int, text: str, username: str | None
) -> None:
    p = Path(session_path)
    client = Client(
        name=p.with_suffix("").name,
        api_id=API_ID,
        api_hash=API_HASH,
        workdir=str(p.parent) or ".",
    )
    try:
        await client.connect()
        # First-person text is plain: default parsing would strip -- and __ from map
        # place IDs and turn ** or <b> in titles into formatting.
        await send_to_recipient(client, user_id, text, username, parse_mode=ParseMode.DISABLED)
        print(json.dumps({"status": "ok"}))
    except (AuthKeyUnregistered, SessionRevoked, UserDeactivated) as e:
        report_session_loss(
            e,
            "revoked"
            if isinstance(e, SessionRevoked)
            else "account_unavailable"
            if isinstance(e, UserDeactivated)
            else "expired",
        )
    except RecipientMismatch as e:
        print(json.dumps({"error": "RECIPIENT_MISMATCH", "message": str(e)}))
        sys.exit(1)
    except PeerIdInvalid:
        print(
            json.dumps(
                {"error": "PEER_INVALID", "message": f"Cannot reach user {user_id}"}
            )
        )
        sys.exit(1)
    except FloodWait as e:
        print(json.dumps({"error": "FLOOD_WAIT", "retry_after": e.value}))
        sys.exit(1)
    except Exception as e:
        # The remaining authorization-ending RPC errors (AUTH_KEY_INVALID, USER_DEACTIVATED_BAN,
        # AUTH_KEY_DUPLICATED, ...) are reported exactly like the keepalive check reports them.
        reason = session_loss_reason(e)
        if reason is None:
            raise
        report_session_loss(e, reason)
    finally:
        try:
            await client.disconnect()
        except Exception as cleanup_error:
            print(f"Session cleanup: {type(cleanup_error).__name__}", file=sys.stderr)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--session_path", required=True)
    parser.add_argument("--user_id", type=int, required=True)
    parser.add_argument("--text", required=True)
    parser.add_argument("--username", default=None)
    args = parser.parse_args()
    asyncio.run(send_message(args.session_path, args.user_id, args.text, args.username))


if __name__ == "__main__":
    main()
