import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CREDIT_PACK_INCLUDED_CALLS,
  FirestoreApiKeyStore,
  InMemoryApiKeyStore,
  PRO_MONTHLY_INCLUDED_CALLS,
  REVEAL_TTL_MS,
  toolCallCreditCost,
} from "../../src/payments/api_key_store.js";
import { SmtpWelcomeEmailSender } from "../../src/payments/key_email_sender.js";

function createFakeFirestore() {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();

  const getCol = (name: string): Map<string, Record<string, unknown>> => {
    let col = collections.get(name);
    if (!col) {
      col = new Map();
      collections.set(name, col);
    }
    return col;
  };

  const makeDocRef = (colName: string, id: string) => ({
    id,
    path: `${colName}/${id}`,
    _colName: colName,
    get: async () => {
      const data = getCol(colName).get(id);
      return {
        id,
        exists: data !== undefined,
        data: () => (data ? structuredClone(data) : undefined),
        get: (field: string) => data?.[field],
      };
    },
    set: async (data: Record<string, unknown>) => {
      getCol(colName).set(id, structuredClone(data));
    },
    delete: async () => {
      getCol(colName).delete(id);
    },
  });

  const makeQuery = (colName: string, field: string, value: unknown, maxLimit?: number) => ({
    _isQuery: true as const,
    _colName: colName,
    _field: field,
    _value: value,
    _limit: maxLimit,
    limit: (n: number) => makeQuery(colName, field, value, n),
  });

  const firestore = {
    collection: (colName: string) => ({
      doc: (id: string) => makeDocRef(colName, id),
      where: (field: string, _op: string, value: unknown) => makeQuery(colName, field, value),
    }),
    runTransaction: async <T>(
      fn: (tx: {
        get: (refOrQuery: unknown) => Promise<unknown>;
        set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => void;
        update: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => void;
        delete: (ref: ReturnType<typeof makeDocRef>) => void;
      }) => Promise<T>
    ): Promise<T> => {
      const tx = {
        get: async (refOrQuery: unknown) => {
          const target = refOrQuery as { _isQuery?: boolean; _colName: string };
          if (target._isQuery) {
            const q = target as ReturnType<typeof makeQuery>;
            const entries = Array.from(getCol(q._colName).entries()).filter(
              ([, doc]) => doc[q._field] === q._value
            );
            const sliced = q._limit !== undefined ? entries.slice(0, q._limit) : entries;
            const docs = sliced.map(([id, data]) => ({
              id,
              ref: makeDocRef(q._colName, id),
              exists: true,
              data: () => structuredClone(data),
            }));
            return { empty: docs.length === 0, docs };
          }
          const ref = refOrQuery as ReturnType<typeof makeDocRef>;
          return ref.get();
        },
        set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => {
          getCol(ref._colName).set(ref.id, structuredClone(data));
        },
        update: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => {
          const existing = getCol(ref._colName).get(ref.id);
          if (!existing) {
            throw new Error(`Document not found: ${ref.path}`);
          }
          getCol(ref._colName).set(ref.id, { ...existing, ...structuredClone(data) });
        },
        delete: (ref: ReturnType<typeof makeDocRef>) => {
          getCol(ref._colName).delete(ref.id);
        },
      };
      return fn(tx);
    },
  };

  return { firestore, collections };
}

describe("toolCallCreditCost & constants", () => {
  it("charges 1 call for single tools (< $0.50) and 10 calls for bulk tools (>= $0.50)", () => {
    expect(PRO_MONTHLY_INCLUDED_CALLS).toBe(1500);
    expect(CREDIT_PACK_INCLUDED_CALLS).toBe(250);
    expect(REVEAL_TTL_MS).toBe(15 * 60 * 1000);

    expect(toolCallCreditCost(0.03)).toBe(1);
    expect(toolCallCreditCost(0.05)).toBe(1);
    expect(toolCallCreditCost(0.49)).toBe(1);
    expect(toolCallCreditCost(0.5)).toBe(10);
    expect(toolCallCreditCost(0.75)).toBe(10);
    expect(toolCallCreditCost(1.0)).toBe(10);
  });
});

