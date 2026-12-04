"""Run the production auth protocol with an in-memory Telegram client, without network access."""

import os
import runpy
import sys
import types
from pathlib import Path


errors = types.ModuleType("pyrogram.errors")
for name in [
    "FloodWait",
    "PasswordHashInvalid",
    "PhoneCodeExpired",
    "PhoneCodeInvalid",
    "PhoneNumberInvalid",
    "SessionPasswordNeeded",
]:
    setattr(errors, name, type(name, (Exception,), {}))


class Client:
    def __init__(self, **kwargs):
        self.storage = self
        self.password_attempts = 0

    async def connect(self):
        pass

    async def disconnect(self):
        pass

    async def save(self):
        pass

    async def send_code(self, phone):
        return types.SimpleNamespace(phone_code_hash="synthetic-code-hash")

    async def sign_in(self, phone, code_hash, code):
        if code == "11111":
            raise errors.PhoneCodeInvalid()
        if code != "22222" or code_hash != "synthetic-code-hash":
            raise AssertionError("unexpected synthetic sign-in input")
        raise errors.SessionPasswordNeeded()

    async def check_password(self, password):
        self.password_attempts += 1
        if password == "wrong synthetic password":
            raise errors.PasswordHashInvalid()
        if password == "rate limited synthetic password":
            error = errors.FloodWait()
            error.value = 120
            raise error
        if password != "correct synthetic password" or self.password_attempts != 3:
            raise AssertionError("the same client must receive all three password attempts")


pyrogram = types.ModuleType("pyrogram")
pyrogram.Client = Client
sys.modules["pyrogram"] = pyrogram
sys.modules["pyrogram.errors"] = errors
os.environ["MTPROTO_API_ID"] = "1"
os.environ["MTPROTO_API_HASH"] = "synthetic"
runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/connect-session.py"), run_name="__main__")
