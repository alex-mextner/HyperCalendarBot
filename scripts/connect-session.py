#!/usr/bin/env python3
"""Pyrogram auth bridge for /connect_telegram flow.

Subcommands:
  send_and_sign      — send code + wait for OTP on stdin + sign in (single process)
  check_password     — enter 2FA password (read from stdin to avoid ps aux leak)
  log_out            — invalidate a Pyrogram session
  get_authorizations — return JSON array of active sessions
  resolve_username   — resolve one public username using the connected account

Exit codes: 0 = success, 1 = known error (JSON on stdout), 2 = unexpected error.
"""

from __future__ import annotations

import argparse
import asyncio
import errno
import fcntl
import json
import logging
import os
import re
import stat
import sys
import time
from contextlib import ExitStack
from pathlib import Path
from typing import TextIO

from pyrogram import Client
from pyrogram.errors import (
    FloodWait,
    PasswordHashInvalid,
    PhoneCodeExpired,
    PhoneCodeInvalid,
    PhoneNumberInvalid,
    SessionPasswordNeeded,
)

logger = logging.getLogger("connect-session")

API_ID = int(os.environ.get("MTPROTO_API_ID", "0"))
API_HASH = os.environ.get("MTPROTO_API_HASH", "")

LOG_DIRECTORY = Path("/tmp") / f"hypercal-connect-{os.geteuid()}"
LOG_MAX_FILES = 64
LOG_MAX_BYTES = 256 * 1024
LOG_KEEP_LATEST = 4
LOG_NAME = re.compile(r"hypercal-connect-[0-9]+-[0-9]+\.log")
LOG_COMMANDS = {"send_and_sign", "check_password", "log_out", "get_authorizations", "resolve_username"}


def error_json(code: str, message: str, extra: dict | None = None) -> str:
    # Only fixed classifications enter the operational log, never protocol messages or identities.
    if code in {"SESSION_EXPIRED", "SESSION_OWNER_MISMATCH", "AUTH_QUERY_FAILED"}:
        reason = (extra or {}).get("reason")
        if code == "SESSION_EXPIRED" and reason in {"revoked", "expired", "account_unavailable", "local"}:
            logger.warning("Session query failed code=%s reason=%s", code, reason)
        else:
            logger.warning("Session query failed code=%s", code)
    result = {"error": code, "message": message}
    if extra:
        result.update(extra)
    return json.dumps(result)


def make_client(session_path: str) -> Client:
    p = Path(session_path)
    return Client(
        name=p.with_suffix("").name,
        api_id=API_ID,
        api_hash=API_HASH,
        workdir=str(p.parent) or ".",
        device_model="Desktop",
        system_version="Windows 11",
        app_version="5.9.0",
    )


def flood_wait_json(error: FloodWait) -> str:
    return error_json(
        "FLOOD_WAIT", f"Rate limited for {error.value}s", {"retry_after": error.value}
    )


async def relay_two_factor_passwords(client: Client) -> None:
    """Stay alive after 2fa_required: each stdin line is a password attempt, the result goes to stdout."""
    for line in sys.stdin:
        password = line.rstrip("\n")
        if not password:
            continue
        try:
            await client.check_password(password)
            print(json.dumps({"status": "ok"}))
            break
        except PasswordHashInvalid:
            print(error_json("PASSWORD_INVALID", "Wrong 2FA password"))
            sys.stdout.flush()
        except FloodWait as e:
            print(flood_wait_json(e))
            break


async def sign_in_with_code(client: Client, phone: str, phone_code_hash: str, code: str) -> None:
    try:
        await client.sign_in(phone, phone_code_hash, code)
        print(json.dumps({"status": "ok"}))
    except SessionPasswordNeeded:
        print(json.dumps({"status": "2fa_required"}))
        sys.stdout.flush()
        # Handle 2FA in the same process/connection.
        await relay_two_factor_passwords(client)
    except PhoneCodeInvalid:
        print(error_json("CODE_INVALID", "Invalid verification code"))
        sys.exit(1)
    except PhoneCodeExpired:
        print(error_json("CODE_EXPIRED", "Verification code expired"))
        sys.exit(1)


