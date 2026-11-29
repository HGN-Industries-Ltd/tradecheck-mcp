import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  FatalUpstreamHttpError,
  UpstreamTimeoutError,
  strictFetchJson,
} from "../../src/http/strict_fetch.js";

const SimpleSchema = z.object({ ok: z.boolean() }).strict();

describe("strictFetchJson", () => {
  it("rejects any non-zero maxRetries configuration immediately", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(
      strictFetchJson("https://example.com/api", { maxRetries: 1, fetchImpl: fetchMock }, SimpleSchema)
    ).rejects.toThrow(/HTTP_MAX_RETRIES must be 0/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("halts immediately with zero retries on 400, 401, 403, and 500 statuses", async () => {
    for (const status of [400, 401, 403, 500]) {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(`err_${status}`, { status }));
      await expect(
        strictFetchJson(
          "https://example.com/api",
          { method: "POST", body: "{}", fetchImpl: fetchMock },
          SimpleSchema
        )
      ).rejects.toThrow(FatalUpstreamHttpError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("validates successful JSON response strictly and wraps timeout aborts", async () => {
    const okMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const result = await strictFetchJson(
      "https://example.com/ok",
      { fetchImpl: okMock },
      SimpleSchema
    );
    expect(result).toEqual({ ok: true });

    const badSchemaMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ ok: "not-bool" }), { status: 200 }));
    await expect(
      strictFetchJson("https://example.com/bad", { fetchImpl: badSchemaMock }, SimpleSchema)
    ).rejects.toThrow();

    const timeoutMock = vi.fn<typeof fetch>().mockRejectedValue(
      Object.assign(new Error("timed out"), { name: "TimeoutError" })
    );
    await expect(
      strictFetchJson("https://example.com/slow", { fetchImpl: timeoutMock, timeoutMs: 50 }, SimpleSchema)
    ).rejects.toThrow(UpstreamTimeoutError);
  });
});
