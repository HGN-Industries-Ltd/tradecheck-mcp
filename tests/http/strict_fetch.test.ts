import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  FatalUpstreamHttpError,
  MAX_UPSTREAM_RESPONSE_BYTES,
  UpstreamResponseTooLargeError,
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

  it("blocks HTTP redirects via redirect:'error' on RequestInit and rejects live 307 redirects", async () => {
    let observedRedirect: RequestRedirect | undefined;
    const captureMock = vi.fn<typeof fetch>(async (_input, init) => {
      observedRedirect = init?.redirect;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    await strictFetchJson("https://example.com/ok", { fetchImpl: captureMock }, SimpleSchema);
    expect(observedRedirect).toBe("error");

    const targetHit = vi.fn();
    const server = createServer((req, res) => {
      if (req.url === "/start") {
        res.statusCode = 307;
        res.setHeader("Location", "/target");
        res.end();
        return;
      }
      targetHit();
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      await expect(
        strictFetchJson(
          `http://127.0.0.1:${port}/start`,
          { method: "POST", body: JSON.stringify({ secret: "do_not_forward" }) },
          SimpleSchema
        )
      ).rejects.toThrow();
      expect(targetHit).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("caps upstream response bodies at MAX_UPSTREAM_RESPONSE_BYTES before JSON.parse or error formatting", async () => {
    const oversizedJson = JSON.stringify({ ok: true, pad: "x".repeat(MAX_UPSTREAM_RESPONSE_BYTES + 1024) });
    const okHugeMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(oversizedJson, { status: 200 }));
    await expect(
      strictFetchJson("https://example.com/huge", { fetchImpl: okHugeMock }, SimpleSchema)
    ).rejects.toThrow(UpstreamResponseTooLargeError);

    const errHugeMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("e".repeat(MAX_UPSTREAM_RESPONSE_BYTES + 1024), { status: 500 }));
    await expect(
      strictFetchJson("https://example.com/huge-err", { fetchImpl: errHugeMock }, SimpleSchema)
    ).rejects.toThrow(UpstreamResponseTooLargeError);
  });

  it("propagates caller AbortSignal combined with timeout and skips fetch if already aborted", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("client_disconnected"));
    const neverCalled = vi.fn<typeof fetch>();
    await expect(
      strictFetchJson(
        "https://example.com/aborted",
        { fetchImpl: neverCalled, signal: preAborted.signal },
        SimpleSchema
      )
    ).rejects.toThrow(/client_disconnected/);
    expect(neverCalled).not.toHaveBeenCalled();

    const liveController = new AbortController();
    let seenSignalAborted = false;
    const slowMock = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            seenSignalAborted = true;
            reject(init.signal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        })
    );

    const pending = strictFetchJson(
      "https://example.com/disconnect",
      { fetchImpl: slowMock, timeoutMs: 5_000, signal: liveController.signal },
      SimpleSchema
    );
    liveController.abort(new Error("client_reset"));
    await expect(pending).rejects.toThrow(/client_reset/);
    expect(seenSignalAborted).toBe(true);
  });
});
