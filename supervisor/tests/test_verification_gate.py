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
