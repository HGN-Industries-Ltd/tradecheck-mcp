from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from collections.abc import Callable, Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

import httpx
from pydantic import BaseModel

from .circuit_breakers import (
    BudgetExceededError,
    DoomLoopDetectedError,
    FatalHttpStatusError,
    validate_http_client_policy,
)
from .config import SupervisorConfig, load_supervisor_config, scrub_secrets
from .dead_letter import DeadLetterPayload, send_dead_letter_alert
from .publishers import (
    GcsSnapshotPublisher,
    GitHubPrPublisher,
    PublishedSnapshotReceipt,
    PullRequestReceipt,
)
from .repair_agent import GeminiHydrogenRepairAgent
from .snapshot_builder import (
    REPO_ROOT,
    SnapshotRowDropError,
    build_snapshot,
    enforce_row_drop_guard,
)
from .social.drafter import draft_from_snapshot_diff, send_approval_digest_email
from .social.store import FirestoreSocialStore, SocialPostStore
from .upstream_sources import (
    UpstreamDriftReport,
    UpstreamFetchError,
    collect_upstream_snapshot_data,
)
from .verification_gate import (
    TestImmutabilityViolationError,
    VerificationGateResult,
    get_git_head_sha,
    reset_workspace_clean,
    run_verification_gate,
)

_DEFAULT_GET_GIT_HEAD_SHA = get_git_head_sha


def _has_git_dir(repo_root: Path) -> bool:
    resolved = repo_root.resolve()
    return any((parent / ".git").exists() for parent in (resolved, *resolved.parents))


def _capture_baseline_sha(repo_root: Path) -> str | None:
    if get_git_head_sha is _DEFAULT_GET_GIT_HEAD_SHA and not _has_git_dir(repo_root):
        return None
    return get_git_head_sha(repo_root)

_HALT_EXCEPTIONS = (
    BudgetExceededError,
    DoomLoopDetectedError,
    FatalHttpStatusError,
    TestImmutabilityViolationError,
    UpstreamFetchError,
    httpx.HTTPError,
    subprocess.TimeoutExpired,
)


class SupervisorRunOutcome(BaseModel, frozen=True):
    exit_code: Literal[0, 1]
    status: Literal["NO_DRIFT", "SNAPSHOT_PUBLISHED", "PR_OPENED", "DEAD_LETTER_SENT"]
    run_id: str
    attempts_used: int = 0
    model_calls: int = 0
    tokens_used: int = 0
    snapshot_receipt: PublishedSnapshotReceipt | None = None
    pr_receipt: PullRequestReceipt | None = None
    dead_letter: DeadLetterPayload | None = None


def _default_utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _summarize_drifts(report: UpstreamDriftReport) -> str:
    if not report.drifts:
        return ""
    return "\n".join(
        f"[{d.pack_id}/{d.source}] {d.error_signature}" for d in report.drifts
    )