async def cmd_send_and_sign(args: argparse.Namespace) -> None:
    """Single process: send_code, wait for code on stdin, then sign_in.

    Keeps the same Pyrogram Client + MTProto session alive throughout.
    Avoids CODE_EXPIRED caused by reconnecting with a new session_id.

    Protocol:
      stdout line 1: {"phone_code_hash": "..."} — code sent, waiting for input
      stdin  line 1: the 5-digit OTP code
      stdout line 2: {"status": "ok"} or {"status": "2fa_required"}
      (on error: exit 1 with error JSON on stdout)
    """
    client = make_client(args.session_path)
    await client.connect()
    try:
        sent = await client.send_code(args.phone)
        # Signal: code sent, hash available
        print(json.dumps({"phone_code_hash": sent.phone_code_hash}))
        sys.stdout.flush()

        # Wait for the OTP code on stdin (TypeScript pipes it when user enters)
        code = sys.stdin.readline().rstrip("\n")
        if not code:
            print(error_json("NO_CODE", "No code received on stdin"))
            sys.exit(1)

        await sign_in_with_code(client, args.phone, sent.phone_code_hash, code)
    except PhoneNumberInvalid:
        print(error_json("PHONE_INVALID", "Invalid phone number"))
        sys.exit(1)
    except FloodWait as e:
        print(flood_wait_json(e))
        sys.exit(1)
    finally:
        await client.storage.save()
        await client.disconnect()


async def cmd_check_password(args: argparse.Namespace) -> None:
    password = sys.stdin.readline().rstrip("\n")
    client = make_client(args.session_path)
    await client.connect()
    try:
        await client.check_password(password)
        print(json.dumps({"status": "ok"}))
    except PasswordHashInvalid:
        print(error_json("PASSWORD_INVALID", "Wrong 2FA password"))
        sys.exit(1)
    except FloodWait as e:
        print(flood_wait_json(e))
        sys.exit(1)
    finally:
        await client.storage.save()
        await client.disconnect()


async def cmd_log_out(args: argparse.Namespace) -> None:
    client = make_client(args.session_path)
    await client.connect()
    try:
        await client.log_out()
        print(json.dumps({"status": "ok"}))
    except Exception as e:
        print(error_json("LOG_OUT_FAILED", str(e)))
        raise SystemExit(1) from e
    finally:
        await client.storage.save()
        await client.disconnect()


# Telegram error IDs meaning the stored session can never work again; the keepalive reports these as
# SESSION_EXPIRED so the bot drops the session, anything else is a retryable AUTH_QUERY_FAILED.
FATAL_SESSION_ERRORS = {
    "SESSION_REVOKED",
    "SESSION_EXPIRED",
    "AUTH_KEY_UNREGISTERED",
    "AUTH_KEY_INVALID",
    "USER_DEACTIVATED",
    "USER_DEACTIVATED_BAN",
    "AUTH_KEY_DUPLICATED",
}


def authorization_entry(auth) -> dict:
    return {
        "hash": auth.hash,
        "device_model": auth.device_model,
        "platform": auth.platform,
        "system_version": auth.system_version,
        "app_name": auth.app_name,
        "country": auth.country,
        "region": auth.region,
        "ip": auth.ip,
        "date_active": auth.date_active,
        "current": bool(auth.current),
    }


def fatal_session_reason(reason: str) -> str:
    """Who is to blame for a fatal session error: the user (revoked/expired), their account, or this host."""
    if reason == "SESSION_REVOKED":
        return "revoked"
    if reason.startswith("USER_DEACTIVATED"):
        return "account_unavailable"
    if reason == "AUTH_KEY_DUPLICATED":
        return "local"
    return "expired"


