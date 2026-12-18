from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

from pydantic import BaseModel

CommandRunner = Callable[
    [Sequence[str], Path, Mapping[str, str] | None],
    subprocess.CompletedProcess[str],
]

DEFAULT_SUBPROCESS_TIMEOUT_SECONDS = 180.0
MAX_SUBPROCESS_OUTPUT_BYTES = 64 * 1024
MAX_GATE_EXCERPT_CHARS = 4000
_TRUNCATION_SUFFIX = "\n...[output truncated]"
_TAIL_OMITTED_PREFIX = "...[earlier output omitted]\n"
_NODE_EXPERIMENTAL_WARNING_RE = re.compile(r"^\(node:\d+\) ExperimentalWarning: .+$")
_NODE_TRACE_WARNINGS_HINT = "(Use `node --trace-warnings ...` to show where the warning was created)"

_SAFE_GATE_ENV_KEYS: frozenset[str] = frozenset(
    {
        "PATH",
        "HOME",
        "USERPROFILE",
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
        "WINDIR",
        "TMP",
        "TEMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "NODE_ENV",
        "PYTHONUTF8",
        "VIRTUAL_ENV",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
    }
)

_PROTECTED_EXACT_PATHS: frozenset[str] = frozenset(
    {
        "package.json",
        "package-lock.json",
        "vitest.config.ts",
        "tsconfig.json",
        "supervisor/pyproject.toml",
        "pytest.ini",
        "dockerfile",
        "supervisor/dockerfile",
        "supervisor/verification_gate.py",
    }
)

_PROTECTED_FILENAMES: frozenset[str] = frozenset(
    {
        "conftest.py",
        "pytest.ini",
    }
)


class TestImmutabilityViolationError(RuntimeError):
    """Raised when an autonomous agent adds, modifies, renames, or deletes any test file."""

    __test__ = False


class VerificationGateResult(BaseModel, frozen=True):
    passed: bool
    failed_command: str | None = None
    stderr_excerpt: str = ""
    commands_executed: tuple[str, ...] = ()


def _drain_stream(
    stream: Any,
    chunks: list[bytes],
    max_bytes: int,
    truncated_flag: list[bool],
) -> None:
    captured = 0
    while True:
        data = stream.read(4096)
        if not data:
            break
        remaining = max_bytes - captured
        if remaining > 0:
            if len(data) <= remaining:
                chunks.append(data)
                captured += len(data)
            else:
                chunks.append(data[:remaining])
                captured += remaining
                truncated_flag[0] = True
        else:
            truncated_flag[0] = True


def _decode_bounded(chunks: list[bytes], truncated: bool) -> str:
    text = b"".join(chunks).decode("utf-8", errors="replace")
    return f"{text}{_TRUNCATION_SUFFIX}" if truncated else text


