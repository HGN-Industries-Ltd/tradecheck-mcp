import { createHash } from "node:crypto";
import type { Firestore } from "@google-cloud/firestore";

const MAX_IN_MEMORY_REPLAY_ENTRIES = 10_000;
const DEFAULT_IN_FLIGHT_TTL_MS = 120_000;

export type ReplayClaimOutcome = "claimed" | "in_flight" | "settled";

export interface X402ReplayStore {
  claimSignature(signatureHash: string): Promise<ReplayClaimOutcome>;
  releaseSignature(signatureHash: string): Promise<void>;
  hasSettledTransaction(transactionId: string): Promise<boolean>;
  markSettled(signatureHash: string, transactionId: string): Promise<void>;
}

function addBoundedEntry(set: Set<string>, value: string, maxEntries: number): void {
  if (set.has(value)) {
    return;
  }
  if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(value);
}

function hashTransactionKey(transactionId: string): string {
  return createHash("sha256").update(transactionId, "utf8").digest("hex");
}

export class InMemoryX402ReplayStore implements X402ReplayStore {
  private readonly inFlightSignatures = new Set<string>();
  private readonly settledSignatures = new Set<string>();
  private readonly settledTransactions = new Set<string>();

  async claimSignature(signatureHash: string): Promise<ReplayClaimOutcome> {
    if (this.settledSignatures.has(signatureHash)) {
      return "settled";
    }
    if (this.inFlightSignatures.has(signatureHash)) {
      return "in_flight";
    }
    this.inFlightSignatures.add(signatureHash);
    return "claimed";
  }

  async releaseSignature(signatureHash: string): Promise<void> {
    this.inFlightSignatures.delete(signatureHash);
  }

  async hasSettledTransaction(transactionId: string): Promise<boolean> {
    return this.settledTransactions.has(transactionId);
  }

  async markSettled(signatureHash: string, transactionId: string): Promise<void> {
    this.inFlightSignatures.delete(signatureHash);
    addBoundedEntry(this.settledSignatures, signatureHash, MAX_IN_MEMORY_REPLAY_ENTRIES);
    addBoundedEntry(this.settledTransactions, transactionId, MAX_IN_MEMORY_REPLAY_ENTRIES);
  }
}

interface ReplayGuardDoc {
  readonly status?: "in_flight" | "settled";
  readonly claimedAtMs?: number;
  readonly settledAtMs?: number;
  readonly transactionId?: string;
}

export class FirestoreX402ReplayStore implements X402ReplayStore {
  private readonly firestore: Firestore;
  private readonly collectionName: string;
  private readonly nowFn: () => number;
  private readonly inFlightTtlMs: number;

  constructor(options: {
    readonly firestore: Firestore;
    readonly collectionName?: string;
    readonly nowFn?: () => number;
    readonly inFlightTtlMs?: number;
  }) {
    this.firestore = options.firestore;
    this.collectionName = options.collectionName ?? "x402_replay_guard";
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.inFlightTtlMs = options.inFlightTtlMs ?? DEFAULT_IN_FLIGHT_TTL_MS;
  }

  private sigRef(signatureHash: string) {
    return this.firestore.collection(this.collectionName).doc(`sig_${signatureHash}`);
  }

  private txRef(transactionId: string) {
    return this.firestore.collection(this.collectionName).doc(`tx_${hashTransactionKey(transactionId)}`);
  }

  async claimSignature(signatureHash: string): Promise<ReplayClaimOutcome> {
    const ref = this.sigRef(signatureHash);
    const nowMs = this.nowFn();
    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const data = snap.data() as ReplayGuardDoc | undefined;
        if (data?.status === "settled") {
          return "settled";
        }
        if (
          data?.status === "in_flight" &&
          typeof data.claimedAtMs === "number" &&
          nowMs - data.claimedAtMs <= this.inFlightTtlMs
        ) {
          return "in_flight";
        }
      }
      tx.set(ref, {
        status: "in_flight",
        claimedAtMs: nowMs,
      });
      return "claimed";
    });
  }

  async releaseSignature(signatureHash: string): Promise<void> {
    const ref = this.sigRef(signatureHash);
    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return;
      }
      const data = snap.data() as ReplayGuardDoc | undefined;
      if (data?.status === "in_flight") {
        tx.delete(ref);
      }
    });
  }

  async hasSettledTransaction(transactionId: string): Promise<boolean> {
    const snap = await this.txRef(transactionId).get();
    return snap.exists;
  }

  async markSettled(signatureHash: string, transactionId: string): Promise<void> {
    const sigDoc = this.sigRef(signatureHash);
    const txDoc = this.txRef(transactionId);
    const nowMs = this.nowFn();
    await this.firestore.runTransaction(async (tx) => {
      tx.set(sigDoc, {
        status: "settled",
        settledAtMs: nowMs,
        transactionId,
      });
      tx.set(txDoc, {
        status: "settled",
        settledAtMs: nowMs,
        signatureHash,
        transactionId,
      });
    });
  }
}