def authorization_failure_json(error: Exception) -> str:
    reason = getattr(error, "ID", "")
    if reason not in FATAL_SESSION_ERRORS:
        return error_json("AUTH_QUERY_FAILED", type(error).__name__)
    return error_json(
        "SESSION_EXPIRED",
        type(error).__name__,
        {"reason": fatal_session_reason(reason)},
    )


async def disconnect_quietly(client: Client) -> None:
    try:
        await client.disconnect()
    except Exception as cleanup_error:
        print(
            f"Session query cleanup: {type(cleanup_error).__name__}",
            file=sys.stderr,
        )
        logger.debug("disconnect failed", exc_info=True)


async def cmd_get_authorizations(args: argparse.Namespace) -> None:
    from pyrogram.raw.functions.account import GetAuthorizations

    client = make_client(args.session_path)
    try:
        await client.connect()
        auths = await client.invoke(GetAuthorizations())
        result = [authorization_entry(a) for a in auths.authorizations]
        print(json.dumps({"authorizations": result}))
    except Exception as e:
        print(authorization_failure_json(e))
        raise SystemExit(1) from e
    finally:
        await disconnect_quietly(client)


async def cmd_resolve_username(args: argparse.Namespace) -> None:
    from pyrogram.raw.functions.contacts import ResolveUsername

    client = make_client(args.session_path)
    try:
        await client.connect()
        owner = await client.get_me()
        if owner.id != args.user_id:
            print(error_json("SESSION_OWNER_MISMATCH", "Connected account does not match requester"))
            raise SystemExit(1)
        # get_users('@name') may resolve through Pyrogram's stale username cache.
        # ResolveUsername asks Telegram for the current owner of this exact public handle.
        resolved = await client.invoke(ResolveUsername(username=args.username.lstrip('@')))
        peer_id = getattr(resolved.peer, "user_id", None)
        if peer_id is None:
            print(json.dumps({"profile": None}))
            return
        user = next((entry for entry in resolved.users if entry.id == peer_id), None)
        if user is None:
            raise ValueError("Resolved user missing from response")
        if getattr(user, "deleted", False) or not hasattr(user, "first_name"):
            print(json.dumps({"profile": None}))
            return
        username = getattr(user, "username", None) or args.username
        print(json.dumps({"profile": {
            "id": user.id,
            "firstName": user.first_name or username,
            "username": username,
        }}))
    except Exception as error:
        if getattr(error, "ID", "") in {"USERNAME_NOT_OCCUPIED", "USERNAME_INVALID"}:
            print(json.dumps({"profile": None}))
            return
        print(authorization_failure_json(error))
        raise SystemExit(1) from error
    finally:
        await disconnect_quietly(client)


