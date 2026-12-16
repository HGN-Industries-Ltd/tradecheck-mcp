from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from supervisor.dead_letter import DeadLetterPayload
from supervisor.config import load_supervisor_config, scrub_secrets
from supervisor.publishers import PublishedSnapshotReceipt
from supervisor.runner import run_daily_cycle
from supervisor.snapshot_builder import (
    SnapshotRowDropError,
    build_snapshot,
    canonical_manifest_signing_payload,
    enforce_row_drop_guard,
    sign_manifest_ed25519,
    verify_manifest_ed25519,
)
from supervisor.upstream_sources import UpstreamDriftReport
from supervisor.verification_gate import VerificationGateResult


def _generate_ed25519_pem_pair() -> tuple[str, str]:
    priv = Ed25519PrivateKey.generate()
    priv_pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")
    pub_pem = priv.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode("utf-8")
    return priv_pem, pub_pem


def test_ed25519_manifest_signing_canonical_payload_and_tamper_detection(tmp_path: Path) -> None:
    priv_pem, pub_pem = _generate_ed25519_pem_pair()
    _, wrong_pub_pem = _generate_ed25519_pem_pair()

    sqlite_path = tmp_path / "snap.sqlite"
    manifest_path = tmp_path / "snap.manifest.json"
    manifest = build_snapshot(
        sqlite_path,
        manifest_path,
        mode="fixture",
        signing_private_key_pem=priv_pem,
        signing_key_id="sup-key-1",
    )

    assert manifest["ed25519KeyId"] == "sup-key-1"
    assert isinstance(manifest["ed25519Signature"], str)
    assert verify_manifest_ed25519(manifest, pub_pem) is True
    assert verify_manifest_ed25519(manifest, wrong_pub_pem) is False

    payload_bytes = canonical_manifest_signing_payload(manifest)
    assert payload_bytes.startswith(b'{"builtAtUtc":')

    tampered = dict(manifest)
    tampered_counts = dict(manifest["rowCounts"])
    tampered_counts["sanctions_entries"] = 0
    tampered["rowCounts"] = tampered_counts
    assert verify_manifest_ed25519(tampered, pub_pem) is False

    unsigned = dict(manifest)
    unsigned.pop("ed25519Signature")
    assert verify_manifest_ed25519(unsigned, pub_pem) is False


def test_row_drop_guard_allows_5pct_or_growth_and_blocks_excess_drop() -> None:
    prev = {"sanctions_entries": 1000, "cbam_cn_rules": 100, "uk_companies": 200}

    # Exact 5% drop + growth allowed
    enforce_row_drop_guard(
        {"sanctions_entries": 950, "cbam_cn_rules": 120, "uk_companies": 200},
        prev,
        max_drop_ratio=0.05,
    )

    # >5% drop or zeroing populated table raises SnapshotRowDropError
    with pytest.raises(SnapshotRowDropError, match="sanctions_entries"):
        enforce_row_drop_guard(
            {"sanctions_entries": 949, "cbam_cn_rules": 100, "uk_companies": 200},
            prev,
            max_drop_ratio=0.05,
        )

    with pytest.raises(SnapshotRowDropError, match="cbam_cn_rules"):
        enforce_row_drop_guard(
            {"sanctions_entries": 1000, "cbam_cn_rules": 0, "uk_companies": 200},
            prev,
            max_drop_ratio=0.05,
        )


def test_runner_halts_publish_and_dead_letters_on_row_drop(tmp_path: Path) -> None:
    priv_pem, _ = _generate_ed25519_pem_pair()
    cfg = load_supervisor_config(
        {
            "GEMINI_API_KEY": "gem_test_key",
            "HTTP_MAX_RETRIES": "0",
            "GCS_SNAPSHOT_BUCKET": "paidmcp-test-bucket",
            "GITHUB_REPO": "HGN-Industries-Ltd/tradecheck-mcp",
            "DEAD_LETTER_EMAIL": "ops@hgn.industries",
            "AI_GATEWAY_BASE_URL": "https://gateway.example/v1",
            "SNAPSHOT_SIGNING_PRIVATE_KEY_PEM": priv_pem,
        }
    )

    # Secret scrubbing redacts signing private key PEM
    assert priv_pem.strip() not in scrub_secrets(f"Error with key: {priv_pem}", cfg)

    publish_called = False

    def _fake_builder(
        sqlite_path: Path,
        manifest_path: Path,
        **_kwargs: Any,
    ) -> dict[str, Any]:
        sqlite_path.write_bytes(b"SQLite format 3\0")
        manifest = {
            "schemaVersion": "1.0.0",
            "builtAtUtc": "2026-12-16T22:00:00Z",
            "sqliteSha256": "b" * 64,
            "rowCounts": {"sanctions_entries": 100, "cbam_cn_rules": 500},
        }
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        return manifest

    class DroppingGcsPublisher:
        def read_active_manifest(self) -> dict[str, Any]:
            return {
                "schemaVersion": "1.0.0",
                "builtAtUtc": "2026-12-15T22:00:00Z",
                "sqliteSha256": "a" * 64,
                "rowCounts": {"sanctions_entries": 26000, "cbam_cn_rules": 500},
            }

        def publish_snapshot(
            self, _sqlite_path: Path, _manifest_path: Path
        ) -> PublishedSnapshotReceipt:
            nonlocal publish_called
            publish_called = True
            raise AssertionError("publish_snapshot MUST NOT execute when >5% row drop detected")

    dead_letters: list[DeadLetterPayload] = []
    outcome = run_daily_cycle(
        cfg,
        repo_root=tmp_path,
        work_dir=tmp_path / "work",
        run_id="run-drop-guard-01",
        workspace_reset_fn=lambda _p: None,
        upstream_collector=lambda: UpstreamDriftReport(
            status="DATA_REFRESH_READY",
            production_payload={"dummy": True},
        ),
        snapshot_builder_fn=_fake_builder,
        verification_gate_fn=lambda _r, _s: VerificationGateResult(passed=True),
        gcs_publisher=DroppingGcsPublisher(),  # type: ignore[arg-type]
        dead_letter_sender=lambda _c, payload: dead_letters.append(payload),
    )

    assert publish_called is False
    assert outcome.exit_code == 1
    assert outcome.status == "DEAD_LETTER_SENT"
    assert len(dead_letters) == 1
    assert dead_letters[0].breaker_tripped == "SnapshotRowDropError"
