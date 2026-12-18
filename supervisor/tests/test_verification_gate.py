from __future__ import annotations

import subprocess
from collections.abc import Mapping, Sequence
from pathlib import Path

import pytest

from supervisor.verification_gate import (
    TestImmutabilityViolationError,
    assert_tests_immutable,
    reset_workspace_clean,
    run_verification_gate,
)


def _completed(cmd: Sequence[str], returncode: int = 0, stdout: str = "", stderr: str = "") -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess(
        args=list(cmd),
        returncode=returncode,
        stdout=stdout,
        stderr=stderr,
    )


def test_assert_tests_immutable_allows_non_test_source_changes(tmp_path: Path) -> None:
    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        if cmd[:2] == ["git", "status"]:
            return _completed(cmd, stdout=" M supervisor/upstream_sources.py\n M src/packs/tariff/engine.ts\n")
        return _completed(cmd, stdout="supervisor/upstream_sources.py\nsrc/packs/tariff/engine.ts\n")

    assert_tests_immutable(tmp_path, command_runner=runner)


@pytest.mark.parametrize(
    "porcelain_line,diff_line",
    [
        (" M tests/config.test.ts\n", "tests/config.test.ts\n"),
        (" M supervisor/tests/test_circuit_breakers.py\n", ""),
        ("?? tests/new_bypass.test.ts\n", ""),
        ("R  tests/old.test.ts -> tests/moved.test.ts\n", ""),
        ("", "src/packs/tariff/custom.test.ts\n"),
        (" M supervisor/test_injected.py\n", ""),
        (" M .github/workflows/ci.yml\n", ""),
    ],
)
def test_assert_tests_immutable_catches_any_test_file_modification(
    tmp_path: Path,
    porcelain_line: str,
    diff_line: str,
) -> None:
    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        if cmd[:2] == ["git", "status"]:
            return _completed(cmd, stdout=porcelain_line)
        return _completed(cmd, stdout=diff_line)

    with pytest.raises(TestImmutabilityViolationError, match="Test immutability violated"):
        assert_tests_immutable(tmp_path, command_runner=runner)


def test_assert_tests_immutable_fails_fast_on_git_error(tmp_path: Path) -> None:
    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        return _completed(cmd, returncode=128, stderr="not a git repository")

    with pytest.raises(RuntimeError, match="git status --porcelain failed"):
        assert_tests_immutable(tmp_path, command_runner=runner)


def test_run_verification_gate_passes_and_injects_candidate_sqlite_env(tmp_path: Path) -> None:
    candidate_sqlite = tmp_path / "candidate.sqlite"
    candidate_manifest = tmp_path / "candidate.manifest.json"
    candidate_sqlite.write_bytes(b"sqlite")
    candidate_manifest.write_text("{}", encoding="utf-8")

    observed_cmds: list[list[str]] = []
    observed_envs: list[Mapping[str, str] | None] = []

    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        observed_cmds.append(list(cmd))
        observed_envs.append(env)
        return _completed(cmd, returncode=0, stdout="")

    result = run_verification_gate(tmp_path, candidate_sqlite, command_runner=runner)
    assert result.passed is True
    assert result.failed_command is None
    assert result.commands_executed == (
        "npm run typecheck",
        "npm test",
        "pytest supervisor/tests",
    )
    assert observed_cmds[0] == ["git", "status", "--porcelain"]
    assert observed_cmds[1] == ["git", "diff", "--name-only"]
    assert observed_envs[2] is not None
    assert observed_envs[2]["SNAPSHOT_SQLITE_PATH"] == str(candidate_sqlite)
    assert observed_envs[2]["SNAPSHOT_MANIFEST_PATH"] == str(candidate_manifest)


def test_run_verification_gate_stops_on_first_failure_and_captures_stderr(tmp_path: Path) -> None:
    executed: list[list[str]] = []

    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        executed.append(list(cmd))
        if list(cmd) == ["npm", "test"]:
            return _completed(cmd, returncode=1, stderr="AssertionError: expected 6.0 got 0.0")
        return _completed(cmd, returncode=0, stdout="")

    result = run_verification_gate(tmp_path, None, command_runner=runner)
    assert result.passed is False
    assert result.failed_command == "npm test"
    assert "AssertionError: expected 6.0 got 0.0" in result.stderr_excerpt
    assert ["pytest", "supervisor/tests"] not in executed


def test_run_verification_gate_blocks_execution_if_tests_were_edited(tmp_path: Path) -> None:
    executed: list[list[str]] = []

    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        executed.append(list(cmd))
        if cmd[:2] == ["git", "status"]:
            return _completed(cmd, stdout=" M tests/config.test.ts\n")
        return _completed(cmd, stdout="")

    with pytest.raises(TestImmutabilityViolationError):
        run_verification_gate(tmp_path, None, command_runner=runner)
    assert ["npm", "run", "typecheck"] not in executed