describe("InMemoryApiKeyStore", () => {
  it("provisions key atomically with idempotency, hashes key via SHA-256, and enforces one-time reveal lifecycle", async () => {
    let nowMs = 1_700_000_000_000;
    const store = new InMemoryApiKeyStore({ nowFn: () => nowMs });

    expect(await store.revealCheckoutKeyOnce("cs_test_unseen_123456")).toEqual({
      status: "pending",
    });

    const provisioned = await store.provisionFromCheckout({
      eventId: "evt_prov_1",
      sessionId: "cs_test_session_001",
      customerId: "cus_001",
      subscriptionId: "sub_001",
      email: "buyer@example.com",
      tier: "pro_monthly",
      callsToGrant: PRO_MONTHLY_INCLUDED_CALLS,
    });
    expect(provisioned.status).toBe("provisioned");
    if (provisioned.status !== "provisioned") {
      throw new Error("Expected provisioned status");
    }
    expect(provisioned.rawKey).toMatch(/^pmcp_live_[A-Za-z0-9_-]{43}$/);
    expect(provisioned.keyPrefix).toBe(provisioned.rawKey.slice(0, 16));
    expect(provisioned.keyHash).toBe(
      createHash("sha256").update(provisioned.rawKey, "utf8").digest("hex")
    );
    expect(provisioned.callsRemaining).toBe(1500);

    // Replay of same Stripe eventId is idempotent
    const duplicate = await store.provisionFromCheckout({
      eventId: "evt_prov_1",
      sessionId: "cs_test_session_001",
      tier: "pro_monthly",
      callsToGrant: PRO_MONTHLY_INCLUDED_CALLS,
    });
    expect(duplicate).toEqual({ status: "duplicate" });

    // First reveal returns the raw key once
    const firstReveal = await store.revealCheckoutKeyOnce("cs_test_session_001");
    expect(firstReveal).toEqual({
      status: "revealed",
      apiKey: provisioned.rawKey,
      keyPrefix: provisioned.keyPrefix,
      tier: "pro_monthly",
      callsRemaining: 1500,
      email: "buyer@example.com",
    });

    // Second reveal returns already_revealed without raw key
    const secondReveal = await store.revealCheckoutKeyOnce("cs_test_session_001");
    expect(secondReveal).toEqual({
      status: "already_revealed",
      keyPrefix: provisioned.keyPrefix,
      tier: "pro_monthly",
      callsRemaining: 1500,
    });
    expect("apiKey" in secondReveal).toBe(false);

    // Expiry path for an unrevealed checkout session
    const expiring = await store.provisionFromCheckout({
      eventId: "evt_prov_2",
      sessionId: "cs_test_session_002",
      paymentIntentId: "pi_002",
      tier: "credit_pack",
      callsToGrant: CREDIT_PACK_INCLUDED_CALLS,
    });
    expect(expiring.status).toBe("provisioned");
    if (expiring.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }
    nowMs += REVEAL_TTL_MS + 1;
    const expiredReveal = await store.revealCheckoutKeyOnce("cs_test_session_002");
    expect(expiredReveal).toEqual({
      status: "expired",
      keyPrefix: expiring.keyPrefix,
      tier: "credit_pack",
    });
    // Subsequent reveal after expiry remains expired and never exposes raw key
    expect(await store.revealCheckoutKeyOnce("cs_test_session_002")).toEqual({
      status: "expired",
      keyPrefix: expiring.keyPrefix,
      tier: "credit_pack",
    });
  });

  it("consumes credits atomically, rejects insufficient balance or bad keys, renews subscriptions, and revokes keys", async () => {
    const store = new InMemoryApiKeyStore();

    const subKey = await store.provisionFromCheckout({
      eventId: "evt_sub_create",
      sessionId: "cs_test_sub_001",
      subscriptionId: "sub_live_123",
      tier: "pro_monthly",
      callsToGrant: 12,
    });
    if (subKey.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }

    // Invalid key prefix rejected without leaking key
    expect(
      await store.consumeKeyCall({ rawKey: "wrong_prefix_1234567890", toolName: "tariff_lookup", costCalls: 1 })
    ).toEqual({ ok: false, reason: "Invalid API key format." });

    // Unknown valid-format key rejected
    expect(
      await store.consumeKeyCall({
        rawKey: "pmcp_live_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        toolName: "tariff_lookup",
        costCalls: 1,
      })
    ).toEqual({ ok: false, reason: "API key not recognized." });

    // Single tool call deducts 1
    const c1 = await store.consumeKeyCall({
      rawKey: subKey.rawKey,
      toolName: "tariff_lookup",
      costCalls: 1,
    });
    expect(c1.ok).toBe(true);
    if (!c1.ok) {
      throw new Error("Expected ok");
    }
    expect(c1.callsRemaining).toBe(11);
    expect(c1.settlementId).not.toContain(subKey.rawKey);

    // Bulk tool call deducts 10
    const c2 = await store.consumeKeyCall({
      rawKey: subKey.rawKey,
      toolName: "tariff_lookup_batch",
      costCalls: 10,
    });
    expect(c2.ok).toBe(true);
    if (!c2.ok) {
      throw new Error("Expected ok");
    }
    expect(c2.callsRemaining).toBe(1);

    // Insufficient balance for another bulk call (needs 10, has 1)
    const insufficient = await store.consumeKeyCall({
      rawKey: subKey.rawKey,
      toolName: "tariff_lookup_batch",
      costCalls: 10,
    });
    expect(insufficient).toEqual({ ok: false, reason: "Insufficient API key call balance." });

    // Subscription renewal resets balance and is idempotent on eventId
    const renewed = await store.renewSubscriptionQuota({
      eventId: "evt_inv_paid_1",
      subscriptionId: "sub_live_123",
      callsToGrant: PRO_MONTHLY_INCLUDED_CALLS,
    });
    expect(renewed).toEqual({
      status: "renewed",
      keyHash: subKey.keyHash,
      callsRemaining: 1500,
    });
    expect(
      await store.renewSubscriptionQuota({
        eventId: "evt_inv_paid_1",
        subscriptionId: "sub_live_123",
        callsToGrant: PRO_MONTHLY_INCLUDED_CALLS,
      })
    ).toEqual({ status: "duplicate" });
    expect(
      await store.renewSubscriptionQuota({
        eventId: "evt_inv_paid_unknown",
        subscriptionId: "sub_missing",
        callsToGrant: PRO_MONTHLY_INCLUDED_CALLS,
      })
    ).toEqual({ status: "not_found" });

    // Revoke by subscription blocks further calls and is idempotent
    const revokedSub = await store.revokeBySubscription({
      eventId: "evt_sub_del_1",
      subscriptionId: "sub_live_123",
    });
    expect(revokedSub).toEqual({ status: "revoked", keyHash: subKey.keyHash });
    expect(
      await store.revokeBySubscription({
        eventId: "evt_sub_del_1",
        subscriptionId: "sub_live_123",
      })
    ).toEqual({ status: "duplicate" });
    expect(
      await store.consumeKeyCall({ rawKey: subKey.rawKey, toolName: "tariff_lookup", costCalls: 1 })
    ).toEqual({ ok: false, reason: "API key is revoked." });

    // Credit pack revoke by payment intent
    const packKey = await store.provisionFromCheckout({
      eventId: "evt_pack_1",
      sessionId: "cs_test_pack_001",
      paymentIntentId: "pi_pack_999",
      tier: "credit_pack",
      callsToGrant: 250,
    });
    if (packKey.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }
    const revokedPi = await store.revokeByPaymentIntent({
      eventId: "evt_refund_1",
      paymentIntentId: "pi_pack_999",
    });
    expect(revokedPi).toEqual({ status: "revoked", keyHash: packKey.keyHash });
    expect(
      await store.revokeByPaymentIntent({
        eventId: "evt_refund_1",
        paymentIntentId: "pi_pack_999",
      })
    ).toEqual({ status: "duplicate" });
    expect(
      await store.consumeKeyCall({ rawKey: packKey.rawKey, toolName: "tariff_lookup", costCalls: 1 })
    ).toEqual({ ok: false, reason: "API key is revoked." });
  });
});

