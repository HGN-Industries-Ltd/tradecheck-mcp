import { createHash } from "node:crypto";
import type { Firestore } from "@google-cloud/firestore";
import { sanitizePreview64 } from "../tools/error_sanitizer.js";

const MAX_IN_MEMORY_REPLAY_ENTRIES = 10_000;
const DEFAULT_IN_FLIGHT_TTL_MS = 120_000;
const PENDING_RECONCILIATION_TTL_MS = 86_400_000;

export type ReplayClaimOutcome = "claimed" | "in_flight" | "settled";

export class X402DuplicateTransactionError extends Error {
  constructor(message: string = "Replay detected: settlement transaction already consumed.") {
    super(message);
    this.name = "X402DuplicateTransactionError";
  }
}

export interface X402ReplayStore {
  claimSignature(signatureHash: string): Promise<ReplayClaimOutcome>;
  releaseSignature(signatureHash: string): Promise<void>;
  hasSettledTransaction(transactionId: string): Promise<boolean>;
  markSettled(signatureHash: string, transactionId: string): Promise<void>;
  markPendingReconciliation?(signatureHash: string, reason: string): Promise<void>;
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
  private readonly pendingReconciliationSignatures = new Map<
    string,
    { readonly expiresAtMs: number; readonly reason: string }
  >();
  private readonly settledSignatures = new Set<string>();
  private readonly settledTransactions = new Map<string, string>();
  private readonly nowFn: () => number;

  constructor(options?: { readonly nowFn?: () => number }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  async claimSignature(signatureHash: string): Promise<ReplayClaimOutcome> {
    if (this.settledSignatures.has(signatureHash)) {
      return "settled";
    }
    if (this.inFlightSignatures.has(signatureHash)) {
      return "in_flight";
    }
    const pending = this.pendingReconciliationSignatures.get(signatureHash);
    if (pending && this.nowFn() <= pending.expiresAtMs) {
      return "in_flight";
    }
    this.pendingReconciliationSignatures.delete(signatureHash);
    this.inFlightSignatures.add(signatureHash);
    return "claimed";
  }

  async releaseSignature(signatureHash: string): Promise<void> {
    this.inFlightSignatures.delete(signatureHash);
  }

  async markPendingReconciliation(signatureHash: string, reason: string): Promise<void> {
    this.inFlightSignatures.delete(signatureHash);
    if (this.settledSignatures.has(signatureHash)) {
      return;
    }
    this.pendingReconciliationSignatures.set(signatureHash, {
      expiresAtMs: this.nowFn() + PENDING_RECONCILIATION_TTL_MS,
      reason: sanitizePreview64(reason),
    });
  }

  async hasSettledTransaction(transactionId: string): Promise<boolean> {
    return this.settledTransactions.has(transactionId);
  }

  async markSettled(signatureHash: string, transactionId: string): Promise<void> {
    const existingSig = this.settledTransactions.get(transactionId);
    if (existingSig !== undefined && existingSig !== signatureHash) {
      throw new X402DuplicateTransactionError();
    }
    this.inFlightSignatures.delete(signatureHash);
    this.pendingReconciliationSignatures.delete(signatureHash);
    addBoundedEntry(this.settledSignatures, signatureHash, MAX_IN_MEMORY_REPLAY_ENTRIES);
    if (!this.settledTransactions.has(transactionId)) {
      if (this.settledTransactions.size >= MAX_IN_MEMORY_REPLAY_ENTRIES) {
        const oldest = this.settledTransactions.keys().next().value;
        if (oldest !== undefined) {
          this.settledTransactions.delete(oldest);
        }
      }
      this.settledTransactions.set(transactionId, signatureHash);
    }
  }
}

interface ReplayGuardDoc {
  readonly status?: "in_flight" | "pending" | "settled";
  readonly claimedAtMs?: number;
  readonly expiresAtMs?: number;
  readonly requiresReconciliation?: boolean;
  readonly reconciliationReason?: string;
  readonly settledAtMs?: number;
  readonly signatureHash?: string;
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
          data?.status === "pending" &&
          (data.requiresReconciliation === true ||
            (typeof data.expiresAtMs === "number" && nowMs <= data.expiresAtMs))
        ) {
          return "in_flight";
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
      if (data?.status === "in_flight" && data.requiresReconciliation !== true) {
        tx.delete(ref);
      }
    });
  }

  async markPendingReconciliation(signatureHash: string, reason: string): Promise<void> {
    const ref = this.sigRef(signatureHash);
    const nowMs = this.nowFn();
    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? (snap.data() as ReplayGuardDoc | undefined) : undefined;
      if (data?.status === "settled") {
        return;
      }
      tx.set(ref, {
        status: "pending",
        claimedAtMs: data?.claimedAtMs ?? nowMs,
        expiresAtMs: nowMs + PENDING_RECONCILIATION_TTL_MS,
        requiresReconciliation: true,
        reconciliationReason: sanitizePreview64(reason),
      });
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
      const existingTxSnap = await tx.get(txDoc);
      if (existingTxSnap.exists) {
        const existingTxData = existingTxSnap.data() as ReplayGuardDoc | undefined;
        if (existingTxData?.signatureHash !== signatureHash) {
          throw new X402DuplicateTransactionError();
        }
      }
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
