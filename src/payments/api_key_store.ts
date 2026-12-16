import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Firestore } from "@google-cloud/firestore";
import { decryptClaimToken, encryptClaimToken } from "./claim_token.js";

export type ApiKeyTier = "pro_monthly" | "credit_pack";

export const API_KEY_PREFIX = "pmcp_live_";
export const PRO_MONTHLY_INCLUDED_CALLS = 1500;
export const CREDIT_PACK_INCLUDED_CALLS = 250;
export const REVEAL_TTL_MS = 15 * 60 * 1000;

const RAW_KEY_PATTERN = /^pmcp_live_[A-Za-z0-9_-]{16,128}$/;

export function toolCallCreditCost(priceUsd: number): number {
  return priceUsd >= 0.5 ? 10 : 1;
}

export function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

function generateRawApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer; got ${value}.`);
  }
}

export interface ProvisionFromCheckoutInput {
  readonly eventId: string;
  readonly sessionId: string;
  readonly customerId?: string;
  readonly subscriptionId?: string;
  readonly paymentIntentId?: string;
  readonly email?: string;
  readonly tier: ApiKeyTier;
  readonly callsToGrant: number;
}

export type ProvisionFromCheckoutResult =
  | { readonly status: "duplicate" }
  | {
      readonly status: "provisioned";
      readonly keyHash: string;
      readonly keyPrefix: string;
      readonly rawKey: string;
      readonly tier: ApiKeyTier;
      readonly callsRemaining: number;
    };

export interface RenewSubscriptionQuotaInput {
  readonly eventId: string;
  readonly subscriptionId: string;
  readonly callsToGrant: number;
}

export type RenewSubscriptionQuotaResult =
  | { readonly status: "duplicate" }
  | { readonly status: "not_found" }
  | {
      readonly status: "renewed";
      readonly keyHash: string;
      readonly callsRemaining: number;
    };

export type RevokeKeyResult =
  | { readonly status: "duplicate" }
  | { readonly status: "not_found" }
  | { readonly status: "revoked"; readonly keyHash: string };

export interface ConsumeKeyCallInput {
  readonly rawKey: string;
  readonly toolName: string;
  readonly costCalls: number;
  readonly precheck?: () => void;
}

export type ConsumeKeyCallResult =
  | {
      readonly ok: true;
      readonly keyHash: string;
      readonly keyPrefix: string;
      readonly tier: ApiKeyTier;
      readonly callsRemaining: number;
      readonly settlementId: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export type RevealCheckoutKeyResult =
  | { readonly status: "pending" }
  | {
      readonly status: "expired";
      readonly keyPrefix: string;
      readonly tier: ApiKeyTier;
    }
  | {
      readonly status: "already_revealed";
      readonly keyPrefix: string;
      readonly tier: ApiKeyTier;
      readonly callsRemaining: number;
    }
  | {
      readonly status: "revealed";
      readonly apiKey: string;
      readonly keyPrefix: string;
      readonly tier: ApiKeyTier;
      readonly callsRemaining: number;
      readonly email: string | null;
    };

export type BillingAccountLookupResult =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly tier: ApiKeyTier;
      readonly status: "active" | "revoked";
      readonly stripeCustomerId: string | null;
      readonly stripeSubscriptionId: string | null;
      readonly keyPrefix: string;
    };

export interface CheckoutConsentRecord {
  readonly plan: "pro_monthly" | "credit_pack";
  readonly attestedAtUtc: string;
  readonly ipHash: string;
  readonly attestationVersion: string;
  readonly clientReferenceId: string;
  readonly userAgentPreview: string;
}

export interface ApiKeyStore {
  provisionFromCheckout(input: ProvisionFromCheckoutInput): Promise<ProvisionFromCheckoutResult>;
  renewSubscriptionQuota(input: RenewSubscriptionQuotaInput): Promise<RenewSubscriptionQuotaResult>;
  revokeBySubscription(input: {
    readonly eventId: string;
    readonly subscriptionId: string;
  }): Promise<RevokeKeyResult>;
  revokeByPaymentIntent(input: {
    readonly eventId: string;
    readonly paymentIntentId: string;
  }): Promise<RevokeKeyResult>;
  consumeKeyCall(input: ConsumeKeyCallInput): Promise<ConsumeKeyCallResult>;
  revealCheckoutKeyOnce(sessionId: string): Promise<RevealCheckoutKeyResult>;
  lookupBillingAccountByApiKey(rawKey: string): Promise<BillingAccountLookupResult>;
  recordCheckoutConsent?(record: CheckoutConsentRecord): Promise<void>;
}

interface StoredApiKeyRecord {
  readonly keyHash: string;
  readonly keyPrefix: string;
  readonly tier: ApiKeyTier;
  status: "active" | "revoked";
  callsRemaining: number;
  readonly callsGrantedTotal: number;
  readonly stripeSessionId: string;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly stripePaymentIntentId: string | null;
  readonly email: string | null;
  readonly createdAtUtc: string;
  updatedAtUtc: string;
  lastUsedAtUtc: string | null;
}

interface StoredCheckoutRevealRecord {
  oneTimeKey: string | null;
  encryptedKeyPayload?: string | null;
  readonly keyPrefix: string;
  readonly keyHash: string;
  readonly tier: ApiKeyTier;
  readonly callsRemaining: number;
  readonly email: string | null;
  readonly expiresAtMs: number;
  revealedAtMs: number | null;
}

export class InMemoryApiKeyStore implements ApiKeyStore {
  private readonly nowFn: () => number;
  private readonly claimSecret: string | Buffer;
  private readonly apiKeys = new Map<string, StoredApiKeyRecord>();
  private readonly processedEvents = new Set<string>();
  private readonly checkoutReveals = new Map<string, StoredCheckoutRevealRecord>();
  private readonly checkoutConsents: CheckoutConsentRecord[] = [];

  constructor(options?: { readonly nowFn?: () => number; readonly claimTokenSecret?: string }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.claimSecret = options?.claimTokenSecret ?? randomBytes(32);
  }

  async recordCheckoutConsent(record: CheckoutConsentRecord): Promise<void> {
    this.checkoutConsents.push(record);
  }

  listCheckoutConsents(): readonly CheckoutConsentRecord[] {
    return [...this.checkoutConsents];
  }

  async provisionFromCheckout(
    input: ProvisionFromCheckoutInput
  ): Promise<ProvisionFromCheckoutResult> {
    assertPositiveInteger(input.callsToGrant, "callsToGrant");
    if (this.processedEvents.has(input.eventId) || this.checkoutReveals.has(input.sessionId)) {
      return { status: "duplicate" };
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const rawKey = generateRawApiKey();
    const keyHash = hashApiKey(rawKey);
    const keyPrefix = rawKey.slice(0, 16);

    this.apiKeys.set(keyHash, {
      keyHash,
      keyPrefix,
      tier: input.tier,
      status: "active",
      callsRemaining: input.callsToGrant,
      callsGrantedTotal: input.callsToGrant,
      stripeSessionId: input.sessionId,
      stripeCustomerId: input.customerId ?? null,
      stripeSubscriptionId: input.subscriptionId ?? null,
      stripePaymentIntentId: input.paymentIntentId ?? null,
      email: input.email ?? null,
      createdAtUtc: nowIso,
      updatedAtUtc: nowIso,
      lastUsedAtUtc: null,
    });
    this.processedEvents.add(input.eventId);
    this.checkoutReveals.set(input.sessionId, {
      oneTimeKey: null,
      encryptedKeyPayload: encryptClaimToken(rawKey, input.sessionId, this.claimSecret),
      keyPrefix,
      keyHash,
      tier: input.tier,
      callsRemaining: input.callsToGrant,
      email: input.email ?? null,
      expiresAtMs: nowMs + REVEAL_TTL_MS,
      revealedAtMs: null,
    });

    return {
      status: "provisioned",
      keyHash,
      keyPrefix,
      rawKey,
      tier: input.tier,
      callsRemaining: input.callsToGrant,
    };
  }

  async renewSubscriptionQuota(
    input: RenewSubscriptionQuotaInput
  ): Promise<RenewSubscriptionQuotaResult> {
    assertPositiveInteger(input.callsToGrant, "callsToGrant");
    if (this.processedEvents.has(input.eventId)) {
      return { status: "duplicate" };
    }

    for (const record of this.apiKeys.values()) {
      if (record.stripeSubscriptionId === input.subscriptionId) {
        record.callsRemaining = input.callsToGrant;
        record.status = "active";
        record.updatedAtUtc = new Date(this.nowFn()).toISOString();
        this.processedEvents.add(input.eventId);
        return {
          status: "renewed",
          keyHash: record.keyHash,
          callsRemaining: record.callsRemaining,
        };
      }
    }
    return { status: "not_found" };
  }

  async revokeBySubscription(input: {
    readonly eventId: string;
    readonly subscriptionId: string;
  }): Promise<RevokeKeyResult> {
    if (this.processedEvents.has(input.eventId)) {
      return { status: "duplicate" };
    }

    for (const record of this.apiKeys.values()) {
      if (record.stripeSubscriptionId === input.subscriptionId) {
        record.status = "revoked";
        record.updatedAtUtc = new Date(this.nowFn()).toISOString();
        this.processedEvents.add(input.eventId);
        return { status: "revoked", keyHash: record.keyHash };
      }
    }
    return { status: "not_found" };
  }

  async revokeByPaymentIntent(input: {
    readonly eventId: string;
    readonly paymentIntentId: string;
  }): Promise<RevokeKeyResult> {
    if (this.processedEvents.has(input.eventId)) {
      return { status: "duplicate" };
    }

    for (const record of this.apiKeys.values()) {
      if (record.stripePaymentIntentId === input.paymentIntentId) {
        record.status = "revoked";
        record.updatedAtUtc = new Date(this.nowFn()).toISOString();
        this.processedEvents.add(input.eventId);
        return { status: "revoked", keyHash: record.keyHash };
      }
    }
    return { status: "not_found" };
  }

  async consumeKeyCall(input: ConsumeKeyCallInput): Promise<ConsumeKeyCallResult> {
    assertPositiveInteger(input.costCalls, "costCalls");
    const trimmed = input.rawKey.trim();
    if (!RAW_KEY_PATTERN.test(trimmed)) {
      return { ok: false, reason: "Invalid API key format." };
    }

    const keyHash = hashApiKey(trimmed);
    const record = this.apiKeys.get(keyHash);
    if (!record) {
      return { ok: false, reason: "API key not recognized." };
    }
    if (record.status !== "active") {
      return { ok: false, reason: "API key is revoked." };
    }
    if (record.callsRemaining < input.costCalls) {
      return { ok: false, reason: "Insufficient API key call balance." };
    }
    input.precheck?.();

    const nowIso = new Date(this.nowFn()).toISOString();
    record.callsRemaining -= input.costCalls;
    record.lastUsedAtUtc = nowIso;
    record.updatedAtUtc = nowIso;

    return {
      ok: true,
      keyHash: record.keyHash,
      keyPrefix: record.keyPrefix,
      tier: record.tier,
      callsRemaining: record.callsRemaining,
      settlementId: `ak_${record.keyHash.slice(0, 12)}_${randomUUID().slice(0, 8)}`,
    };
  }

  async revealCheckoutKeyOnce(sessionId: string): Promise<RevealCheckoutKeyResult> {
    const reveal = this.checkoutReveals.get(sessionId);
    if (!reveal) {
      return { status: "pending" };
    }

    const nowMs = this.nowFn();
    if (reveal.revealedAtMs !== null) {
      return {
        status: "already_revealed",
        keyPrefix: reveal.keyPrefix,
        tier: reveal.tier,
        callsRemaining: reveal.callsRemaining,
      };
    }
    if (nowMs > reveal.expiresAtMs) {
      reveal.oneTimeKey = null;
      reveal.encryptedKeyPayload = null;
      return {
        status: "expired",
        keyPrefix: reveal.keyPrefix,
        tier: reveal.tier,
      };
    }
    const encryptedPayload = reveal.encryptedKeyPayload ?? null;
    if (encryptedPayload === null && reveal.oneTimeKey === null) {
      return {
        status: "already_revealed",
        keyPrefix: reveal.keyPrefix,
        tier: reveal.tier,
        callsRemaining: reveal.callsRemaining,
      };
    }

    const apiKey =
      encryptedPayload !== null
        ? decryptClaimToken(encryptedPayload, sessionId, this.claimSecret)
        : reveal.oneTimeKey!;
    reveal.oneTimeKey = null;
    reveal.encryptedKeyPayload = null;
    reveal.revealedAtMs = nowMs;
    return {
      status: "revealed",
      apiKey,
      keyPrefix: reveal.keyPrefix,
      tier: reveal.tier,
      callsRemaining: reveal.callsRemaining,
      email: reveal.email,
    };
  }

  async lookupBillingAccountByApiKey(rawKey: string): Promise<BillingAccountLookupResult> {
    const trimmed = rawKey.trim();
    if (!RAW_KEY_PATTERN.test(trimmed)) {
      return { found: false };
    }
    const record = this.apiKeys.get(hashApiKey(trimmed));
    if (!record) {
      return { found: false };
    }
    return {
      found: true,
      tier: record.tier,
      status: record.status,
      stripeCustomerId: record.stripeCustomerId,
      stripeSubscriptionId: record.stripeSubscriptionId,
      keyPrefix: record.keyPrefix,
    };
  }
}

export class FirestoreApiKeyStore implements ApiKeyStore {
  private readonly firestore: Firestore;
  private readonly nowFn: () => number;
  private readonly claimSecret: string | Buffer;

  constructor(options?: {
    readonly firestore?: Firestore;
    readonly projectId?: string;
    readonly nowFn?: () => number;
    readonly claimTokenSecret?: string;
  }) {
    this.firestore =
      options?.firestore ??
      new Firestore(options?.projectId ? { projectId: options.projectId } : undefined);
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.claimSecret = options?.claimTokenSecret ?? randomBytes(32);
  }

  async recordCheckoutConsent(record: CheckoutConsentRecord): Promise<void> {
    await this.firestore
      .collection("checkout_consents")
      .doc(record.clientReferenceId)
      .set({ ...record });
  }

  async provisionFromCheckout(
    input: ProvisionFromCheckoutInput
  ): Promise<ProvisionFromCheckoutResult> {
    assertPositiveInteger(input.callsToGrant, "callsToGrant");
    const eventRef = this.firestore.collection("stripe_webhook_events").doc(input.eventId);
    const revealRef = this.firestore.collection("checkout_reveals").doc(input.sessionId);

    return this.firestore.runTransaction(async (tx) => {
      const eventSnap = await tx.get(eventRef);
      const revealSnap = await tx.get(revealRef);
      if (eventSnap.exists || revealSnap.exists) {
        return { status: "duplicate" } as const;
      }

      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const rawKey = generateRawApiKey();
      const keyHash = hashApiKey(rawKey);
      const keyPrefix = rawKey.slice(0, 16);
      const keyRef = this.firestore.collection("api_keys").doc(keyHash);

      const apiKeyRecord: StoredApiKeyRecord = {
        keyHash,
        keyPrefix,
        tier: input.tier,
        status: "active",
        callsRemaining: input.callsToGrant,
        callsGrantedTotal: input.callsToGrant,
        stripeSessionId: input.sessionId,
        stripeCustomerId: input.customerId ?? null,
        stripeSubscriptionId: input.subscriptionId ?? null,
        stripePaymentIntentId: input.paymentIntentId ?? null,
        email: input.email ?? null,
        createdAtUtc: nowIso,
        updatedAtUtc: nowIso,
        lastUsedAtUtc: null,
      };

      const revealRecord: StoredCheckoutRevealRecord = {
        oneTimeKey: null,
        encryptedKeyPayload: encryptClaimToken(rawKey, input.sessionId, this.claimSecret),
        keyPrefix,
        keyHash,
        tier: input.tier,
        callsRemaining: input.callsToGrant,
        email: input.email ?? null,
        expiresAtMs: nowMs + REVEAL_TTL_MS,
        revealedAtMs: null,
      };

      tx.set(keyRef, apiKeyRecord);
      tx.set(eventRef, {
        eventId: input.eventId,
        action: "provision_from_checkout",
        sessionId: input.sessionId,
        keyHash,
        processedAtUtc: nowIso,
      });
      tx.set(revealRef, revealRecord);

      return {
        status: "provisioned",
        keyHash,
        keyPrefix,
        rawKey,
        tier: input.tier,
        callsRemaining: input.callsToGrant,
      } as const;
    });
  }

  async renewSubscriptionQuota(
    input: RenewSubscriptionQuotaInput
  ): Promise<RenewSubscriptionQuotaResult> {
    assertPositiveInteger(input.callsToGrant, "callsToGrant");
    const eventRef = this.firestore.collection("stripe_webhook_events").doc(input.eventId);
    const keyQuery = this.firestore
      .collection("api_keys")
      .where("stripeSubscriptionId", "==", input.subscriptionId)
      .limit(1);

    return this.firestore.runTransaction(async (tx) => {
      const eventSnap = await tx.get(eventRef);
      if (eventSnap.exists) {
        return { status: "duplicate" } as const;
      }

      const querySnap = await tx.get(keyQuery);
      const doc = querySnap.docs[0];
      if (!doc) {
        return { status: "not_found" } as const;
      }

      const nowIso = new Date(this.nowFn()).toISOString();
      tx.update(doc.ref, {
        callsRemaining: input.callsToGrant,
        status: "active",
        updatedAtUtc: nowIso,
      });
      tx.set(eventRef, {
        eventId: input.eventId,
        action: "renew_subscription_quota",
        subscriptionId: input.subscriptionId,
        keyHash: doc.id,
        processedAtUtc: nowIso,
      });

      return {
        status: "renewed",
        keyHash: doc.id,
        callsRemaining: input.callsToGrant,
      } as const;
    });
  }

  private async revokeByField(
    eventId: string,
    field: "stripeSubscriptionId" | "stripePaymentIntentId",
    value: string
  ): Promise<RevokeKeyResult> {
    const eventRef = this.firestore.collection("stripe_webhook_events").doc(eventId);
    const keyQuery = this.firestore.collection("api_keys").where(field, "==", value).limit(1);

    return this.firestore.runTransaction(async (tx) => {
      const eventSnap = await tx.get(eventRef);
      if (eventSnap.exists) {
        return { status: "duplicate" } as const;
      }

      const querySnap = await tx.get(keyQuery);
      const doc = querySnap.docs[0];
      if (!doc) {
        return { status: "not_found" } as const;
      }

      const nowIso = new Date(this.nowFn()).toISOString();
      tx.update(doc.ref, {
        status: "revoked",
        updatedAtUtc: nowIso,
      });
      tx.set(eventRef, {
        eventId,
        action: `revoke_by_${field}`,
        keyHash: doc.id,
        processedAtUtc: nowIso,
      });

      return { status: "revoked", keyHash: doc.id } as const;
    });
  }

  async revokeBySubscription(input: {
    readonly eventId: string;
    readonly subscriptionId: string;
  }): Promise<RevokeKeyResult> {
    return this.revokeByField(input.eventId, "stripeSubscriptionId", input.subscriptionId);
  }

  async revokeByPaymentIntent(input: {
    readonly eventId: string;
    readonly paymentIntentId: string;
  }): Promise<RevokeKeyResult> {
    return this.revokeByField(input.eventId, "stripePaymentIntentId", input.paymentIntentId);
  }

  async consumeKeyCall(input: ConsumeKeyCallInput): Promise<ConsumeKeyCallResult> {
    assertPositiveInteger(input.costCalls, "costCalls");
    const trimmed = input.rawKey.trim();
    if (!RAW_KEY_PATTERN.test(trimmed)) {
      return { ok: false, reason: "Invalid API key format." };
    }

    const keyHash = hashApiKey(trimmed);
    const keyRef = this.firestore.collection("api_keys").doc(keyHash);

    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(keyRef);
      if (!snap.exists) {
        return { ok: false, reason: "API key not recognized." } as const;
      }
      const data = snap.data() as StoredApiKeyRecord;
      if (data.status !== "active") {
        return { ok: false, reason: "API key is revoked." } as const;
      }
      if (data.callsRemaining < input.costCalls) {
        return { ok: false, reason: "Insufficient API key call balance." } as const;
      }
      input.precheck?.();

      const nowIso = new Date(this.nowFn()).toISOString();
      const nextRemaining = data.callsRemaining - input.costCalls;
      tx.update(keyRef, {
        callsRemaining: nextRemaining,
        lastUsedAtUtc: nowIso,
        updatedAtUtc: nowIso,
      });

      return {
        ok: true,
        keyHash,
        keyPrefix: data.keyPrefix,
        tier: data.tier,
        callsRemaining: nextRemaining,
        settlementId: `ak_${keyHash.slice(0, 12)}_${randomUUID().slice(0, 8)}`,
      } as const;
    });
  }

  async revealCheckoutKeyOnce(sessionId: string): Promise<RevealCheckoutKeyResult> {
    const revealRef = this.firestore.collection("checkout_reveals").doc(sessionId);

    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(revealRef);
      if (!snap.exists) {
        return { status: "pending" } as const;
      }

      const data = snap.data() as StoredCheckoutRevealRecord;
      const nowMs = this.nowFn();

      if (data.revealedAtMs !== null) {
        return {
          status: "already_revealed",
          keyPrefix: data.keyPrefix,
          tier: data.tier,
          callsRemaining: data.callsRemaining,
        } as const;
      }

      if (nowMs > data.expiresAtMs) {
        if (data.oneTimeKey !== null || (data.encryptedKeyPayload ?? null) !== null) {
          tx.update(revealRef, { oneTimeKey: null, encryptedKeyPayload: null });
        }
        return {
          status: "expired",
          keyPrefix: data.keyPrefix,
          tier: data.tier,
        } as const;
      }

      const encryptedPayload = data.encryptedKeyPayload ?? null;
      if (encryptedPayload === null && data.oneTimeKey === null) {
        return {
          status: "already_revealed",
          keyPrefix: data.keyPrefix,
          tier: data.tier,
          callsRemaining: data.callsRemaining,
        } as const;
      }

      const apiKey =
        encryptedPayload !== null
          ? decryptClaimToken(encryptedPayload, sessionId, this.claimSecret)
          : data.oneTimeKey!;

      tx.update(revealRef, {
        oneTimeKey: null,
        encryptedKeyPayload: null,
        revealedAtMs: nowMs,
      });

      return {
        status: "revealed",
        apiKey,
        keyPrefix: data.keyPrefix,
        tier: data.tier,
        callsRemaining: data.callsRemaining,
        email: data.email,
      } as const;
    });
  }

  async lookupBillingAccountByApiKey(rawKey: string): Promise<BillingAccountLookupResult> {
    const trimmed = rawKey.trim();
    if (!RAW_KEY_PATTERN.test(trimmed)) {
      return { found: false };
    }
    const snap = await this.firestore.collection("api_keys").doc(hashApiKey(trimmed)).get();
    if (!snap.exists) {
      return { found: false };
    }
    const data = snap.data() as StoredApiKeyRecord;
    return {
      found: true,
      tier: data.tier,
      status: data.status,
      stripeCustomerId: data.stripeCustomerId,
      stripeSubscriptionId: data.stripeSubscriptionId,
      keyPrefix: data.keyPrefix,
    };
  }
}
