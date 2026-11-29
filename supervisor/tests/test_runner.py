from __future__ import annotations

import json
import sys
import types
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from pydantic import ValidationError

from supervisor.circuit_breakers import (
    BudgetExceededError,
    BudgetLimits,
    DoomLoopDetectedError,
    FatalHttpStatusError,
    GatewayCapConfig,
    GatewayCapConfigError,
    ImplicitRetryConfigError,
)
from supervisor.config import SupervisorConfig, load_supervisor_config
from supervisor.dead_letter import DeadLetterPayload
from supervisor.publishers import GcsSnapshotPublisher, GitHubPrPublisher, PullRequestReceipt
from supervisor.repair_agent import (
    GeminiHydrogenRepairAgent,
    RepairAttemptRequest,
    RepairTurnResult,
    ToolInvocation,
    load_lazy_skill,
)
from supervisor.runner import main as runner_main
from supervisor.runner import run_daily_cycle
from supervisor.snapshot_builder import build_snapshot
from supervisor.snapshot_builder import main as snapshot_builder_main
from supervisor.upstream_sources import (
    DEFAULT_UK_COMPANIES,
    DEFAULT_US_TRADE_REMEDIES,
    SchemaDriftDetail,
    UpstreamDriftReport,
)
from supervisor.verification_gate import (
    TestImmutabilityViolationError,
    VerificationGateResult,
)


def _base_env(**overrides: str) -> dict[str, str]:
    env = {
        "GEMINI_API_KEY": "billed-gemini-api-key",
        "AI_GATEWAY_BASE_URL": "https://gateway.suprawall.dev/v1",
        "AI_GATEWAY_DAILY_CAP_USD": "10.0",
        "HTTP_MAX_RETRIES": "0",
        "GCS_SNAPSHOT_BUCKET": "paidmcp-snapshots-prod",
        "GITHUB_REPO": "paidmcp/paidmcp",
        "GITHUB_TOKEN": "ghp_test_token",
        "DEAD_LETTER_EMAIL": "ops@paidmcp.dev",
        "RESEND_API_KEY": "re_live_test",
    }
    env.update(overrides)
    return env


def _sample_production_payload() -> dict[str, Any]:
    return {
        "uk_tariff_commodities": [
            ("3209100000", "Paints", 6.0, None, 20.0, json.dumps({"EU": 0.0}), None, "2026-01-01")
        ],
        "us_hts_commodities": [
            ("8517.13.00.00", "Smartphones", 0.0, None, json.dumps({"USMCA": 0.0}), 35.0, "No.", None, 0.0)
        ],
        "us_trade_remedies": list(DEFAULT_US_TRADE_REMEDIES),
        "sanctions_entries": [
            ("fcdo-RUS0196", "UK_FCDO", "RUS0196", "ENTITY", "Sberbank", "sberbank", "Russia", "2022-03-01", "RU")
        ],
        "sanctions_aliases": [("fcdo-RUS0196", "Sberbank PAO", "sberbank pao")],
        "uk_companies": list(DEFAULT_UK_COMPANIES),
        "source_digests": {"uk_trade_tariff": "abc"},
    }


def _sample_drift_report(pack_id: str = "tariff") -> UpstreamDriftReport:
    return UpstreamDriftReport(
        status="SCHEMA_DRIFT_DETECTED",
        drifts=(
            SchemaDriftDetail(
                pack_id=pack_id,  # type: ignore[arg-type]
                source="uk_trade_tariff",
                error_signature="Missing required 'data.attributes.goods_nomenclature_item_id'",
                sample_payload_excerpt='{"data": {"attributes": {}}}',
            ),
        ),
        source_digests={},
        production_payload=None,
    )


class FakeGcsStorageClient:
    def __init__(self) -> None:
        self.uploads: list[tuple[str, str, str, Any]] = []

    def bucket(self, name: str) -> Any:
        parent = self

        class FakeBlob:
            def __init__(self, obj_name: str) -> None:
                self._obj_name = obj_name

            def upload_from_filename(self, filename: str, *, content_type: str, retry: Any) -> None:
                parent.uploads.append((name, self._obj_name, content_type, retry))

        class FakeBucket:
            def blob(self, obj_name: str) -> FakeBlob:
                return FakeBlob(obj_name)

        return FakeBucket()


