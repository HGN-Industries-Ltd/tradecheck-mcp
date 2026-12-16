import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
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
import { FirestoreX402ReplayStore } from "../payments/x402_replay_store.js";
import {
  GcsSnapshotRefresher,
  bootstrapSnapshotFromGcs,
  createZeroRetryGcsSnapshotSource,
  type SnapshotSyncResult,
} from "../storage/gcs_sync.js";
import { ReadOnlySnapshotStore } from "../storage/snapshot_store.js";
import { createPaidMcpHttpServer } from "./http_server.js";

export interface GracefulShutdownDeps {
  readonly markNotReady: () => void;
  readonly stopSnapshotSync?: () => void;
  readonly waitForSnapshotSyncIdle?: () => Promise<void>;
  readonly server: {
    close(cb?: () => void): void;
    closeIdleConnections?: () => void;
    closeAllConnections?: () => void;
  };
  readonly snapshotStore: { close(): void };
  readonly firestore?: { terminate(): Promise<void> };
  readonly bootstrapStagingDir?: string;
  readonly drainTimeoutMs?: number;
  readonly onExit?: (code: number) => void;
}

export function createGracefulShutdown(deps: GracefulShutdownDeps): () => Promise<void> {
  let shutdownPromise: Promise<void> | null = null;

  return () => {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      deps.markNotReady();
      deps.stopSnapshotSync?.();
      deps.server.closeIdleConnections?.();

      const drainTimeoutMs = deps.drainTimeoutMs ?? 8_000;
      await new Promise<void>((resolve) => {
        let finished = false;
        const finish = (): void => {
          if (!finished) {
            finished = true;
            clearTimeout(timer);
            resolve();
          }
        };
        const timer = setTimeout(() => {
          deps.server.closeAllConnections?.();
          finish();
        }, drainTimeoutMs);
        timer.unref?.();
        deps.server.close(finish);
      });

      await deps.waitForSnapshotSyncIdle?.();
      deps.snapshotStore.close();

      if (deps.bootstrapStagingDir) {
        await rm(deps.bootstrapStagingDir, { recursive: true, force: true });
      }
      if (deps.firestore) {
        await deps.firestore.terminate();
      }

      process.stdout.write(`${JSON.stringify({ event: "paidmcp_shutdown_complete" })}\n`);
      const exitFn = deps.onExit ?? ((code: number) => process.exit(code));
      exitFn(0);
    })();
    return shutdownPromise;
  };
}