def test_reset_workspace_clean_runs_git_checkout_and_fails_loudly(tmp_path: Path) -> None:
    calls: list[list[str]] = []

    def ok_runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        calls.append(list(cmd))
        return _completed(cmd, returncode=0)

    reset_workspace_clean(tmp_path, command_runner=ok_runner)
    assert calls == [["git", "checkout", "--", "."]]

    def fail_runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        return _completed(cmd, returncode=1, stderr="checkout error")

    with pytest.raises(RuntimeError, match="git checkout -- . failed"):
        reset_workspace_clean(tmp_path, command_runner=fail_runner)


def test_run_verification_gate_strips_secrets_and_keeps_safe_env_allowlist(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_vars = {
        "GITHUB_TOKEN": "ghp_secret_123",
        "GEMINI_API_KEY": "gemini_secret_456",
        "RESEND_API_KEY": "re_secret_789",
        "SMTP_PASSWORD": "smtp_secret_password",
        "SMTP_USERNAME": "smtp_secret_user",
        "GOOGLE_APPLICATION_CREDENTIALS": "/var/secrets/gcp.json",
        "STRIPE_SECRET_KEY": "sk_live_secret",
    }
    for key, val in secret_vars.items():
        monkeypatch.setenv(key, val)
    monkeypatch.setenv("NODE_ENV", "test")

    candidate_sqlite = tmp_path / "candidate.sqlite"
    candidate_sqlite.write_bytes(b"sqlite")

    observed_envs: list[Mapping[str, str] | None] = []

    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        observed_envs.append(env)
        return _completed(cmd, returncode=0, stdout="")

    result = run_verification_gate(tmp_path, candidate_sqlite, command_runner=runner)
    assert result.passed is True
    gate_env = observed_envs[2]
    assert gate_env is not None
    for secret_key in secret_vars:
        assert secret_key not in gate_env
    assert gate_env.get("NODE_ENV") == "test"
    assert gate_env["SNAPSHOT_SQLITE_PATH"] == str(candidate_sqlite)


def test_default_command_runner_enforces_timeout_and_bounds_output(tmp_path: Path) -> None:
    import sys

    from supervisor.verification_gate import _default_command_runner

    with pytest.raises(subprocess.TimeoutExpired):
        _default_command_runner(
            [sys.executable, "-c", "import time; time.sleep(10)"],
            tmp_path,
            None,
            timeout_seconds=0.3,
        )

    noisy = _default_command_runner(
        [
            sys.executable,
            "-c",
            "import sys; sys.stdout.write('A' * 120000); sys.stderr.write('B' * 120000)",
        ],
        tmp_path,
        None,
        timeout_seconds=10.0,
        max_output_bytes=4096,
    )
    assert noisy.returncode == 0
    assert len(noisy.stdout.encode("utf-8")) <= 4300
    assert len(noisy.stderr.encode("utf-8")) <= 4300
    assert "truncated" in noisy.stdout.lower()
    assert "truncated" in noisy.stderr.lower()


@pytest.mark.parametrize(
    "protected_path",
    [
        "package.json",
        "package-lock.json",
        "vitest.config.ts",
        "tsconfig.json",
        "conftest.py",
        "supervisor/conftest.py",
        "supervisor/pyproject.toml",
        "pytest.ini",
        "src/packs/tariff/engine.spec.ts",
        "src/packs/tariff/engine.spec.tsx",
        "supervisor/custom_test.py",
        "Dockerfile",
        "supervisor/Dockerfile",
        "supervisor/verification_gate.py",
    ],
)
def test_assert_tests_immutable_protects_configs_specs_and_gate_code(
    tmp_path: Path,
    protected_path: str,
) -> None:
    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        if cmd[:2] == ["git", "status"]:
            return _completed(cmd, stdout=f" M {protected_path}\n")
        return _completed(cmd, stdout="")

    with pytest.raises(TestImmutabilityViolationError, match="Test immutability violated"):
        assert_tests_immutable(tmp_path, command_runner=runner)


def test_assert_tests_immutable_catches_committed_edits_and_nul_porcelain(tmp_path: Path) -> None:
    observed_cmds: list[list[str]] = []

    def mock_runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        observed_cmds.append(list(cmd))
        if cmd[:2] == ["git", "status"]:
            return _completed(cmd, stdout="")
        if "abcdef1" in cmd or "abcdef1..HEAD" in cmd:
            return _completed(cmd, stdout="tests/config.test.ts\n")
        return _completed(cmd, stdout="")

    with pytest.raises(TestImmutabilityViolationError, match="tests/config.test.ts"):
        assert_tests_immutable(tmp_path, baseline_sha="abcdef1", command_runner=mock_runner)
    assert observed_cmds[0] == ["git", "status", "--porcelain", "--untracked-files=all", "-z"]

    def rename_nul_runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        if cmd[:2] == ["git", "status"]:
            return _completed(cmd, stdout="R  src/moved.ts\x00tests/original.test.ts\x00")
        return _completed(cmd, stdout="")

    with pytest.raises(TestImmutabilityViolationError, match="tests/original.test.ts"):
        assert_tests_immutable(tmp_path, baseline_sha="abcdef1", command_runner=rename_nul_runner)


def test_real_git_repo_baseline_sha_immutability_and_reset_clean(tmp_path: Path) -> None:
    from supervisor.verification_gate import get_git_head_sha

    def git(*args: str) -> None:
        subprocess.run(["git", *args], cwd=tmp_path, check=True, capture_output=True, text=True)

    git("init")
    git("config", "user.email", "ci@paidmcp.dev")
    git("config", "user.name", "PaidMCP CI")
    (tmp_path / "tests").mkdir()
    test_file = tmp_path / "tests" / "sample.test.ts"
    test_file.write_text("expect(1).toBe(1);\n", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "baseline")

    baseline_sha = get_git_head_sha(tmp_path)
    assert len(baseline_sha) == 40

    # Agent edits a test file and commits it so working tree looks clean
    test_file.write_text("expect(1).toBe(2);\n", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "sneaky commit")
    untracked_file = tmp_path / "untracked_poison.txt"
    untracked_file.write_text("junk", encoding="utf-8")

    with pytest.raises(TestImmutabilityViolationError, match="tests/sample.test.ts"):
        assert_tests_immutable(tmp_path, baseline_sha=baseline_sha)

    reset_workspace_clean(tmp_path, baseline_sha=baseline_sha)
    assert get_git_head_sha(tmp_path) == baseline_sha
    assert not untracked_file.exists()
    assert test_file.read_text(encoding="utf-8") == "expect(1).toBe(1);\n"


def test_default_command_runner_resolves_npm_executable_cross_platform(tmp_path: Path) -> None:
    from supervisor.verification_gate import _default_command_runner

    result = _default_command_runner(["npm", "--version"], tmp_path, None)
    assert result.returncode == 0
    assert result.stdout.strip() != ""


def test_run_verification_gate_sets_node_no_warnings_in_sanitized_env(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_live_secret")
    observed_envs: list[Mapping[str, str] | None] = []

    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        observed_envs.append(env)
        return _completed(cmd, returncode=0, stdout="")

    result = run_verification_gate(tmp_path, None, command_runner=runner)
    assert result.passed is True
    gate_env = observed_envs[2]
    assert gate_env is not None
    assert gate_env.get("NODE_NO_WARNINGS") == "1"
    assert "STRIPE_SECRET_KEY" not in gate_env


def test_run_verification_gate_strips_node_experimental_warnings_and_preserves_stdout_failure_tail(
    tmp_path: Path,
) -> None:
    warning_block = (
        "(node:104) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n"
        "(Use `node --trace-warnings ...` to show where the warning was created)\n"
    )
    noisy_stderr = warning_block * 40
    assert len(noisy_stderr) > 5000

    failing_stdout = (
        "X" * 5000
        + "\nFAIL tests/compliance/sbom_gate.test.ts\n"
        + "Error: Cannot find module '../../scripts/check_sbom_and_licenses.mjs'\n"
    )

    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        if list(cmd) == ["npm", "test"]:
            return _completed(cmd, returncode=1, stdout=failing_stdout, stderr=noisy_stderr)
        return _completed(cmd, returncode=0, stdout="")

    result = run_verification_gate(tmp_path, None, command_runner=runner)
    assert result.passed is False
    assert result.failed_command == "npm test"
    assert len(result.stderr_excerpt) <= 4000
    assert "ExperimentalWarning" not in result.stderr_excerpt
    assert "FAIL tests/compliance/sbom_gate.test.ts" in result.stderr_excerpt
    assert "check_sbom_and_licenses.mjs" in result.stderr_excerpt


def test_run_verification_gate_combines_real_stderr_and_stdout_tails_within_limit(
    tmp_path: Path,
) -> None:
    long_stderr = "S" * 5000 + "\nSTDERR_ROOT_CAUSE_TAIL\n"
    long_stdout = "O" * 5000 + "\nSTDOUT_VITEST_SUMMARY_TAIL\n"

    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        if list(cmd) == ["npm", "test"]:
            return _completed(cmd, returncode=1, stdout=long_stdout, stderr=long_stderr)
        return _completed(cmd, returncode=0, stdout="")

    result = run_verification_gate(tmp_path, None, command_runner=runner)
    assert result.passed is False
    assert len(result.stderr_excerpt) <= 4000
    assert "STDERR_ROOT_CAUSE_TAIL" in result.stderr_excerpt
    assert "STDOUT_VITEST_SUMMARY_TAIL" in result.stderr_excerpt


def test_run_verification_gate_falls_back_to_raw_stderr_when_only_warnings_and_empty_stdout(
    tmp_path: Path,
) -> None:
    warning_only_stderr = (
        "(node:104) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n"
        "(Use `node --trace-warnings ...` to show where the warning was created)\n"
    )

    def runner(cmd: Sequence[str], cwd: Path, env: Mapping[str, str] | None) -> subprocess.CompletedProcess[str]:
        if list(cmd) == ["npm", "test"]:
            return _completed(cmd, returncode=1, stdout="", stderr=warning_only_stderr)
        return _completed(cmd, returncode=0, stdout="")

    result = run_verification_gate(tmp_path, None, command_runner=runner)
    assert result.passed is False
    assert result.stderr_excerpt != ""
    assert "ExperimentalWarning" in result.stderr_excerpt
    assert len(result.stderr_excerpt) <= 4000