# --- Config Tests ---


def test_load_supervisor_config_supports_gemini_api_key_and_vertex_ai() -> None:
    cfg = load_supervisor_config(_base_env())
    assert cfg.auth_mode == "gemini_api_key"
    assert cfg.model_name == "gemini-4-hydrogen"
    assert cfg.thinking_effort == "low"
    assert cfg.http_max_retries == 0
    assert cfg.gateway.daily_cap_usd == 10.0
    assert cfg.budget == BudgetLimits(max_model_calls=20, max_total_tokens=200_000)

    vertex_env = _base_env(
        GEMINI_API_KEY="",
        GOOGLE_GENAI_USE_VERTEXAI="true",
        GOOGLE_CLOUD_PROJECT="paidmcp-prod",
        SUPERVISOR_THINKING_EFFORT="minimal",
    )
    vertex_cfg = load_supervisor_config(vertex_env)
    assert vertex_cfg.auth_mode == "vertex_ai"
    assert vertex_cfg.google_cloud_project == "paidmcp-prod"
    assert vertex_cfg.thinking_effort == "minimal"


def test_load_supervisor_config_enforces_hard_invariants() -> None:
    no_auth = _base_env(GEMINI_API_KEY="", GOOGLE_GENAI_USE_VERTEXAI="false")
    with pytest.raises(ValueError, match="zero consumer login fallback"):
        load_supervisor_config(no_auth)

    with pytest.raises(ValueError, match="Consumer agy login wrapping is strictly forbidden"):
        load_supervisor_config(_base_env(AGY_CONSUMER_LOGIN="true"))

    with pytest.raises(ImplicitRetryConfigError):
        load_supervisor_config(_base_env(HTTP_MAX_RETRIES="2"))

    with pytest.raises(ValidationError):
        load_supervisor_config(_base_env(AI_GATEWAY_DAILY_CAP_USD="10.50"))

    with pytest.raises(GatewayCapConfigError):
        load_supervisor_config(_base_env(AI_GATEWAY_BASE_URL="http://insecure.local"))

    with pytest.raises(ValueError, match="owner/repo"):
        load_supervisor_config(_base_env(GITHUB_REPO="invalid-repo"))

    with pytest.raises(ValueError, match="Invalid email address"):
        load_supervisor_config(_base_env(DEAD_LETTER_EMAIL="not-an-email"))

    with pytest.raises(ValueError, match="SUPERVISOR_THINKING_EFFORT"):
        load_supervisor_config(_base_env(SUPERVISOR_THINKING_EFFORT="high"))

    with pytest.raises(ValueError, match="GOOGLE_CLOUD_PROJECT"):
        load_supervisor_config(_base_env(GEMINI_API_KEY="", GOOGLE_GENAI_USE_VERTEXAI="true"))


# --- Lazy Skills & Repair Agent Tests ---