def _default_command_runner(
    cmd: Sequence[str],
    cwd: Path,
    env: Mapping[str, str] | None,
    *,
    timeout_seconds: float = DEFAULT_SUBPROCESS_TIMEOUT_SECONDS,
    max_output_bytes: int = MAX_SUBPROCESS_OUTPUT_BYTES,
) -> subprocess.CompletedProcess[str]:
    resolved_cmd = list(cmd)
    if resolved_cmd:
        search_path = env.get("PATH") if env is not None else os.environ.get("PATH")
        executable = shutil.which(resolved_cmd[0], path=search_path)
        if executable:
            resolved_cmd[0] = executable

    proc = subprocess.Popen(
        resolved_cmd,
        cwd=cwd,
        env=dict(env) if env is not None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    stdout_chunks: list[bytes] = []
    stderr_chunks: list[bytes] = []
    stdout_truncated = [False]
    stderr_truncated = [False]

    stdout_thread = threading.Thread(
        target=_drain_stream,
        args=(proc.stdout, stdout_chunks, max_output_bytes, stdout_truncated),
        daemon=True,
    )
    stderr_thread = threading.Thread(
        target=_drain_stream,
        args=(proc.stderr, stderr_chunks, max_output_bytes, stderr_truncated),
        daemon=True,
    )
    stdout_thread.start()
    stderr_thread.start()

    try:
        try:
            returncode = proc.wait(timeout=timeout_seconds)
        except subprocess.TimeoutExpired as exc:
            proc.kill()
            proc.wait()
            stdout_thread.join(timeout=2.0)
            stderr_thread.join(timeout=2.0)
            raise subprocess.TimeoutExpired(
                cmd=list(cmd),
                timeout=timeout_seconds,
                output=_decode_bounded(stdout_chunks, stdout_truncated[0]),
                stderr=_decode_bounded(stderr_chunks, stderr_truncated[0]),
            ) from exc
        stdout_thread.join(timeout=5.0)
        stderr_thread.join(timeout=5.0)
    finally:
        if proc.stdout is not None and not stdout_thread.is_alive():
            proc.stdout.close()
        if proc.stderr is not None and not stderr_thread.is_alive():
            proc.stderr.close()

    return subprocess.CompletedProcess(
        args=list(cmd),
        returncode=returncode,
        stdout=_decode_bounded(stdout_chunks, stdout_truncated[0]),
        stderr=_decode_bounded(stderr_chunks, stderr_truncated[0]),
    )


def _build_sanitized_gate_env(candidate_sqlite: Path | None) -> dict[str, str]:
    env: dict[str, str] = {}
    for key, value in os.environ.items():
        if key.upper() in _SAFE_GATE_ENV_KEYS:
            env[key] = value
    env["NODE_NO_WARNINGS"] = "1"
    if candidate_sqlite is not None:
        env["SNAPSHOT_SQLITE_PATH"] = str(candidate_sqlite)
        manifest_candidate = candidate_sqlite.with_suffix(".manifest.json")
        if manifest_candidate.exists():
            env["SNAPSHOT_MANIFEST_PATH"] = str(manifest_candidate)
    return env


def _strip_node_warning_noise(text: str) -> str:
    kept_lines = [
        line
        for line in text.splitlines()
        if not _NODE_EXPERIMENTAL_WARNING_RE.match(line.strip())
        and line.strip() != _NODE_TRACE_WARNINGS_HINT
    ]
    return "\n".join(kept_lines).strip()


def _tail_excerpt(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    if limit <= len(_TAIL_OMITTED_PREFIX):
        return text[-limit:]
    return f"{_TAIL_OMITTED_PREFIX}{text[-(limit - len(_TAIL_OMITTED_PREFIX)):]}"


def _format_gate_failure_excerpt(
    stdout: str,
    stderr: str,
    *,
    max_chars: int = MAX_GATE_EXCERPT_CHARS,
) -> str:
    raw_stdout = stdout.strip()
    raw_stderr = stderr.strip()
    clean_stderr = _strip_node_warning_noise(raw_stderr)

    if clean_stderr and raw_stdout:
        prefix_stderr = "[stderr]\n"
        sep_stdout = "\n\n[stdout]\n"
        available = max_chars - len(prefix_stderr) - len(sep_stdout)
        if len(clean_stderr) + len(raw_stdout) <= available:
            return f"{prefix_stderr}{clean_stderr}{sep_stdout}{raw_stdout}"
        half = available // 2
        if len(clean_stderr) <= half:
            stderr_part = clean_stderr
            stdout_part = _tail_excerpt(raw_stdout, available - len(stderr_part))
        elif len(raw_stdout) <= half:
            stdout_part = raw_stdout
            stderr_part = _tail_excerpt(clean_stderr, available - len(stdout_part))
        else:
            stderr_part = _tail_excerpt(clean_stderr, half)
            stdout_part = _tail_excerpt(raw_stdout, available - half)
        return f"{prefix_stderr}{stderr_part}{sep_stdout}{stdout_part}"

    if clean_stderr:
        return _tail_excerpt(clean_stderr, max_chars)
    if raw_stdout:
        return _tail_excerpt(raw_stdout, max_chars)
    if raw_stderr:
        return _tail_excerpt(raw_stderr, max_chars)
    return ""


def _validate_git_ref(ref: str) -> str:
    cleaned = ref.strip()
    if not cleaned or cleaned.startswith("-") or any(ch.isspace() for ch in cleaned):
        raise ValueError(f"Invalid git baseline reference: {ref!r}")
    return cleaned


def get_git_head_sha(
    repo_root: Path,
    *,
    command_runner: CommandRunner = _default_command_runner,
) -> str:
    proc = command_runner(["git", "rev-parse", "HEAD"], repo_root, None)
    if proc.returncode != 0:
        raise RuntimeError(
            f"git rev-parse HEAD failed ({proc.returncode}): {proc.stderr.strip()}"
        )
    sha = proc.stdout.strip()
    if not sha or any(ch.isspace() for ch in sha):
        raise RuntimeError(f"git rev-parse HEAD returned invalid SHA: {sha!r}")
    return sha


def _is_protected_test_path(raw_path: str) -> bool:
    normalized = raw_path.strip().strip('"').replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    if not normalized:
        return False
    lowered = normalized.lower()
    if (
        lowered in _PROTECTED_EXACT_PATHS
        or lowered.startswith(".github/")
        or lowered.startswith("tests/")
        or lowered.startswith("supervisor/tests/")
        or "/tests/" in lowered
    ):
        return True
    filename = lowered.rsplit("/", 1)[-1]
    if filename in _PROTECTED_FILENAMES:
        return True
    return (
        filename.endswith(".test.ts")
        or filename.endswith(".test.tsx")
        or filename.endswith(".spec.ts")
        or filename.endswith(".spec.tsx")
        or (filename.startswith("test_") and filename.endswith(".py"))
        or filename.endswith("_test.py")
    )


def _extract_porcelain_paths(porcelain_output: str) -> list[str]:
    if "\x00" in porcelain_output:
        paths: list[str] = []
        tokens = porcelain_output.split("\x00")
        idx = 0
        while idx < len(tokens):
            entry = tokens[idx]
            idx += 1
            if len(entry) < 4:
                continue
            status = entry[:2]
            path_part = entry[3:]
            if path_part:
                paths.append(path_part)
            if ("R" in status or "C" in status) and idx < len(tokens):
                orig_path = tokens[idx]
                idx += 1
                if orig_path:
                    paths.append(orig_path)
        return paths

    paths = []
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
    baseline_sha: str | None = None,
    command_runner: CommandRunner = _default_command_runner,
) -> None:
    use_hardened_git = baseline_sha is not None or command_runner is _default_command_runner
    status_cmd = (
        ["git", "status", "--porcelain", "--untracked-files=all", "-z"]
        if use_hardened_git
        else ["git", "status", "--porcelain"]
    )
    status_proc = command_runner(status_cmd, repo_root, None)
    if status_proc.returncode != 0:
        raise RuntimeError(
            f"git status --porcelain failed ({status_proc.returncode}): {status_proc.stderr.strip()}"
        )

    candidate_paths: set[str] = set(_extract_porcelain_paths(status_proc.stdout))

    diff_cmds: list[list[str]] = []
    if baseline_sha is not None:
        ref = _validate_git_ref(baseline_sha)
        diff_cmds.append(["git", "diff", "--name-only", ref])
        diff_cmds.append(["git", "diff", "--name-only", f"{ref}..HEAD"])
    else:
        diff_cmds.append(["git", "diff", "--name-only"])
        if command_runner is _default_command_runner:
            diff_cmds.append(["git", "diff", "--name-only", "--cached"])

    for diff_cmd in diff_cmds:
        diff_proc = command_runner(diff_cmd, repo_root, None)
        if diff_proc.returncode != 0:
            raise RuntimeError(
                f"{' '.join(diff_cmd)} failed ({diff_proc.returncode}): {diff_proc.stderr.strip()}"
            )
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
    baseline_sha: str | None = None,
    timeout_seconds: float = DEFAULT_SUBPROCESS_TIMEOUT_SECONDS,
    command_runner: CommandRunner = _default_command_runner,
) -> VerificationGateResult:
    assert_tests_immutable(
        repo_root,
        baseline_sha=baseline_sha,
        command_runner=command_runner,
    )

    env = _build_sanitized_gate_env(candidate_sqlite)

    gate_commands: tuple[tuple[str, ...], ...] = (
        ("npm", "run", "typecheck"),
        ("npm", "test"),
        ("pytest", "supervisor/tests"),
    )
    executed: list[str] = []

    for cmd in gate_commands:
        cmd_label = " ".join(cmd)
        executed.append(cmd_label)
        if command_runner is _default_command_runner:
            proc = _default_command_runner(
                cmd, repo_root, env, timeout_seconds=timeout_seconds
            )
        else:
            proc = command_runner(cmd, repo_root, env)
        if proc.returncode != 0:
            return VerificationGateResult(
                passed=False,
                failed_command=cmd_label,
                stderr_excerpt=_format_gate_failure_excerpt(proc.stdout, proc.stderr),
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
    baseline_sha: str | None = None,
    clean_untracked: bool | None = None,
    command_runner: CommandRunner = _default_command_runner,
) -> None:
    if baseline_sha is not None:
        ref = _validate_git_ref(baseline_sha)
        reset_proc = command_runner(["git", "reset", "--hard", ref], repo_root, None)
        if reset_proc.returncode != 0:
            raise RuntimeError(
                f"git reset --hard {ref} failed ({reset_proc.returncode}): {reset_proc.stderr.strip()}"
            )
        should_clean = True if clean_untracked is None else clean_untracked
        if should_clean:
            clean_proc = command_runner(["git", "clean", "-fd"], repo_root, None)
            if clean_proc.returncode != 0:
                raise RuntimeError(
                    f"git clean -fd failed ({clean_proc.returncode}): {clean_proc.stderr.strip()}"
                )
        return

    proc = command_runner(["git", "checkout", "--", "."], repo_root, None)
    if proc.returncode != 0:
        raise RuntimeError(
            f"git checkout -- . failed ({proc.returncode}): {proc.stderr.strip()}"
        )
    should_clean = (
        command_runner is _default_command_runner
        if clean_untracked is None
        else clean_untracked
    )
    if should_clean:
        reset_proc = command_runner(["git", "reset", "--hard", "HEAD"], repo_root, None)
        if reset_proc.returncode != 0:
            raise RuntimeError(
                f"git reset --hard HEAD failed ({reset_proc.returncode}): {reset_proc.stderr.strip()}"
            )
        clean_proc = command_runner(["git", "clean", "-fd"], repo_root, None)
        if clean_proc.returncode != 0:
            raise RuntimeError(
                f"git clean -fd failed ({clean_proc.returncode}): {clean_proc.stderr.strip()}"
            )
