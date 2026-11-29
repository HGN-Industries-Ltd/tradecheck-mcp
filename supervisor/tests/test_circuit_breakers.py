import pytest
from pydantic import ValidationError

from circuit_breakers import (
    BudgetExceededError,
    BudgetLimits,
    BudgetTracker,
    DoomLoopDetectedError,
    FatalHttpStatusError,
    GatewayCapConfig,
    GatewayCapConfigError,
    ImplicitRetryConfigError,
    NormalizedDoomLoopBreaker,
    validate_http_client_policy,
)


def test_budget_tracker_allows_exact_ceiling_and_trips_on_next() -> None:
    tracker = BudgetTracker(BudgetLimits(max_model_calls=20, max_total_tokens=200_000))
    for _ in range(20):
        tracker.record_call(10_000)
    assert tracker.model_calls == 20
    assert tracker.total_tokens == 200_000

    with pytest.raises(BudgetExceededError, match="Model call ceiling"):
        tracker.record_call(0)
    with pytest.raises(BudgetExceededError, match="auto-restart is forbidden"):
        tracker.record_call(0)


def test_budget_tracker_trips_on_token_overflow() -> None:
    tracker = BudgetTracker(BudgetLimits(max_model_calls=20, max_total_tokens=200_000))
    tracker.record_call(200_000)
    with pytest.raises(BudgetExceededError, match="Total token ceiling"):
        tracker.record_call(1)


def test_doom_loop_normalizes_case_whitespace_and_timestamps() -> None:
    breaker = NormalizedDoomLoopBreaker(threshold=3)
    d1 = breaker.record(
        "Fetch_HTML",
        {"URL": "https://Example.com/Bid ", "ts": 1700000001, "note": "2026-11-29T10:00:00Z  check"},
    )
    d2 = breaker.record(
        "  fetch_html ",
        {"url": "https://example.com/bid", "ts": 1700000099, "note": "2026-11-29T11:22:33+00:00 check"},
    )
    assert d1 == d2

    with pytest.raises(DoomLoopDetectedError, match="fetch_html"):
        breaker.record(
            "FETCH_HTML",
            {"url": "HTTPS://EXAMPLE.COM/BID", "ts": 1700000500, "note": "2026-11-30T00:00:00Z   check"},
        )


def test_http_client_policy_forbids_retries_and_halts_on_4xx_auth() -> None:
    validate_http_client_policy(max_retries=0, status_code=200)

    with pytest.raises(ImplicitRetryConfigError):
        validate_http_client_policy(max_retries=1)

    for status in (400, 401, 403):
        with pytest.raises(FatalHttpStatusError, match=str(status)):
            validate_http_client_policy(max_retries=0, status_code=status)


def test_gateway_cap_config_enforces_https_and_ten_dollar_ceiling() -> None:
    cfg = GatewayCapConfig(base_url="https://gateway.suprawall.dev/v1", daily_cap_usd=10.0)
    assert cfg.daily_cap_usd == 10.0

    with pytest.raises(GatewayCapConfigError):
        GatewayCapConfig(base_url="http://insecure.local", daily_cap_usd=5.0)

    with pytest.raises(ValidationError):
        GatewayCapConfig(base_url="https://gateway.suprawall.dev/v1", daily_cap_usd=10.01)