export async function startServerFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  const config = loadConfig(env);
  const gcsSource = config.GCS_SNAPSHOT_BUCKET
    ? createZeroRetryGcsSnapshotSource(config.GCS_SNAPSHOT_BUCKET)
    : undefined;

  let snapshotStore: ReadOnlySnapshotStore;
  let bootstrapStagingDir: string | undefined;
  const hasLocalSnapshot =
    existsSync(config.SNAPSHOT_SQLITE_PATH) && existsSync(config.SNAPSHOT_MANIFEST_PATH);

  const pubKeyPem = config.SNAPSHOT_SIGNING_PUBLIC_KEY_PEM;
  if (hasLocalSnapshot) {
    snapshotStore = ReadOnlySnapshotStore.open(
      config.SNAPSHOT_SQLITE_PATH,
      config.SNAPSHOT_MANIFEST_PATH,
      pubKeyPem
    );
  } else if (gcsSource) {
    const bootstrapped = await bootstrapSnapshotFromGcs({
      source: gcsSource,
      ...(pubKeyPem ? { snapshotSigningPublicKeyPem: pubKeyPem } : {}),
    });
    snapshotStore = bootstrapped.store;
    bootstrapStagingDir = bootstrapped.stagedDir;
    const meta = snapshotStore.getMetadata();
    process.stdout.write(
      `${JSON.stringify({
        event: "gcs_snapshot_bootstrapped",
        snapshotSha256: meta.sqliteSha256,
        builtAtUtc: meta.builtAtUtc,
      })}\n`
    );
  } else {
    snapshotStore = ReadOnlySnapshotStore.open(
      config.SNAPSHOT_SQLITE_PATH,
      config.SNAPSHOT_MANIFEST_PATH,
      pubKeyPem
    );
  }

  let refresher: GcsSnapshotRefresher | undefined;
  let stopSnapshotSync: (() => void) | undefined;
  if (gcsSource) {
    refresher = new GcsSnapshotRefresher({
      source: gcsSource,
      store: snapshotStore,
      targetSqlitePath: config.SNAPSHOT_SQLITE_PATH,
      targetManifestPath: config.SNAPSHOT_MANIFEST_PATH,
      ...(pubKeyPem ? { snapshotSigningPublicKeyPem: pubKeyPem } : {}),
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
    } else if (hasLocalSnapshot) {
      void refresher.syncOnce().then(onSynced, onError);
    }
  }

  const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
  const ledger = new AppendOnlySettlementLedger(
    config.GCS_LEDGER_BUCKET
      ? { gcsBucket: config.GCS_LEDGER_BUCKET }
      : { localPath: config.LEDGER_LOCAL_PATH }
  );

  const stripeMppEnabled = Boolean(
    config.STRIPE_SECRET_KEY &&
      config.STRIPE_PROFILE_ID &&
      config.MPP_SECRET_KEY &&
      config.STRIPE_CHECKOUT_URL
  );
  const needsFirestore =
    config.API_KEY_STORE_MODE === "firestore" ||
    (config.NODE_ENV === "production" &&
      (config.FREE_TRIAL_DAILY_LIMIT > 0 ||
        Boolean(config.X402_RECEIVER_ADDRESS) ||
        stripeMppEnabled)) ||
    Boolean(
      config.STRIPE_TEMPO_DEPOSIT_ADDRESS &&
        (config.GCP_PROJECT_ID || config.NODE_ENV === "production")
    );
  const firestore = needsFirestore
    ? new Firestore(config.GCP_PROJECT_ID ? { projectId: config.GCP_PROJECT_ID } : undefined)
    : undefined;

  let apiKeyStore: ApiKeyStore | undefined;
  if (config.API_KEY_STORE_MODE === "firestore") {
    apiKeyStore = new FirestoreApiKeyStore({
      firestore: firestore!,
      ...(config.CLAIM_TOKEN_SECRET ? { claimTokenSecret: config.CLAIM_TOKEN_SECRET } : {}),
    });
  } else if (config.API_KEY_STORE_MODE === "memory") {
    apiKeyStore = new InMemoryApiKeyStore({
      ...(config.CLAIM_TOKEN_SECRET ? { claimTokenSecret: config.CLAIM_TOKEN_SECRET } : {}),
    });
  }

  let freeTrialStore: FreeTrialStore | undefined;
  if (config.FREE_TRIAL_DAILY_LIMIT > 0) {
    freeTrialStore = firestore
      ? new FirestoreFreeTrialStore({
          firestore,
          ...(config.SANDBOX_IP_PEPPER ? { ipPepper: config.SANDBOX_IP_PEPPER } : {}),
        })
      : new InMemoryFreeTrialStore({
          ...(config.SANDBOX_IP_PEPPER ? { ipPepper: config.SANDBOX_IP_PEPPER } : {}),
        });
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

  const mppxStore = firestore ? createFirestoreMppxStore(firestore) : undefined;
  const x402ReplayStore = firestore ? new FirestoreX402ReplayStore({ firestore }) : undefined;

  const hasAnyRail = Boolean(
    config.X402_RECEIVER_ADDRESS ||
      stripeMppEnabled ||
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
        ...(x402ReplayStore ? { x402ReplayStore } : {}),
      })
    : undefined;

  let ready = true;
  const server = createPaidMcpHttpServer({
    config,
    registry,
    snapshotStore,
    isReady: () => ready,
    ...(paymentGate ? { paymentGate } : {}),
    ...(apiKeyStore ? { apiKeyStore } : {}),
    ...(freeTrialStore ? { freeTrialStore } : {}),
    ...(welcomeEmailSender ? { welcomeEmailSender } : {}),
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  const activeRefresher = refresher;
  const shutdown = createGracefulShutdown({
    markNotReady: () => {
      ready = false;
    },
    ...(stopSnapshotSync ? { stopSnapshotSync } : {}),
    ...(activeRefresher ? { waitForSnapshotSyncIdle: () => activeRefresher.waitForIdle() } : {}),
    server,
    snapshotStore,
    ...(firestore ? { firestore } : {}),
    ...(bootstrapStagingDir ? { bootstrapStagingDir } : {}),
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
  process.on("SIGINT", () => {
    void shutdown();
  });

  await new Promise<void>((resolve) => {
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
      resolve();
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServerFromEnv().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${JSON.stringify({ event: "paidmcp_startup_failed", message })}\n`);
    process.exit(1);
  });
}
