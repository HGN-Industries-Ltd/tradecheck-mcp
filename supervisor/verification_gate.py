from __future__ import annotations

import os
import subprocess
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

from pydantic import BaseModel

CommandRunner = Callable[
    [Sequence[str], Path, Mapping[str, str] | None],
    subprocess.CompletedProcess[str],
]


class TestImmutabilityViolationError(RuntimeError):
    """Raised when an autonomous agent adds, modifies, renames, or deletes any test file."""

    __test__ = False


class VerificationGateResult(BaseModel, frozen=True):
    passed: bool
    failed_command: str | None = None
    stderr_excerpt: str = ""
    commands_executed: tuple[str, ...] = ()


def _default_command_runner(
    cmd: Sequence[str],
    cwd: Path,
    env: Mapping[str, str] | None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        list(cmd),
        cwd=cwd,
        env=dict(env) if env is not None else None,
        capture_output=True,
        text=True,
        check=False,
    )


def _is_protected_test_path(raw_path: str) -> bool:
    normalized = raw_path.strip().strip('"').replace("\\", "/")
    if normalized.startswith("./"):
        normalized = normalized[2:]
    if not normalized:
        return False
    if (
        normalized.startswith("tests/")
        or normalized.startswith("supervisor/tests/")
        or "/tests/" in normalized
    ):
        return True
    filename = normalized.rsplit("/", 1)[-1]
    return (
        filename.endswith(".test.ts")
        or filename.endswith(".test.tsx")
        or (filename.startswith("test_") and filename.endswith(".py"))
    )


def _extract_porcelain_paths(porcelain_output: str) -> list[str]:
    paths: list[str] = []
    for line in porcelain_output.splitlines():
        if len(line) < 4:
            continue
        path_part = line[3:].strip()
        if " -> " in path_part:
            old_path, new_path = path_part.split(" -> ", 1)
            paths.append(old_path.strip())
            paths.append(new_path.strip())
        else:
            paths.append(path_part)
    return paths


def assert_tests_immutable(
    repo_root: Path,
    *,
    command_runner: CommandRunner = _default_command_runner,
) -> None:
    status_proc = command_runner(["git", "status", "--porcelain"], repo_root, None)
    if status_proc.returncode != 0:
        raise RuntimeError(
            f"git status --porcelain failed ({status_proc.returncode}): {status_proc.stderr.strip()}"
        )

    diff_proc = command_runner(["git", "diff", "--name-only"], repo_root, None)
    if diff_proc.returncode != 0:
        raise RuntimeError(
            f"git diff --name-only failed ({diff_proc.returncode}): {diff_proc.stderr.strip()}"
        )

    candidate_paths: set[str] = set(_extract_porcelain_paths(status_proc.stdout))
    for line in diff_proc.stdout.splitlines():
        cleaned = line.strip()
        if cleaned:
            candidate_paths.add(cleaned)

    violations = sorted(path for path in candidate_paths if _is_protected_test_path(path))
    if violations:
        raise TestImmutabilityViolationError(
            f"Test immutability violated; protected test files modified: {', '.join(violations)}"
        )


def run_verification_gate(
    repo_root: Path,
    candidate_sqlite: Path | None = None,
    *,
    command_runner: CommandRunner = _default_command_runner,
) -> VerificationGateResult:
    assert_tests_immutable(repo_root, command_runner=command_runner)

    env = os.environ.copy()
    if candidate_sqlite is not None:
        env["SNAPSHOT_SQLITE_PATH"] = str(candidate_sqlite)
        manifest_candidate = candidate_sqlite.with_suffix(".manifest.json")
        if manifest_candidate.exists():
            env["SNAPSHOT_MANIFEST_PATH"] = str(manifest_candidate)

    gate_commands: tuple[tuple[str, ...], ...] = (
        ("npm", "run", "typecheck"),
        ("npm", "test"),
        ("pytest", "supervisor/tests"),
    )
    executed: list[str] = []

    for cmd in gate_commands:
        cmd_label = " ".join(cmd)
        executed.append(cmd_label)
        proc = command_runner(cmd, repo_root, env)
        if proc.returncode != 0:
            raw_err = proc.stderr.strip() or proc.stdout.strip()
            return VerificationGateResult(
                passed=False,
                failed_command=cmd_label,
                stderr_excerpt=raw_err[:4000],
                commands_executed=tuple(executed),
            )

    return VerificationGateResult(
        passed=True,
        failed_command=None,
        stderr_excerpt="",
        commands_executed=tuple(executed),
    )


def reset_workspace_clean(
    repo_root: Path,
    *,
    command_runner: CommandRunner = _default_command_runner,
) -> None:
    proc = command_runner(["git", "checkout", "--", "."], repo_root, None)
    if proc.returncode != 0:
        raise RuntimeError(
            f"git checkout -- . failed ({proc.returncode}): {proc.stderr.strip()}"
        )