def open_log_directory() -> int:
    LOG_DIRECTORY.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(LOG_DIRECTORY, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise PermissionError("Command log directory is not private")
        return fd
    except BaseException:
        os.close(fd)
        raise


def private_log_file(info: os.stat_result) -> bool:
    return (
        stat.S_ISREG(info.st_mode)
        and info.st_uid == os.geteuid()
        and info.st_nlink == 1
        and stat.S_IMODE(info.st_mode) == 0o600
    )


def log_command(fd: int, name: str) -> str | None:
    first = os.pread(fd, 2048, 0).split(b"\n", 1)[0]
    suffix = f" log={LOG_DIRECTORY / name}".encode()
    if not first.endswith(suffix):
        return None
    prefix, separator, value = first.partition(b" INFO Started command=")
    command = value[:-len(suffix)].decode("ascii", errors="replace")
    if not separator or not prefix or command not in LOG_COMMANDS:
        return None
    return command


def log_outcome(fd: int, info: os.stat_result, name: str, command: str) -> str:
    tail = os.pread(fd, 4096, max(0, info.st_size - 4096)).decode("utf-8", errors="replace")
    pattern = re.compile(
        rf" INFO Completed command={re.escape(command)} rc=(-?[0-9]+) "
        rf"elapsed_s=[0-9.]+ log={re.escape(str(LOG_DIRECTORY / name))}$"
    )
    for line in reversed(tail.splitlines()):
        completed = pattern.search(line)
        if completed:
            return "success" if int(completed[1]) == 0 else "failure"
    return "unknown"


class LogRecord:
    def __init__(self, fd: int, name: str, info: os.stat_result, outcome: str):
        self.fd = fd
        self.name = name
        self.info = info
        self.outcome = outcome


def open_log_record(directory_fd: int, name: str, files: ExitStack) -> LogRecord | None:
    if not LOG_NAME.fullmatch(name):
        return None
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
    except OSError as error:
        if error.errno in {errno.ENOENT, errno.ELOOP}:
            return None
        raise
    files.callback(os.close, fd)
    info = os.fstat(fd)
    if not private_log_file(info):
        return None
    command = log_command(fd, name)
    if command is None:
        return None
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return LogRecord(fd, name, info, "active")
    return LogRecord(fd, name, info, log_outcome(fd, info, name, command))


def protected_logs(records: list[LogRecord]) -> set[str]:
    closed = [record for record in records if record.outcome != "active"]
    protected = {record.name for record in records if record.outcome == "active"}
    protected.update(record.name for record in closed[-LOG_KEEP_LATEST:])
    for outcome in ("failure", "unknown"):
        latest = next((record for record in reversed(closed) if record.outcome == outcome), None)
        if latest:
            protected.add(latest.name)
    return protected


def unlink_closed_log(directory_fd: int, record: LogRecord) -> bool:
    try:
        current = os.stat(record.name, dir_fd=directory_fd, follow_symlinks=False)
    except FileNotFoundError:
        return False
    original = record.info
    if not private_log_file(current) or (current.st_dev, current.st_ino) != (original.st_dev, original.st_ino):
        return False
    # The namespace lock and each candidate's flock remain held through this identity check.
    os.unlink(record.name, dir_fd=directory_fd)
    return True


def enforce_log_budget(directory_fd: int, records: list[LogRecord]) -> None:
    records.sort(key=lambda record: (record.info.st_mtime_ns, record.name))
    protected = protected_logs(records)
    count = len(records)
    size = sum(record.info.st_size for record in records)
    for record in records:
        if count <= LOG_MAX_FILES and size <= LOG_MAX_BYTES:
            break
        if record.name not in protected and unlink_closed_log(directory_fd, record):
            count -= 1
            size -= record.info.st_size
    if count > LOG_MAX_FILES or size > LOG_MAX_BYTES:
        logger.warning(
            "Log retention over limit observed_files=%s observed_bytes=%s protected_files=%s",
            count, size, len(protected),
        )


def prune_command_logs(directory_fd: int) -> None:
    try:
        fcntl.flock(directory_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    try:
        with ExitStack() as files:
            records = []
            for name in os.listdir(directory_fd):
                record = open_log_record(directory_fd, name, files)
                if record is not None:
                    records.append(record)
            enforce_log_budget(directory_fd, records)
    except OSError as error:
        # Retention failure must not replace the command's actual result or expose path contents.
        logger.warning("Log retention deferred error_type=%s", type(error).__name__)
    finally:
        fcntl.flock(directory_fd, fcntl.LOCK_UN)


class CommandLog:
    def __init__(self, path: str, directory_fd: int | None, stream: TextIO | None):
        self.path = path
        self.directory_fd = directory_fd
        self.stream = stream
        self.handlers = []
        formatter = logging.Formatter("%(asctime)s %(levelname)s %(message)s")
        outputs = (stream, sys.stderr) if stream is not None else (sys.stderr,)
        for output in outputs:
            handler = logging.StreamHandler(output)
            handler.setFormatter(formatter)
            logger.addHandler(handler)
            self.handlers.append(handler)

    def remove_handlers(self) -> None:
        for handler in self.handlers:
            logger.removeHandler(handler)
            handler.close()

    def close(self) -> None:
        try:
            if self.directory_fd is not None:
                prune_command_logs(self.directory_fd)
        finally:
            self.remove_handlers()
            try:
                if self.stream is not None:
                    self.stream.close()
            except OSError as error:
                print(f"Command log close failed error_type={type(error).__name__}", file=sys.stderr)
            finally:
                if self.directory_fd is not None:
                    os.close(self.directory_fd)


def initialize_command_log(command: str) -> CommandLog:
    """Own a private locked log; never include identities or authentication input."""
    with ExitStack() as resources:
        directory_fd = open_log_directory()
        resources.callback(os.close, directory_fd)
        fcntl.flock(directory_fd, fcntl.LOCK_EX)
        try:
            name = f"hypercal-connect-{time.time_ns()}-{os.getpid()}.log"
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory_fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                stream = os.fdopen(fd, "w")
            except BaseException:
                os.close(fd)
                raise
            resources.callback(stream.close)
            log = CommandLog(str(LOG_DIRECTORY / name), directory_fd, stream)
            resources.callback(log.remove_handlers)
            logger.setLevel(logging.INFO)
            logger.info("Started command=%s log=%s", command, log.path)
        finally:
            fcntl.flock(directory_fd, fcntl.LOCK_UN)
        prune_command_logs(directory_fd)
        resources.pop_all()
        return log


def initialize_stderr_log(command: str, error: OSError) -> CommandLog:
    log = CommandLog("stderr", None, None)
    logger.setLevel(logging.INFO)
    logger.warning("Command file log unavailable error_type=%s", type(error).__name__)
    logger.info("Started command=%s log=%s", command, log.path)
    return log


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)

    p_send_sign = sub.add_parser("send_and_sign")
    p_send_sign.add_argument("--phone", required=True)
    p_send_sign.add_argument("--session_path", required=True)

    p_pass = sub.add_parser("check_password")
    p_pass.add_argument("--session_path", required=True)

    p_logout = sub.add_parser("log_out")
    p_logout.add_argument("--session_path", required=True)

    p_auth = sub.add_parser("get_authorizations")
    p_auth.add_argument("--session_path", required=True)

    p_resolve = sub.add_parser("resolve_username")
    p_resolve.add_argument("--session_path", required=True)
    p_resolve.add_argument("--user_id", type=int, required=True)
    p_resolve.add_argument("--username", required=True)

    args = parser.parse_args()

    commands = {
        "send_and_sign": cmd_send_and_sign,
        "check_password": cmd_check_password,
        "log_out": cmd_log_out,
        "get_authorizations": cmd_get_authorizations,
        "resolve_username": cmd_resolve_username,
    }

    try:
        command_log = initialize_command_log(args.command)
    except OSError as error:
        # Refuse the unsafe/unavailable file path; diagnostics can still use caller-owned stderr.
        command_log = initialize_stderr_log(args.command, error)
    started = time.monotonic()
    exit_code = 0
    try:
        asyncio.run(commands[args.command](args))
    except SystemExit as error:
        exit_code = error.code if isinstance(error.code, int) else 1
        raise
    except Exception as error:
        exit_code = 2
        logger.error("Command failed error_type=%s", type(error).__name__)
        print(error_json("UNEXPECTED", type(error).__name__), file=sys.stderr)
        raise SystemExit(2) from error
    except BaseException:
        # Interrupted execution is unknown, never a successful Completed record.
        exit_code = None
        raise
    finally:
        try:
            if exit_code is not None:
                logger.info("Completed command=%s rc=%s elapsed_s=%.3f log=%s", args.command, exit_code, time.monotonic() - started, command_log.path)
        finally:
            command_log.close()


if __name__ == "__main__":
    main()
