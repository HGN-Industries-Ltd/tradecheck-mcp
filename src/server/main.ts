import { pathToFileURL } from "node:url";
import { Firestore } from "@google-cloud/firestore";
import { loadConfig } from "../config.js";
import { composeRegistry } from "../packs/composer.js";
import {
  FirestoreApiKeyStore,
  InMemoryApiKeyStore,
  type ApiKeyStore,
} from "../payments/api_key_store.js";
import {
  FirestoreFreeTrialStore,
  InMemoryFreeTrialStore,
  type FreeTrialStore,
} from "../payments/free_trial_store.js";
import { SmtpWelcomeEmailSender, type WelcomeEmailSender } from "../payments/key_email_sender.js";
import { AppendOnlySettlementLedger } from "../payments/ledger.js";
import { createHybridPaymentGate } from "../payments/middleware.js";
import { createFirestoreMppxStore } from "../payments/mppx_firestore_store.js";
import {
  GcsSnapshotRefresher,
  createZeroRetryGcsSnapshotSource,
  type SnapshotSyncResult,
} from "../storage/gcs_sync.js";
import { ReadOnlySnapshotStore } from "../storage/snapshot_store.js";
import { createPaidMcpHttpServer } from "./http_server.js";

export function startServerFromEnv(env: Record<string, string | undefined> = process.env): void {
  const config = loadConfig(env);
  const snapshotStore = ReadOnlySnapshotStore.open(
    config.SNAPSHOT_SQLITE_PATH,
    config.SNAPSHOT_MANIFEST_PATH
  );
  let stopSnapshotSync: (() => void) | undefined;
  if (config.GCS_SNAPSHOT_BUCKET) {
    const refresher = new GcsSnapshotRefresher({
      source: createZeroRetryGcsSnapshotSource(config.GCS_SNAPSHOT_BUCKET),
      store: snapshotStore,
      targetSqlitePath: config.SNAPSHOT_SQLITE_PATH,
      targetManifestPath: config.SNAPSHOT_MANIFEST_PATH,
    });
    const onSynced = (result: SnapshotSyncResult): void => {
      if (result.updated) {
        const meta = snapshotStore.getMetadata();
        process.stdout.write(
          `${JSON.stringify({
            event: "gcs_snapshot_synced",
            snapshotSha256: result.activeSha256,
            builtAtUtc: meta.builtAtUtc,
          })}\n`
        );
      }
    };
    const onError = (err: unknown): void => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `${JSON.stringify({ event: "gcs_snapshot_sync_failed", message })}\n`
      );
    };
    if (config.GCS_SNAPSHOT_REFRESH_INTERVAL_MS > 0) {
      stopSnapshotSync = refresher.startPeriodicSync(
        config.GCS_SNAPSHOT_REFRESH_INTERVAL_MS,
        { onSynced, onError }
      );
    } else {
      void refresher.syncOnce().then(onSynced, onError);
    }
  }
  const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
  const ledger = new AppendOnlySettlementLedger(
    config.GCS_LEDGER_BUCKET
      ? { gcsBucket: config.GCS_LEDGER_BUCKET }
      : { localPath: config.LEDGER_LOCAL_PATH }
  );

  const needsFirestore =
    config.API_KEY_STORE_MODE === "firestore" ||
    (config.NODE_ENV === "production" && config.FREE_TRIAL_DAILY_LIMIT > 0) ||
    Boolean(
      config.STRIPE_TEMPO_DEPOSIT_ADDRESS &&
        (config.GCP_PROJECT_ID || config.NODE_ENV === "production")
    );
  const firestore = needsFirestore
    ? new Firestore(config.GCP_PROJECT_ID ? { projectId: config.GCP_PROJECT_ID } : undefined)
    : undefined;

  let apiKeyStore: ApiKeyStore | undefined;
  if (config.API_KEY_STORE_MODE === "firestore") {
    apiKeyStore = new FirestoreApiKeyStore({ firestore: firestore! });
  } else if (config.API_KEY_STORE_MODE === "memory") {
    apiKeyStore = new InMemoryApiKeyStore();
  }

  let freeTrialStore: FreeTrialStore | undefined;
  if (config.FREE_TRIAL_DAILY_LIMIT > 0) {
    freeTrialStore = firestore
      ? new FirestoreFreeTrialStore({ firestore })
      : new InMemoryFreeTrialStore();
  }

  let welcomeEmailSender: WelcomeEmailSender | undefined;
  if (
    config.SMTP_HOST &&
    config.SMTP_USERNAME &&
    config.SMTP_PASSWORD &&
    config.DEAD_LETTER_FROM_EMAIL
  ) {
    welcomeEmailSender = new SmtpWelcomeEmailSender({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      username: config.SMTP_USERNAME,
      password: config.SMTP_PASSWORD,
      fromEmail: config.DEAD_LETTER_FROM_EMAIL,
    });
  }

  const mppxStore =
    config.STRIPE_TEMPO_DEPOSIT_ADDRESS && firestore
      ? createFirestoreMppxStore(firestore)
      : undefined;

  const hasAnyRail = Boolean(
    config.X402_RECEIVER_ADDRESS ||
      (config.STRIPE_SECRET_KEY &&
        config.STRIPE_PROFILE_ID &&
        config.MPP_SECRET_KEY &&
        config.STRIPE_CHECKOUT_URL) ||
      (config.MCP_MARKETPLACE_API_KEY && config.MCP_MARKETPLACE_VERIFY_URL) ||
      apiKeyStore
  );

  const paymentGate = hasAnyRail
    ? createHybridPaymentGate({
        config,
        ledger,
        ...(apiKeyStore ? { apiKeyStore } : {}),
        ...(freeTrialStore ? { freeTrialStore } : {}),
        ...(mppxStore ? { mppxStore } : {}),
      })
    : undefined;

  const server = createPaidMcpHttpServer({
    config,
    registry,
    snapshotStore,
    ...(paymentGate ? { paymentGate } : {}),
    ...(apiKeyStore ? { apiKeyStore } : {}),
    ...(freeTrialStore ? { freeTrialStore } : {}),
    ...(welcomeEmailSender ? { welcomeEmailSender } : {}),
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  const shutdown = (): void => {
    stopSnapshotSync?.();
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