def test_lazy_skill_loader_and_gemini_hydrogen_agent(monkeypatch: pytest.MonkeyPatch) -> None:
    assert "Tariff Upstream Drift Repair Skill" in load_lazy_skill("tariff")
    assert "Sanctions Upstream Drift Repair Skill" in load_lazy_skill("sanctions")
    assert "Snapshot Schema & Regulatory Rule Drift Repair Skill" in load_lazy_skill("snapshot_schema")
    with pytest.raises(ValueError, match="Unknown pack_id"):
        load_lazy_skill("nonexistent")

    cfg = load_supervisor_config(_base_env())
    received_requests: list[RepairAttemptRequest] = []

    def fake_runner(req: RepairAttemptRequest) -> RepairTurnResult:
        received_requests.append(req)
        return RepairTurnResult(
            summary="Fixed UK tariff parser",
            modified_files=("supervisor/upstream_sources.py",),
            tokens_used=4500,
            tool_calls=(ToolInvocation(tool_name="edit_file", args={"path": "upstream_sources.py"}),),
        )

    agent = GeminiHydrogenRepairAgent(cfg, model_runner=fake_runner)
    res = agent.attempt_repair(
        pack_id="tariff",
        drift_details=_sample_drift_report("tariff").drifts,
        attempt_number=1,
    )
    assert res.tokens_used == 4500
    assert agent.budget.model_calls == 1
    assert agent.budget.total_tokens == 4500
    spec = agent.build_subagent_spec(received_requests[0])
    assert spec["model"] == "gemini-4-hydrogen"
    assert spec["thinking_effort"] == "low"
    assert spec["max_retries"] == 0
    assert spec["base_url"] == "https://gateway.suprawall.dev/v1"

    with pytest.raises(ValueError, match="Attempt 2"):
        agent.attempt_repair(
            pack_id="tariff",
            drift_details=_sample_drift_report("tariff").drifts,
            attempt_number=3,  # type: ignore[arg-type]
        )

    # Test dynamic google-antigravity v0.1.24 SDK integration path with a fake module
    fake_sdk = types.ModuleType("google_antigravity")
    fake_types = types.SimpleNamespace(
        SubagentConfig=lambda **kwargs: types.SimpleNamespace(**kwargs)
    )
    fake_sdk.types = fake_types  # type: ignore[attr-defined]
    fake_sdk.run_subagent = lambda subagent_cfg, **kwargs: types.SimpleNamespace(  # type: ignore[attr-defined]
        summary=f"ran {subagent_cfg.model}",
        modified_files=("supervisor/upstream_sources.py",),
        tokens_used=1200,
        tool_calls=(),
    )
    monkeypatch.setitem(sys.modules, "google_antigravity", fake_sdk)
    sdk_agent = GeminiHydrogenRepairAgent(cfg)
    sdk_res = sdk_agent.attempt_repair(
        pack_id="sanctions",
        drift_details=_sample_drift_report("sanctions").drifts,
        attempt_number=1,
        previous_gate_stderr="prev err",
    )
    assert sdk_res.summary == "ran gemini-4-hydrogen"
    assert sdk_agent.budget.total_tokens == 1200


# --- Publishers & Snapshot Builder Tests ---


