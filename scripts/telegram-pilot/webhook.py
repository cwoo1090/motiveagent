"""Inspect and switch the Motive production bot. Credentials come from the environment."""

import argparse
from datetime import datetime, timezone
from http.client import HTTPSConnection, HTTPException
import json
import os
from pathlib import Path
import re
import sys


HOST = "motive-bot.vercel.app"
PATH = "/eve/v1/telegram"
WEBHOOK = f"https://{HOST}{PATH}"
BOT = "motivetesttestbot"
RESEARCH_MENU = Path(__file__).resolve().parents[2] / "agent/lib/telegram/research-menu.json"


class CheckFailed(Exception):
    """Safe operator-facing error without remote response bodies or credentials."""


def request(host, path, body=None, headers=None):
    # HTTPSConnection does not follow redirects. Never forward a secret to a redirect.
    conn = HTTPSConnection(host, timeout=20)
    try:
        conn.request(
            "GET" if body is None else "POST",
            path,
            None if body is None else json.dumps(body),
            {"Content-Type": "application/json", **(headers or {})},
        )
        response = conn.getresponse()
        return response.status, response.read(65536)
    finally:
        conn.close()


def bot_api(token, method, **params):
    status, body = request("api.telegram.org", f"/bot{token}/{method}", params)
    if status != 200:
        raise CheckFailed(f"{method} failed (HTTP {status}).")
    value = json.loads(body)
    if value.get("ok") is not True:
        raise CheckFailed(f"{method} did not succeed.")
    return value["result"]


def check_receiver(secret):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,256}", secret):
        raise CheckFailed("Set TELEGRAM_WEBHOOK_SECRET_TOKEN from production.")
    status, body = request(HOST, "/eve/v1/health")
    if status != 200 or json.loads(body).get("status") != "ready":
        raise CheckFailed(f"Production Eve health is not ready (HTTP {status}).")
    status, _ = request(HOST, PATH, {})
    if status != 401:
        raise CheckFailed(f"Unsigned webhook expected 401, received {status}.")
    # No message, user or callback. Eve acknowledges this probe without starting a turn.
    status, body = request(HOST, PATH, {}, {"X-Telegram-Bot-Api-Secret-Token": secret})
    if status != 200 or body.strip() != b"ok":
        raise CheckFailed(f"Signed empty webhook probe failed (HTTP {status}).")
    print("Production Eve health and webhook authentication verified.")


def show_status(info):
    url = info["url"]
    target = "polling"
    if url:
        target = "production" if url == WEBHOOK else "another URL"
    last_error = info.get("last_error_date")
    timestamp = datetime.fromtimestamp(last_error, timezone.utc).isoformat() if last_error else "none"
    print(f"Webhook: {target}. Pending: {info['pending_update_count']}. Last error UTC: {timestamp}.")


def register_private_menu(token, mode):
    status, _ = request(HOST, "/telegram/schedule")
    items_status, _ = request(HOST, "/telegram/schedule/items")
    if status != 200 or items_status != 403:
        raise CheckFailed("The schedules Mini App is not ready on production.")

    schedule = {"command": "schedule", "description": "내 예약 보기"}
    if mode == "research-menu":
        backtest_status, _ = request(HOST, "/telegram/backtest/00000000-0000-4000-8000-000000000000/data")
        if backtest_status != 403:
            raise CheckFailed("The private backtest result route is not ready on production.")
        research = [
            {"command": item["command"], "description": item["description"]}
            for item in json.loads(RESEARCH_MENU.read_text(encoding="utf-8"))
        ]
    for language in ("", "ko"):
        options = {"scope": {"type": "all_private_chats"}, "language_code": language}
        current = bot_api(token, "getMyCommands", **options)
        if language and not current:
            continue  # This language already inherits the generic private menu.
        existing = {item["command"]: item for item in current}
        if mode == "schedule-menu":
            commands = [item for item in current if item["command"] != "new"]
            if "schedule" not in existing:
                stop = next(
                    (index for index, item in enumerate(commands) if item["command"] == "stop"),
                    len(commands) - 1,
                )
                commands.insert(stop + 1, schedule)
        else:
            commands = [
                existing.get("schedule", schedule),
                *research,
                existing.get("help", {"command": "help", "description": "Motive 사용법"}),
            ]
        if commands != current and bot_api(token, "setMyCommands", commands=commands, **options) is not True:
            raise CheckFailed("Telegram did not confirm the menu change.")
        if bot_api(token, "getMyCommands", **options) != commands:
            raise CheckFailed("Telegram did not return the expected menu.")
    print(f"Verified {mode} in the production private chat menu.")


def run(command):
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "")
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token):
        raise CheckFailed("Set TELEGRAM_BOT_TOKEN from the bot credential store.")
    bot = bot_api(token, "getMe")
    if bot.get("is_bot") is not True or bot.get("username") != BOT:
        raise CheckFailed(f"Expected @{BOT}.")
    paired = os.environ.get("TELEGRAM_PILOT_CHAT_ID")
    if paired:
        chat = bot_api(token, "getChat", chat_id=paired)
        if chat.get("type") != "private" or str(chat.get("id")) != paired:
            raise CheckFailed("Pairing does not match an accessible private chat.")
        print("Paired private chat verified.")
    info = bot_api(token, "getWebhookInfo")
    show_status(info)
    if command == "status":
        return
    if command in ("schedule-menu", "research-menu"):
        if info["url"] != WEBHOOK:
            raise CheckFailed("The production webhook must be registered first.")
        register_private_menu(token, command)
        return
    if info["url"] not in ("", WEBHOOK):
        raise CheckFailed("Another webhook is registered; inspect the bot configuration.")
    if command in ("prepare", "set"):
        secret = os.environ.get("TELEGRAM_WEBHOOK_SECRET_TOKEN", "")
        check_receiver(secret)
        if command == "prepare":
            return
        changed = bot_api(
            token, "setWebhook", url=WEBHOOK, secret_token=secret,
            allowed_updates=["message", "callback_query"], max_connections=1, drop_pending_updates=False,
        )
    else:
        if not info["url"]:
            return
        changed = bot_api(token, "deleteWebhook", drop_pending_updates=False)
    if changed is not True:
        raise CheckFailed("Telegram did not confirm the change; run status.")
    info = bot_api(token, "getWebhookInfo")
    show_status(info)
    if info["url"] != (WEBHOOK if command == "set" else ""):
        raise CheckFailed("Webhook verification failed.")
    if command == "set" and (
        set(info.get("allowed_updates", [])) != {"message", "callback_query"} or info.get("max_connections") != 1
    ):
        raise CheckFailed("Telegram did not confirm the requested delivery settings.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command", choices=("status", "prepare", "set", "remove", "schedule-menu", "research-menu")
    )
    try:
        run(parser.parse_args().command)
    except CheckFailed as error:
        sys.exit(str(error))
    except (HTTPException, OSError, ValueError, KeyError, TypeError) as error:
        # Transport/response exceptions can contain private URLs or response data.
        sys.exit(f"Operation could not be confirmed ({type(error).__name__}). Run status.")
