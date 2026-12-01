import { createHash } from "node:crypto";
import type { Firestore } from "@google-cloud/firestore";
import { Store } from "mppx/server";

const BIGINT_TAG = "__mppx_bigint__";

function hashStoreKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

function serializeValue(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) =>
    typeof val === "bigint" ? { [BIGINT_TAG]: val.toString() } : val
  );
}

function deserializeValue<T>(raw: string): T {
  return JSON.parse(raw, (_key, val: unknown) => {
    if (
      typeof val === "object" &&
      val !== null &&
      !Array.isArray(val) &&
      Object.keys(val).length === 1 &&
      typeof (val as Record<string, unknown>)[BIGINT_TAG] === "string"
    ) {
      return BigInt((val as Record<string, string>)[BIGINT_TAG]!);
    }
    return val;
  }) as T;
}

export function createFirestoreMppxStore(
  firestore: Firestore,
  collectionName = "mppx_store"
): Store.AtomicStore {
  const collection = firestore.collection(collectionName);

  return Store.from<Store.AtomicStore>({
    async get<key extends string>(key: key) {
      const snap = await collection.doc(hashStoreKey(key)).get();
      if (!snap.exists) {
        return null;
      }
      const raw = snap.get("valueJson");
      if (typeof raw !== "string") {
        return null;
      }
      return deserializeValue<Store.StoreItemMap[key]>(raw);
    },

    async put<key extends string>(key: key, value: Store.StoreItemMap[key]) {
      await collection.doc(hashStoreKey(key)).set({
        key,
        valueJson: serializeValue(value),
        updatedAtMs: Date.now(),
      });
    },

    async delete<key extends string>(key: key) {
      await collection.doc(hashStoreKey(key)).delete();
    },

    async update<key extends string, result>(
      key: key,
      fn: (current: Store.StoreItemMap[key] | null) => Store.Change<Store.StoreItemMap[key], result>
    ): Promise<result> {
      const docRef = collection.doc(hashStoreKey(key));
      return firestore.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const raw = snap.exists ? snap.get("valueJson") : null;
        const current =
          typeof raw === "string" ? deserializeValue<Store.StoreItemMap[key]>(raw) : null;
        const change = fn(current);
        if (change.op === "set") {
          tx.set(docRef, {
            key,
            valueJson: serializeValue(change.value),
            updatedAtMs: Date.now(),
          });
        } else if (change.op === "delete") {
          tx.delete(docRef);
        }
        return change.result;
      });
    },
  });
}