@respx.mock
def test_publishers_and_snapshot_builder_cli(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sqlite_path = tmp_path / "fixture.sqlite"
    manifest_path = tmp_path / "fixture.manifest.json"
    monkeypatch.setattr(
        sys,
        "argv",
        ["snapshot_builder.py", "--mode", "fixture", "--output", str(sqlite_path), "--manifest", str(manifest_path)],
    )
    snapshot_builder_main()
    assert sqlite_path.exists()
    assert manifest_path.exists()

    with pytest.raises(ValueError, match="Unsupported snapshot build mode"):
        build_snapshot(sqlite_path, mode="invalid")
    with pytest.raises(ValueError, match="production_payload"):
        build_snapshot(sqlite_path, mode="production", production_payload=None)

    fake_gcs = FakeGcsStorageClient()
    gcs_pub = GcsSnapshotPublisher("paidmcp-snapshots-prod", storage_client=fake_gcs)
    receipt = gcs_pub.publish_snapshot(sqlite_path, manifest_path, date_stamp="20261129")
    assert receipt.dated_sqlite_uri == "gs://paidmcp-snapshots-prod/snapshots/paidmcp_20261129.sqlite"
    assert receipt.latest_sqlite_uri == "gs://paidmcp-snapshots-prod/snapshots/paidmcp_latest.sqlite"
    assert receipt.manifest_uri == "gs://paidmcp-snapshots-prod/snapshots/snapshot_manifest.json"
    assert len(fake_gcs.uploads) == 3
    assert all(upload[3] is None for upload in fake_gcs.uploads)

    pr_route = respx.post("https://api.github.com/repos/paidmcp/paidmcp/pulls").mock(
        return_value=httpx.Response(201, json={"number": 42, "html_url": "https://github.com/paidmcp/paidmcp/pull/42"})
    )
    gh_pub = GitHubPrPublisher("paidmcp/paidmcp", "ghp_token")
    pr_receipt = gh_pub.open_drift_pr(branch="supervisor/fix-1", title="Fix drift", body="Body")
    assert pr_route.call_count == 1
    assert pr_receipt == PullRequestReceipt(
        number=42,
        html_url="https://github.com/paidmcp/paidmcp/pull/42",
        branch="supervisor/fix-1",
    )

    respx.post("https://api.github.com/repos/paidmcp/paidmcp/pulls").mock(
        return_value=httpx.Response(401, text="bad credentials")
    )
    with pytest.raises(FatalHttpStatusError, match="401"):
        gh_pub.open_drift_pr(branch="supervisor/fix-2", title="Fix drift", body="Body")

    with pytest.raises(ValueError, match="GITHUB_TOKEN"):
        GitHubPrPublisher("paidmcp/paidmcp", None).open_drift_pr(
            branch="b", title="t", body="body"
        )


# --- Runner State Machine Tests (All 5+ Paths) ---


def test_runner_fast_path_clean_snapshot_refresh_zero_llm_calls(tmp_path: Path) -> None:
    cfg = load_supervisor_config(_base_env())
    fake_gcs = FakeGcsStorageClient()
    resets: list[Path] = []
    dead_letters: list[DeadLetterPayload] = []

    def fail_if_agent_called(_: RepairAttemptRequest) -> RepairTurnResult:
        raise AssertionError("Fast path MUST execute with zero LLM calls")

    outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-fast-01",
        workspace_reset_fn=lambda p: resets.append(p),
        upstream_collector=lambda: UpstreamDriftReport(
            status="DATA_REFRESH_READY",
            source_digests={"uk_trade_tariff": "abc"},
            production_payload=_sample_production_payload(),
        ),
        verification_gate_fn=lambda root, sqlite: VerificationGateResult(passed=True),
        repair_agent=GeminiHydrogenRepairAgent(cfg, model_runner=fail_if_agent_called),
        gcs_publisher=GcsSnapshotPublisher(cfg.gcs_snapshot_bucket, storage_client=fake_gcs),
        dead_letter_sender=lambda c, p: dead_letters.append(p),
    )

    assert resets == [tmp_path]
    assert outcome.exit_code == 0
    assert outcome.status == "SNAPSHOT_PUBLISHED"
    assert outcome.model_calls == 0
    assert outcome.tokens_used == 0
    assert outcome.snapshot_receipt is not None
    assert len(fake_gcs.uploads) == 3
    assert dead_letters == []


def test_runner_no_drift_exits_zero_with_zero_calls(tmp_path: Path) -> None:
    cfg = load_supervisor_config(_base_env())
    outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-nodrift-01",
        workspace_reset_fn=lambda p: None,
        upstream_collector=lambda: UpstreamDriftReport(status="NO_DRIFT", source_digests={"a": "1"}),
    )
    assert outcome.exit_code == 0
    assert outcome.status == "NO_DRIFT"
    assert outcome.model_calls == 0


def test_runner_drift_fixed_on_attempt_1_opens_github_pr(tmp_path: Path) -> None:
    cfg = load_supervisor_config(_base_env())
    pr_calls: list[dict[str, str]] = []

    class FakePrPublisher(GitHubPrPublisher):
        def open_drift_pr(self, *, branch: str, title: str, body: str, base: str = "main") -> PullRequestReceipt:
            pr_calls.append({"branch": branch, "title": title, "body": body})
            return PullRequestReceipt(number=101, html_url="https://github.com/paidmcp/paidmcp/pull/101", branch=branch)

    agent = GeminiHydrogenRepairAgent(
        cfg,
        model_runner=lambda req: RepairTurnResult(summary="Patched UK parser", tokens_used=3200),
    )

    outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-a1",
        workspace_reset_fn=lambda p: None,
        upstream_collector=lambda: _sample_drift_report("tariff"),
        verification_gate_fn=lambda root, sqlite: VerificationGateResult(passed=True),
        repair_agent=agent,
        github_publisher=FakePrPublisher(cfg.github_repo, cfg.github_token),
    )

    assert outcome.exit_code == 0
    assert outcome.status == "PR_OPENED"
    assert outcome.attempts_used == 1
    assert outcome.model_calls == 1
    assert outcome.tokens_used == 3200
    assert outcome.pr_receipt is not None and outcome.pr_receipt.number == 101
    assert len(pr_calls) == 1


