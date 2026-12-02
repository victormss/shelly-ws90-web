"""Unit tests for the async Telegram Bot API client."""

import json
import logging
import urllib.parse

import httpx
import pytest

from app.services.telegram.client import (
    TelegramAPIError,
    TelegramChatUnavailableError,
    TelegramClient,
)

TEST_TOKEN = "123456:SECRET_TOKEN"


def _make_client(handler):
    """Create a TelegramClient backed by an httpx.MockTransport."""
    transport = httpx.MockTransport(handler)
    http_client = httpx.AsyncClient(transport=transport)
    return TelegramClient(TEST_TOKEN, http_client=http_client), http_client


@pytest.mark.asyncio
async def test_telegram_client_request_urls_and_payloads():
    """All client helper methods post to the expected Bot API endpoint and JSON payload."""
    captured: list[tuple[str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append((str(request.url), json.loads(request.content.decode("utf-8"))))
        return httpx.Response(200, json={"ok": True, "result": {}})

    client, http_client = _make_client(handler)
    try:
        markup = {"inline_keyboard": [[{"text": "OK", "callback_data": "menu:main"}]]}
        await client.send_message(chat_id=111, text="<b>Hola</b>", reply_markup=markup)
        await client.edit_message_text(
            chat_id=111,
            message_id=222,
            text="Editado",
            reply_markup=markup,
            parse_mode="HTML",
        )
        await client.answer_callback_query(
            callback_query_id="cb-1",
            text="Hecho",
            show_alert=True,
        )
        await client.set_webhook(
            url="https://meteo.example/api/telegram/webhook",
            secret_token="wh-secret",
        )
        commands = [{"command": "tiempo", "description": "Ver tiempo"}]
        await client.set_my_commands(commands)
    finally:
        await http_client.aclose()

    base = f"https://api.telegram.org/bot{TEST_TOKEN}"
    assert captured == [
        (
            f"{base}/sendMessage",
            {
                "chat_id": 111,
                "text": "<b>Hola</b>",
                "parse_mode": "HTML",
                "reply_markup": markup,
            },
        ),
        (
            f"{base}/editMessageText",
            {
                "chat_id": 111,
                "message_id": 222,
                "text": "Editado",
                "parse_mode": "HTML",
                "reply_markup": markup,
            },
        ),
        (
            f"{base}/answerCallbackQuery",
            {
                "callback_query_id": "cb-1",
                "show_alert": True,
                "text": "Hecho",
            },
        ),
        (
            f"{base}/setWebhook",
            {
                "url": "https://meteo.example/api/telegram/webhook",
                "secret_token": "wh-secret",
            },
        ),
        (
            f"{base}/setMyCommands",
            {"commands": commands},
        ),
    ]
    assert repr(client) == "<TelegramClient>"


@pytest.mark.asyncio
async def test_telegram_client_optional_fields_omitted():
    """Optional reply_markup and answer_callback_query text are omitted when None."""
    captured: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"ok": True, "result": {}})

    client, http_client = _make_client(handler)
    try:
        await client.send_message(chat_id=111, text="Hola")
        await client.edit_message_text(chat_id=111, message_id=5, text="Sin teclado")
        await client.answer_callback_query(callback_query_id="cb-2")
    finally:
        await http_client.aclose()

    assert "reply_markup" not in captured[0]
    assert "reply_markup" not in captured[1]
    assert captured[2] == {"callback_query_id": "cb-2", "show_alert": False}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "description"),
    [
        (403, "Forbidden: bot was blocked by the user"),
        (400, "Bad Request: chat not found"),
        (400, "Bad Request: USER IS DEACTIVATED"),
        (400, "Bad Request: bot was blocked by the user"),
    ],
)
async def test_telegram_client_raises_chat_unavailable(status_code: int, description: str):
    """HTTP 403 and unreachable-chat 400 errors raise TelegramChatUnavailableError."""
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(status_code, json={"ok": False, "description": description})

    client, http_client = _make_client(handler)
    try:
        with pytest.raises(TelegramChatUnavailableError):
            await client.send_message(chat_id=111, text="Hola")
    finally:
        await http_client.aclose()


