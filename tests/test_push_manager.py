from __future__ import annotations

from pathlib import Path

import pywebpush
import pytest
from requests import Response
from requests.exceptions import ConnectTimeout

from ciao.web.push import PushManager

SUBJECT = "mailto:ciaobot@users.noreply.github.com"


def _pushed(monkeypatch) -> list[str]:
    endpoints: list[str] = []
    monkeypatch.setattr(
        pywebpush,
        "webpush",
        lambda **kwargs: endpoints.append(kwargs["subscription_info"]["endpoint"]),
    )
    return endpoints


def _manager(tmp_path: Path, subject: str = SUBJECT) -> PushManager:
    manager = PushManager(tmp_path, subject=subject)
    manager.add({"endpoint": "https://push.example/mac"})
    manager.add({"endpoint": "https://push.example/phone"})
    return manager


def test_send_pushes_to_every_subscription(tmp_path: Path, monkeypatch) -> None:
    endpoints = _pushed(monkeypatch)

    _manager(tmp_path).send({"title": "t", "body": "hi", "chat_id": "c1"})

    assert endpoints == ["https://push.example/mac", "https://push.example/phone"]


def test_send_with_empty_subject_skips_webpush_and_keeps_subscriptions(
    tmp_path: Path, monkeypatch
) -> None:
    endpoints = _pushed(monkeypatch)
    manager = _manager(tmp_path, subject="")

    manager.send({"title": "t", "body": "hi", "chat_id": "c1"})

    assert endpoints == []
    assert manager.count() == 2


def test_clear_chat_pushes_to_every_subscription(tmp_path: Path, monkeypatch) -> None:
    endpoints = _pushed(monkeypatch)

    _manager(tmp_path).clear_chat("c1")

    assert endpoints == ["https://push.example/mac", "https://push.example/phone"]


def test_transient_push_failure_does_not_prune_subscriptions(
    tmp_path: Path, monkeypatch, caplog
) -> None:
    def boom(**kwargs):
        raise RuntimeError(f"transient push failure at {kwargs['subscription_info']['endpoint']}")

    monkeypatch.setattr(pywebpush, "webpush", boom)
    manager = _manager(tmp_path)

    manager.send({"title": "t", "body": "hi", "chat_id": "c1"})

    assert manager.count() == 2
    assert "https://push.example/" not in caplog.text


@pytest.mark.parametrize(
    ("status", "expected_message"),
    [(None, "Web Push request timed out"), (503, "Web Push rejected (HTTP 503)")],
)
def test_push_failure_logs_do_not_include_subscription_details(
    tmp_path: Path, monkeypatch, caplog, status: int | None, expected_message: str
) -> None:
    endpoint = "https://push.example/private-subscription-marker"

    def fail(**kwargs):
        if status is None:
            raise ConnectTimeout(f"Request to {endpoint} timed out")
        response = Response()
        response.status_code = status
        raise pywebpush.WebPushException(f"Request to {endpoint} failed", response=response)

    monkeypatch.setattr(pywebpush, "webpush", fail)
    manager = PushManager(tmp_path, subject=SUBJECT)
    manager.add({"endpoint": endpoint})

    manager.send({"title": "t", "body": "hi", "chat_id": "c1"})

    assert "private-subscription-marker" not in caplog.text
    [record] = caplog.records
    assert record.getMessage() == expected_message
    assert record.exc_info is None
    assert manager.count() == 1


@pytest.mark.parametrize("status", [404, 410])
def test_expired_push_subscription_is_pruned(tmp_path: Path, monkeypatch, status: int) -> None:
    def expire_mac(**kwargs):
        if kwargs["subscription_info"]["endpoint"] == "https://push.example/mac":
            response = Response()
            response.status_code = status
            raise pywebpush.WebPushException("Subscription expired", response=response)

    monkeypatch.setattr(pywebpush, "webpush", expire_mac)
    manager = _manager(tmp_path)

    manager.send({"title": "t", "body": "hi", "chat_id": "c1"})
    assert PushManager(tmp_path, subject=SUBJECT).count() == 1
    endpoints = _pushed(monkeypatch)
    manager.send({"title": "t", "body": "hi", "chat_id": "c1"})
    assert endpoints == ["https://push.example/phone"]