def run_daily_cycle(
    config: SupervisorConfig,
    repo_root: Path = REPO_ROOT,
    *,
    work_dir: Path | None = None,
    run_id: str | None = None,
    utc_now_fn: Callable[[], str] | None = None,
    workspace_reset_fn: Callable[[Path], None] | None = None,
    upstream_collector: Callable[[], UpstreamDriftReport] | None = None,
    snapshot_builder_fn: Callable[..., dict[str, Any]] | None = None,
    verification_gate_fn: Callable[[Path, Path | None], VerificationGateResult] | None = None,
    repair_agent: GeminiHydrogenRepairAgent | None = None,
    gcs_publisher: GcsSnapshotPublisher | None = None,
    github_publisher: GitHubPrPublisher | None = None,
    dead_letter_sender: Callable[[SupervisorConfig, DeadLetterPayload], None] | None = None,
    social_store: SocialPostStore | None = None,
) -> SupervisorRunOutcome:
    validate_http_client_policy(config.http_max_retries)
    active_run_id = run_id or f"sup-{uuid.uuid4().hex[:12]}"
    owns_work_dir = work_dir is None
    active_work_dir = (
        Path(tempfile.mkdtemp(prefix="paidmcp_supervisor_"))
        if work_dir is None
        else work_dir
    )
    active_work_dir.mkdir(parents=True, exist_ok=True)
    active_utc_now = utc_now_fn or _default_utc_now
    active_reset = workspace_reset_fn or reset_workspace_clean
    active_collector = upstream_collector or collect_upstream_snapshot_data
    active_snapshot_builder = snapshot_builder_fn or build_snapshot
    active_dead_letter = dead_letter_sender or send_dead_letter_alert

    def _halt_with_dead_letter(
        *,
        reason: str,
        breaker_tripped: str | None,
        drift_summary: str,
        last_gate_stderr: str,
        attempts_used: int,
        model_calls: int,
        tokens_used: int,
    ) -> SupervisorRunOutcome:
        payload = DeadLetterPayload(
            run_id=active_run_id,
            utc_timestamp=active_utc_now(),
            reason=scrub_secrets(reason, config),
            breaker_tripped=breaker_tripped,
            drift_summary=scrub_secrets(drift_summary, config),
            last_gate_stderr=scrub_secrets(last_gate_stderr, config),
            tokens_used=tokens_used,
            model_calls=model_calls,
        )
        print(
            json.dumps({"event": "supervisor_halt", **payload.model_dump(mode="json")}),
            file=sys.stderr,
            flush=True,
        )
        active_dead_letter(config, payload)
        return SupervisorRunOutcome(
            exit_code=1,
            status="DEAD_LETTER_SENT",
            run_id=active_run_id,
            attempts_used=attempts_used,
            model_calls=model_calls,
            tokens_used=tokens_used,
            dead_letter=payload,
        )

    def _run_gate(candidate_sqlite: Path | None, baseline_sha: str | None) -> VerificationGateResult:
        if verification_gate_fn is not None:
            return verification_gate_fn(repo_root, candidate_sqlite)
        return run_verification_gate(
            repo_root,
            candidate_sqlite,
            baseline_sha=baseline_sha,
        )

    try:
        try:
            active_reset(repo_root)
        except AssertionError:
            raise
        except Exception as exc:
            return _halt_with_dead_letter(
                reason=str(exc),
                breaker_tripped=type(exc).__name__,
                drift_summary="Workspace reset failed.",
                last_gate_stderr="",
                attempts_used=0,
                model_calls=0,
                tokens_used=0,
            )

        try:
            report = active_collector()
        except AssertionError:
            raise
        except _HALT_EXCEPTIONS as exc:
            return _halt_with_dead_letter(
                reason=str(exc),
                breaker_tripped=type(exc).__name__,
                drift_summary="Upstream probe halted on fatal status/breaker.",
                last_gate_stderr="",
                attempts_used=0,
                model_calls=0,
                tokens_used=0,
            )
        except Exception as exc:
            return _halt_with_dead_letter(
                reason=str(exc),
                breaker_tripped=type(exc).__name__,
                drift_summary="Upstream probe failed with unexpected error.",
                last_gate_stderr="",
                attempts_used=0,
                model_calls=0,
                tokens_used=0,
            )

        if report.status == "NO_DRIFT":
            return SupervisorRunOutcome(
                exit_code=0,
                status="NO_DRIFT",
                run_id=active_run_id,
                attempts_used=0,
                model_calls=0,
                tokens_used=0,
            )

        if report.status == "DATA_REFRESH_READY":
            candidate_sqlite = active_work_dir / "paidmcp_candidate.sqlite"
            candidate_manifest = active_work_dir / "paidmcp_candidate.manifest.json"
            try:
                builder_kwargs: dict[str, Any] = {
                    "mode": "production",
                    "production_payload": report.production_payload,
                }
                if config.snapshot_signing_private_key_pem:
                    builder_kwargs["signing_private_key_pem"] = (
                        config.snapshot_signing_private_key_pem
                    )
                if config.snapshot_signing_key_id:
                    builder_kwargs["signing_key_id"] = config.snapshot_signing_key_id
                active_snapshot_builder(
                    candidate_sqlite,
                    candidate_manifest,
                    **builder_kwargs,
                )
            except AssertionError:
                raise
            except Exception as exc:
                return _halt_with_dead_letter(
                    reason=str(exc),
                    breaker_tripped=type(exc).__name__,
                    drift_summary="Candidate snapshot build failed.",
                    last_gate_stderr="",
                    attempts_used=0,
                    model_calls=0,
                    tokens_used=0,
                )

            try:
                baseline_sha = (
                    _capture_baseline_sha(repo_root) if verification_gate_fn is None else None
                )
                gate = _run_gate(candidate_sqlite, baseline_sha)
            except AssertionError:
                raise
            except Exception as exc:
                return _halt_with_dead_letter(
                    reason=str(exc),
                    breaker_tripped=type(exc).__name__,
                    drift_summary="Candidate snapshot verification halted.",
                    last_gate_stderr="",
                    attempts_used=0,
                    model_calls=0,
                    tokens_used=0,
                )
            if not gate.passed:
                return _halt_with_dead_letter(
                    reason=f"Candidate snapshot failed verification gate at '{gate.failed_command}'.",
                    breaker_tripped=None,
                    drift_summary="Clean upstream data refresh failed Plane 1/2 verification.",
                    last_gate_stderr=gate.stderr_excerpt,
                    attempts_used=0,
                    model_calls=0,
                    tokens_used=0,
                )

            try:
                publisher = gcs_publisher or GcsSnapshotPublisher(config.gcs_snapshot_bucket)
                previous_manifest: dict[str, Any] | None = None
                if hasattr(publisher, "read_active_manifest"):
                    previous_manifest = publisher.read_active_manifest()
                new_manifest = json.loads(candidate_manifest.read_text(encoding="utf-8"))
                prev_counts = (
                    previous_manifest.get("rowCounts")
                    if isinstance(previous_manifest, dict)
                    else None
                )
                new_counts = (
                    new_manifest.get("rowCounts") if isinstance(new_manifest, dict) else None
                )
                if isinstance(prev_counts, dict) and isinstance(new_counts, dict):
                    enforce_row_drop_guard(new_counts, prev_counts, max_drop_ratio=0.05)
                receipt = publisher.publish_snapshot(candidate_sqlite, candidate_manifest)
            except AssertionError:
                raise
            except Exception as exc:
                return _halt_with_dead_letter(
                    reason=str(exc),
                    breaker_tripped=type(exc).__name__,
                    drift_summary="Candidate snapshot publish failed.",
                    last_gate_stderr="",
                    attempts_used=0,
                    model_calls=0,
                    tokens_used=0,
                )

            if config.social_auto_draft_enabled or social_store is not None:
                try:
                    new_manifest = json.loads(candidate_manifest.read_text(encoding="utf-8"))
                    prev_counts = (
                        previous_manifest.get("rowCounts")
                        if isinstance(previous_manifest, dict)
                        else None
                    )
                    active_social_store = social_store or (
                        FirestoreSocialStore(project_id=config.google_cloud_project)
                        if config.google_cloud_project
                        else None
                    )
                    if active_social_store is not None and isinstance(prev_counts, dict):
                        created_drafts = draft_from_snapshot_diff(
                            previous_row_counts=prev_counts,
                            new_manifest=new_manifest,
                            store=active_social_store,
                            now_utc=active_utc_now(),
                        )
                        if (
                            created_drafts
                            and config.smtp_host
                            and config.smtp_username
                            and config.smtp_password
                        ):
                            send_approval_digest_email(
                                drafts=created_drafts,
                                smtp_host=config.smtp_host,
                                smtp_port=config.smtp_port,
                                smtp_username=config.smtp_username,
                                smtp_password=config.smtp_password,
                                from_email=config.dead_letter_from_email,
                                to_email=config.dead_letter_email,
                            )
                except Exception as exc:
                    print(
                        json.dumps(
                            {
                                "event": "social_auto_draft_failed",
                                "message": scrub_secrets(str(exc), config),
                            }
                        ),
                        file=sys.stderr,
                        flush=True,
                    )

            return SupervisorRunOutcome(
                exit_code=0,
                status="SNAPSHOT_PUBLISHED",
                run_id=active_run_id,
                attempts_used=0,
                model_calls=0,
                tokens_used=0,
                snapshot_receipt=receipt,
            )

        active_agent = repair_agent or GeminiHydrogenRepairAgent(config)
        active_pr_publisher = github_publisher or GitHubPrPublisher(
            config.github_repo,
            config.github_token,
            repo_root=repo_root,
        )
        drift_summary = _summarize_drifts(report)
        pack_id = report.drifts[0].pack_id if report.drifts else "snapshot_schema"
        last_stderr = ""
        attempts_used = 0

        try:
            baseline_sha = (
                _capture_baseline_sha(repo_root) if verification_gate_fn is None else None
            )
        except AssertionError:
            raise
        except Exception as exc:
            return _halt_with_dead_letter(
                reason=str(exc),
                breaker_tripped=type(exc).__name__,
                drift_summary=drift_summary,
                last_gate_stderr="",
                attempts_used=0,
                model_calls=0,
                tokens_used=0,
            )

        for attempt_number in (1, 2):
            attempts_used = attempt_number
            try:
                repair_result = active_agent.attempt_repair(
                    pack_id=pack_id,
                    drift_details=report.drifts,
                    attempt_number=attempt_number,
                    previous_gate_stderr=last_stderr,
                )
                gate = _run_gate(None, baseline_sha)
                if gate.passed:
                    branch = f"supervisor/drift-{pack_id}-{active_run_id}"
                    pr_receipt = active_pr_publisher.open_drift_pr(
                        branch=branch,
                        title=f"[Plane 2] Repair {pack_id} upstream schema drift ({active_run_id})",
                        body=(
                            f"Automated Gemini 4 Hydrogen repair passed full verification gate "
                            f"on attempt {attempt_number}/2.\n\n"
                            f"Summary: {repair_result.summary}\n\n"
                            f"Drifts:\n{drift_summary}\n"
                        ),
                    )
                    return SupervisorRunOutcome(
                        exit_code=0,
                        status="PR_OPENED",
                        run_id=active_run_id,
                        attempts_used=attempts_used,
                        model_calls=active_agent.budget.model_calls,
                        tokens_used=active_agent.budget.total_tokens,
                        pr_receipt=pr_receipt,
                    )
                last_stderr = gate.stderr_excerpt
            except AssertionError:
                raise
            except Exception as exc:
                return _halt_with_dead_letter(
                    reason=str(exc),
                    breaker_tripped=type(exc).__name__,
                    drift_summary=drift_summary,
                    last_gate_stderr=last_stderr,
                    attempts_used=attempts_used,
                    model_calls=active_agent.budget.model_calls,
                    tokens_used=active_agent.budget.total_tokens,
                )

        return _halt_with_dead_letter(
            reason="Verification gate failed on Attempt 2 (max 1 targeted retry exhausted).",
            breaker_tripped=None,
            drift_summary=drift_summary,
            last_gate_stderr=last_stderr,
            attempts_used=attempts_used,
            model_calls=active_agent.budget.model_calls,
            tokens_used=active_agent.budget.total_tokens,
        )
    finally:
        if owns_work_dir:
            shutil.rmtree(active_work_dir, ignore_errors=True)


def main(argv: Sequence[str] | None = None) -> int:
    _ = argv
    config = load_supervisor_config(os.environ)
    outcome = run_daily_cycle(config, repo_root=REPO_ROOT)
    print(json.dumps(outcome.model_dump(mode="json")))
    return outcome.exit_code


if __name__ == "__main__":
    sys.exit(main())