describe("FirestoreApiKeyStore", () => {
  it("stores only SHA-256 hash in api_keys (never rawKey) and runs atomic transactions across all operations", async () => {
    const { firestore, collections } = createFakeFirestore();
    let nowMs = 1_700_000_000_000;
    const store = new FirestoreApiKeyStore({
      firestore: firestore as never,
      nowFn: () => nowMs,
    });

    const prov = await store.provisionFromCheckout({
      eventId: "evt_fs_1",
      sessionId: "cs_live_fs_001",
      customerId: "cus_fs_1",
      subscriptionId: "sub_fs_1",
      paymentIntentId: "pi_fs_1",
      email: "ops@example.com",
      tier: "pro_monthly",
      callsToGrant: 1500,
    });
    if (prov.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }

    // Raw key MUST NOT be stored anywhere inside api_keys collection
    const apiKeyDoc = collections.get("api_keys")?.get(prov.keyHash);
    expect(apiKeyDoc).toBeDefined();
    expect(JSON.stringify(apiKeyDoc)).not.toContain(prov.rawKey);
    expect(apiKeyDoc?.["keyPrefix"]).toBe(prov.keyPrefix);

    // Reveal clears oneTimeKey in checkout_reveals
    const reveal1 = await store.revealCheckoutKeyOnce("cs_live_fs_001");
    expect(reveal1.status).toBe("revealed");
    const revealDoc = collections.get("checkout_reveals")?.get("cs_live_fs_001");
    expect(revealDoc?.["oneTimeKey"]).toBeNull();
    expect(revealDoc?.["revealedAtMs"]).toBe(nowMs);

    // Consume decrements balance
    const consumed = await store.consumeKeyCall({
      rawKey: prov.rawKey,
      toolName: "tariff_lookup",
      costCalls: 1,
    });
    expect(consumed.ok).toBe(true);
    if (consumed.ok) {
      expect(consumed.callsRemaining).toBe(1499);
    }

    // Renew resets balance
    const renewed = await store.renewSubscriptionQuota({
      eventId: "evt_fs_renew",
      subscriptionId: "sub_fs_1",
      callsToGrant: 1500,
    });
    expect(renewed).toEqual({ status: "renewed", keyHash: prov.keyHash, callsRemaining: 1500 });

    // Revoke marks revoked
    const revoked = await store.revokeBySubscription({
      eventId: "evt_fs_revoke",
      subscriptionId: "sub_fs_1",
    });
    expect(revoked).toEqual({ status: "revoked", keyHash: prov.keyHash });
    expect(
      await store.consumeKeyCall({ rawKey: prov.rawKey, toolName: "tariff_lookup", costCalls: 1 })
    ).toEqual({ ok: false, reason: "API key is revoked." });

    // Lookup billing account for Billing Portal session creation
    expect(await store.lookupBillingAccountByApiKey("bad_key")).toEqual({ found: false });
    expect(
      await store.lookupBillingAccountByApiKey("pmcp_live_MissingKey1234567890abcdef")
    ).toEqual({ found: false });
    expect(await store.lookupBillingAccountByApiKey(prov.rawKey)).toEqual({
      found: true,
      tier: "pro_monthly",
      status: "revoked",
      stripeCustomerId: "cus_fs_1",
      stripeSubscriptionId: "sub_fs_1",
      keyPrefix: prov.keyPrefix,
    });
  });
});

