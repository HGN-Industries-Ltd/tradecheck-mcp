import { pathToFileURL } from "node:url";
import { loadConfig } from "../config.js";
import { composeRegistry } from "../packs/composer.js";
import { AppendOnlySettlementLedger } from "../payments/ledger.js";
import { createHybridPaymentGate } from "../payments/middleware.js";
import {
  GcsSnapshotRefresher,
  createZeroRetryGcsSnapshotSource,
} from "../storage/gcs_sync.js";
import { ReadOnlySnapshotStore } from "../storage/snapshot_store.js";
import { createPaidMcpHttpServer } from "./http_server.js";

export function startServerFromEnv(env: Record<string, string | undefined> = process.env): void {
  const config = loadConfig(env);
  const snapshotStore = ReadOnlySnapshotStore.open(
    config.SNAPSHOT_SQLITE_PATH,
    config.SNAPSHOT_MANIFEST_PATH
  );
  if (config.GCS_SNAPSHOT_BUCKET) {
    const refresher = new GcsSnapshotRefresher({
      source: createZeroRetryGcsSnapshotSource(config.GCS_SNAPSHOT_BUCKET),
      store: snapshotStore,
      targetSqlitePath: config.SNAPSHOT_SQLITE_PATH,
      targetManifestPath: config.SNAPSHOT_MANIFEST_PATH,
    });
    void refresher.syncOnce().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `${JSON.stringify({ event: "gcs_snapshot_sync_failed", message })}\n`
      );
    });
  }
  const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
  const ledger = new AppendOnlySettlementLedger(
    config.GCS_LEDGER_BUCKET
      ? { gcsBucket: config.GCS_LEDGER_BUCKET }
      : { localPath: config.LEDGER_LOCAL_PATH }
  );

  const hasAnyRail = Boolean(
    config.X402_RECEIVER_ADDRESS ||
      (config.STRIPE_SECRET_KEY &&
        config.STRIPE_PROFILE_ID &&
        config.MPP_SECRET_KEY &&
        config.STRIPE_CHECKOUT_URL) ||
      (config.MCP_MARKETPLACE_API_KEY && config.MCP_MARKETPLACE_VERIFY_URL)
  );

  const paymentGate = hasAnyRail ? createHybridPaymentGate({ config, ledger }) : undefined;

  const server = createPaidMcpHttpServer({
    config,
    registry,
    snapshotStore,
    ...(paymentGate ? { paymentGate } : {}),
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  const shutdown = (): void => {
    server.close(() => {
      snapshotStore.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  server.listen(config.PORT, () => {
    const meta = snapshotStore.getMetadata();
    process.stdout.write(
      `${JSON.stringify({
        event: "paidmcp_started",
        port: config.PORT,
        region: config.GCP_REGION,
        activePacks: config.ACTIVE_PACKS,
        toolCount: registry.listTools().length,
        paymentGateEnabled: Boolean(paymentGate),
        snapshotSha256: meta.sqliteSha256,
      })}\n`
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServerFromEnv();
}
