import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGracefulShutdown } from "../../src/server/main.js";

describe("createGracefulShutdown", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flips readiness false immediately, awaits sync idle before closing snapshotStore, terminates Firestore, cleans bootstrap dir, and is idempotent", async () => {
    const events: string[] = [];
    let ready = true;
    const bootstrapDir = mkdtempSync(join(tmpdir(), "paidmcp-shutdown-boot-"));
    dirs.push(bootstrapDir);

    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });

    const shutdown = createGracefulShutdown({
      markNotReady: () => {
        ready = false;
        events.push("markNotReady");
      },
      stopSnapshotSync: () => {
        events.push("stopSnapshotSync");
      },
      waitForSnapshotSyncIdle: async () => {
        events.push("waitForIdle:start");
        await syncGate;
        events.push("waitForIdle:done");
      },
      server: {
        close: (cb?: () => void) => {
          events.push("server.close");
          cb?.();
        },
        closeIdleConnections: () => {
          events.push("server.closeIdleConnections");
        },
        closeAllConnections: () => {
          events.push("server.closeAllConnections");
        },
      },
      snapshotStore: {
        close: () => {
          events.push("snapshotStore.close");
        },
      },
      firestore: {
        terminate: async () => {
          events.push("firestore.terminate");
        },
      },
      bootstrapStagingDir: bootstrapDir,
      drainTimeoutMs: 5_000,
      onExit: (code) => {
        events.push(`exit:${code}`);
      },
    });

    const first = shutdown();
    // Repeated SIGTERM/SIGINT must be ignored safely
    const second = shutdown();

    expect(ready).toBe(false);
    await new Promise((r) => setTimeout(r, 15));
    // snapshotStore.close MUST NOT fire while waitForIdle is still pending
    expect(events).not.toContain("snapshotStore.close");

    releaseSync();
    await Promise.all([first, second]);

    expect(existsSync(bootstrapDir)).toBe(false);
    expect(events).toEqual([
      "markNotReady",
      "stopSnapshotSync",
      "server.closeIdleConnections",
      "server.close",
      "waitForIdle:start",
      "waitForIdle:done",
      "snapshotStore.close",
      "firestore.terminate",
      "exit:0",
    ]);
  });

  it("forces closeAllConnections if drain timeout elapses", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    try {
      const shutdown = createGracefulShutdown({
        markNotReady: () => {
          events.push("markNotReady");
        },
        server: {
          close: (_cb?: () => void) => {
            events.push("server.close");
          },
          closeIdleConnections: () => {
            events.push("server.closeIdleConnections");
          },
          closeAllConnections: () => {
            events.push("server.closeAllConnections");
          },
        },
        snapshotStore: {
          close: () => {
            events.push("snapshotStore.close");
          },
        },
        drainTimeoutMs: 250,
        onExit: (code) => {
          events.push(`exit:${code}`);
        },
      });

      const done = shutdown();
      await vi.advanceTimersByTimeAsync(250);
      await done;

      expect(events).toContain("server.closeAllConnections");
      expect(events).toContain("snapshotStore.close");
      expect(events.at(-1)).toBe("exit:0");
    } finally {
      vi.useRealTimers();
    }
  });
});
