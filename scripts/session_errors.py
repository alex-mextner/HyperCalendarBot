"""Shared classification of Telegram errors that end a personal session's authorization.

Every transport that uses a connected user's session reports a lost authorization the same way:
`{"error": "SESSION_EXPIRED", "reason": <reason>}`. The bot then marks exactly the checked
credential unusable. Any other error (timeouts, FloodWait, recipient privacy) leaves the session
alone. Reasons match `SessionLossReason` in src/services/telegram-session/session-loss.ts.
"""

SESSION_LOSS_REASONS = {
    "SESSION_REVOKED": "revoked",
    "SESSION_EXPIRED": "expired",
    "AUTH_KEY_UNREGISTERED": "expired",
    "AUTH_KEY_INVALID": "expired",
    "USER_DEACTIVATED": "account_unavailable",
    "USER_DEACTIVATED_BAN": "account_unavailable",
    "AUTH_KEY_DUPLICATED": "local",
}


def session_loss_reason(error: BaseException) -> str | None:
    """The loss reason for a Telegram RPC error that ends the authorization, else None."""
    return SESSION_LOSS_REASONS.get(getattr(error, "ID", ""))