@pytest.mark.asyncio
async def test_telegram_client_other_400_raises_generic_api_error():
    """Non-availability 400 errors raise TelegramAPIError, not TelegramChatUnavailableError."""
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={"ok": False, "description": "Bad Request: message is not modified"},
        )

    client, http_client = _make_client(handler)
    try:
        with pytest.raises(TelegramAPIError) as exc_info:
            await client.edit_message_text(chat_id=111, message_id=1, text="Igual")
        assert not isinstance(exc_info.value, TelegramChatUnavailableError)
    finally:
        await http_client.aclose()


@pytest.mark.asyncio
async def test_telegram_client_redacts_token_on_http_error():
    """Network/HTTP errors never leak the bot token in exception text or cause."""
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(
            f"Connection failed to https://api.telegram.org/bot{TEST_TOKEN}/sendMessage",
            request=request,
        )

    client, http_client = _make_client(handler)
    try:
        with pytest.raises(TelegramAPIError) as exc_info:
            await client.send_message(chat_id=111, text="Hola")
        err_text = str(exc_info.value)
        assert TEST_TOKEN not in err_text
        assert "SECRET_TOKEN" not in err_text
        assert "ConnectError" in err_text
        assert exc_info.value.__cause__ is None
    finally:
        await http_client.aclose()


@pytest.mark.asyncio
async def test_telegram_client_redacts_token_in_json_error():
    """Telegram JSON error descriptions containing the bot token are redacted."""
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            500,
            json={
                "ok": False,
                "description": f"Upstream error for https://api.telegram.org/bot{TEST_TOKEN}/sendMessage",
            },
        )

    client, http_client = _make_client(handler)
    try:
        with pytest.raises(TelegramAPIError) as exc_info:
            await client.send_message(chat_id=111, text="Hola")
        err_text = str(exc_info.value)
        assert TEST_TOKEN not in err_text
        assert "SECRET_TOKEN" not in err_text
        assert "[REDACTED]" in err_text
    finally:
        await http_client.aclose()


@pytest.mark.asyncio
async def test_telegram_client_strips_token_and_suppresses_httpx_logging():
    """TelegramClient strips token whitespace and sets httpx/httpcore loggers to WARNING."""
    captured_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_urls.append(str(request.url))
        return httpx.Response(200, json={"ok": True, "result": {}})

    transport = httpx.MockTransport(handler)
    http_client = httpx.AsyncClient(transport=transport)
    client = TelegramClient(f"  {TEST_TOKEN}\n ", http_client=http_client)
    try:
        await client.send_message(chat_id=111, text="Hola")
    finally:
        await http_client.aclose()

    assert captured_urls == [f"https://api.telegram.org/bot{TEST_TOKEN}/sendMessage"]
    assert logging.getLogger("httpx").level == logging.WARNING
    assert logging.getLogger("httpcore").level == logging.WARNING


@pytest.mark.asyncio
async def test_telegram_client_redacts_url_encoded_token():
    """URL-encoded bot tokens in error descriptions are redacted."""
    encoded_token = urllib.parse.quote(TEST_TOKEN, safe="")

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            500,
            json={
                "ok": False,
                "description": f"Upstream error for bot{encoded_token}",
            },
        )

    client, http_client = _make_client(handler)
    try:
        with pytest.raises(TelegramAPIError) as exc_info:
            await client.send_message(chat_id=111, text="Hola")
        err_text = str(exc_info.value)
        assert encoded_token not in err_text
        assert TEST_TOKEN not in err_text
        assert "[REDACTED]" in err_text
    finally:
        await http_client.aclose()


@pytest.mark.asyncio
async def test_get_me_returns_bot_profile():
    """get_me posts an empty JSON object to /getMe and returns the bot profile dict."""
    captured: list[tuple[str, dict]] = []
    expected_response = {
        "ok": True,
        "result": {
            "id": 987654321,
            "is_bot": True,
            "first_name": "Estacion Meteo",
            "username": "meteo_ws90_bot",
        },
    }

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append((str(request.url), json.loads(request.content.decode("utf-8"))))
        return httpx.Response(200, json=expected_response)

    client, http_client = _make_client(handler)
    try:
        profile = await client.get_me()
    finally:
        await http_client.aclose()

    assert captured == [(f"https://api.telegram.org/bot{TEST_TOKEN}/getMe", {})]
    assert profile == expected_response
    assert profile["result"]["username"] == "meteo_ws90_bot"