def test_runner_drift_fixed_on_targeted_retry_attempt_2(tmp_path: Path) -> None:
    cfg = load_supervisor_config(_base_env())
    observed_requests: list[RepairAttemptRequest] = []
    gate_results = iter(
        [
            VerificationGateResult(passed=False, failed_command="npm test", stderr_excerpt="TS error on line 42"),
            VerificationGateResult(passed=True),
        ]
    )

    class FakePrPublisher(GitHubPrPublisher):
        def open_drift_pr(self, *, branch: str, title: str, body: str, base: str = "main") -> PullRequestReceipt:
            return PullRequestReceipt(number=102, html_url="https://github.com/paidmcp/paidmcp/pull/102", branch=branch)

    def runner(req: RepairAttemptRequest) -> RepairTurnResult:
        observed_requests.append(req)
        return RepairTurnResult(summary=f"attempt {req.attempt_number}", tokens_used=2500)

    outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-a2",
        workspace_reset_fn=lambda p: None,
        upstream_collector=lambda: _sample_drift_report("sanctions"),
        verification_gate_fn=lambda root, sqlite: next(gate_results),
        repair_agent=GeminiHydrogenRepairAgent(cfg, model_runner=runner),
        github_publisher=FakePrPublisher(cfg.github_repo, cfg.github_token),
    )

    assert outcome.exit_code == 0
    assert outcome.status == "PR_OPENED"
    assert outcome.attempts_used == 2
    assert outcome.model_calls == 2
    assert outcome.tokens_used == 5000
    assert observed_requests[0].attempt_number == 1
    assert observed_requests[0].previous_gate_stderr == ""
    assert observed_requests[1].attempt_number == 2
    assert observed_requests[1].previous_gate_stderr == "TS error on line 42"


def test_runner_drift_failing_attempt_2_emits_dead_letter_and_never_attempts_3(tmp_path: Path) -> None:
    cfg = load_supervisor_config(_base_env())
    attempt_numbers: list[int] = []
    dead_letters: list[DeadLetterPayload] = []

    def runner(req: RepairAttemptRequest) -> RepairTurnResult:
        attempt_numbers.append(req.attempt_number)
        return RepairTurnResult(summary=f"attempt {req.attempt_number}", tokens_used=3000)

    outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-fail2",
        workspace_reset_fn=lambda p: None,
        upstream_collector=lambda: _sample_drift_report("tariff"),
        verification_gate_fn=lambda root, sqlite: VerificationGateResult(
            passed=False,
            failed_command="pytest supervisor/tests",
            stderr_excerpt="AssertionError: duty mismatch",
        ),
        repair_agent=GeminiHydrogenRepairAgent(cfg, model_runner=runner),
        dead_letter_sender=lambda c, p: dead_letters.append(p),
    )

    assert attempt_numbers == [1, 2]
    assert outcome.exit_code == 1
    assert outcome.status == "DEAD_LETTER_SENT"
    assert outcome.attempts_used == 2
    assert outcome.model_calls == 2
    assert outcome.tokens_used == 6000
    assert len(dead_letters) == 1
    assert "Attempt 2" in dead_letters[0].reason
    assert dead_letters[0].last_gate_stderr == "AssertionError: duty mismatch"