describe("SmtpWelcomeEmailSender", () => {
  it("sends plain-text welcome email containing API key, balance, and Claude/Cursor MCP Bearer config", async () => {
    const sendMail = vi.fn(async () => ({ messageId: "msg_1" }));
    const sender = new SmtpWelcomeEmailSender({
      host: "smtp.example.com",
      port: 587,
      username: "user@example.com",
      password: "super_secret_smtp_password",
      fromEmail: "noreply@paidmcp.dev",
      transporter: { sendMail } as never,
    });

    await sender.sendApiKeyEmail({
      toEmail: "buyer@example.com",
      apiKey: "pmcp_live_TestKeyValue1234567890abcdef123456",
      tier: "pro_monthly",
      callsRemaining: 1500,
      mcpUrl: "https://api.paidmcp.dev/mcp",
    });

    expect(sendMail).toHaveBeenCalledTimes(1);
    const callArg = sendMail.mock.calls[0]?.[0] as {
      from: string;
      to: string;
      subject: string;
      text: string;
    };
    expect(callArg.from).toBe("noreply@paidmcp.dev");
    expect(callArg.to).toBe("buyer@example.com");
    expect(callArg.subject).toContain("Tariffbench MCP");
    expect(callArg.text).toContain("Tariffbench MCP");
    expect(callArg.text).toContain('"tariffbench"');
    expect(callArg.text).toContain("pmcp_live_TestKeyValue1234567890abcdef123456");
    expect(callArg.text).toContain("1,500");
    expect(callArg.text).toContain("https://api.paidmcp.dev/mcp");
    expect(callArg.text).toContain("Authorization");
    expect(callArg.text).toContain("Bearer pmcp_live_TestKeyValue1234567890abcdef123456");
    expect(callArg.text).not.toContain("super_secret_smtp_password");
  });
});