def test_runner_doom_loop_and_test_immutability_and_fatal_http_halt_immediately(
    tmp_path: Path,
) -> None:
    cfg = load_supervisor_config(_base_env())

    # 1. DoomLoopDetectedError halts immediately on Attempt 1
    doom_letters: list[DeadLetterPayload] = []
    doom_attempts: list[int] = []

    def doom_runner(req: RepairAttemptRequest) -> RepairTurnResult:
        doom_attempts.append(req.attempt_number)
        return RepairTurnResult(
            summary="looping",
            tokens_used=1000,
            tool_calls=(
                ToolInvocation(tool_name="Read_File", args={"path": "a.py", "ts": 1}),
                ToolInvocation(tool_name="read_file", args={"path": "A.PY", "ts": 2}),
                ToolInvocation(tool_name=" READ_FILE ", args={"path": "a.py", "ts": 3}),
            ),
        )

    doom_outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-doom",
        workspace_reset_fn=lambda p: None,
        upstream_collector=lambda: _sample_drift_report("tariff"),
        repair_agent=GeminiHydrogenRepairAgent(cfg, model_runner=doom_runner),
        dead_letter_sender=lambda c, p: doom_letters.append(p),
    )
    assert doom_attempts == [1]
    assert doom_outcome.exit_code == 1
    assert doom_letters[0].breaker_tripped == "DoomLoopDetectedError"

    # 2. TestImmutabilityViolationError halts immediately without Attempt 2
    imm_letters: list[DeadLetterPayload] = []
    imm_attempts: list[int] = []

    def imm_runner(req: RepairAttemptRequest) -> RepairTurnResult:
        imm_attempts.append(req.attempt_number)
        return RepairTurnResult(summary="edited tests", tokens_used=900)

    def raise_immutability(root: Path, sqlite: Path | None) -> VerificationGateResult:
        raise TestImmutabilityViolationError("tests/config.test.ts modified")

    imm_outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-imm",
        workspace_reset_fn=lambda p: None,
        upstream_collector=lambda: _sample_drift_report("tariff"),
        verification_gate_fn=raise_immutability,
        repair_agent=GeminiHydrogenRepairAgent(cfg, model_runner=imm_runner),
        dead_letter_sender=lambda c, p: imm_letters.append(p),
    )
    assert imm_attempts == [1]
    assert imm_outcome.exit_code == 1
    assert imm_letters[0].breaker_tripped == "TestImmutabilityViolationError"

    # 3. BudgetExceededError halts immediately
    budget_letters: list[DeadLetterPayload] = []
    budget_outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-budget",
        workspace_reset_fn=lambda p: None,
        upstream_collector=lambda: _sample_drift_report("tariff"),
        repair_agent=GeminiHydrogenRepairAgent(
            cfg,
            model_runner=lambda req: RepairTurnResult(summary="huge", tokens_used=250_000),
        ),
        dead_letter_sender=lambda c, p: budget_letters.append(p),
    )
    assert budget_outcome.exit_code == 1
    assert budget_letters[0].breaker_tripped == "BudgetExceededError"

    # 4. FatalHttpStatusError during upstream probe halts immediately
    http_letters: list[DeadLetterPayload] = []

    def fatal_probe() -> UpstreamDriftReport:
        raise FatalHttpStatusError("Halting immediately on non-retriable HTTP status 403.")

    http_outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-403",
        workspace_reset_fn=lambda p: None,
        upstream_collector=fatal_probe,
        dead_letter_sender=lambda c, p: http_letters.append(p),
    )
    assert http_outcome.exit_code == 1
    assert http_letters[0].breaker_tripped == "FatalHttpStatusError"

    # 5. Fast-path verification gate failure sends dead letter
    fp_letters: list[DeadLetterPayload] = []
    fp_outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-fp-fail",
        workspace_reset_fn=lambda p: None,
        upstream_collector=lambda: UpstreamDriftReport(
            status="DATA_REFRESH_READY",
            source_digests={"uk_trade_tariff": "abc"},
            production_payload=_sample_production_payload(),
        ),
        verification_gate_fn=lambda root, sqlite: VerificationGateResult(
            passed=False, failed_command="npm test", stderr_excerpt="snapshot rejected"
        ),
        dead_letter_sender=lambda c, p: fp_letters.append(p),
    )
    assert fp_outcome.exit_code == 1
    assert fp_letters[0].last_gate_stderr == "snapshot rejected"


def test_runner_cli_main_entrypoint(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    for key, val in _base_env().items():
        monkeypatch.setenv(key, val)
    monkeypatch.setattr("supervisor.runner.reset_workspace_clean", lambda repo: None)
    monkeypatch.setattr(
        "supervisor.runner.collect_upstream_snapshot_data",
        lambda: UpstreamDriftReport(status="NO_DRIFT", source_digests={"a": "1"}),
    )

    exit_code = runner_main([])
    assert exit_code == 0
    parsed = json.loads(capsys.readouterr().out)
    assert parsed["status"] == "NO_DRIFT"
    assert parsed["exit_code"] == 0
