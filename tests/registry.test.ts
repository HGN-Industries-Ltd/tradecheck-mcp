import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DeterministicToolRegistry,
  DuplicateToolError,
  InvalidToolDefinitionError,
  ToolNotFoundError,
} from "../src/tools/registry.js";

describe("DeterministicToolRegistry extended contracts", () => {
  it("lists tools sorted deterministically with packId, priceUsd, and read-only annotations", () => {
    const registry = new DeterministicToolRegistry();
    registry.register({
      name: "zeta_tool",
      description: "Zeta deterministic tool",
      priceUsd: 0.06,
      packId: "planning",
      inputSchema: z.object({ v: z.number() }).strict(),
      execute: ({ v }) => ({ doubled: v * 2 }),
    });
    registry.register({
      name: "alpha_tool",
      description: "Alpha deterministic tool",
      priceUsd: 0.03,
      packId: "tariff",
      inputSchema: z.object({ s: z.string() }).strict(),
      execute: ({ s }) => ({ upper: s.toUpperCase() }),
    });

    expect(registry.listNames()).toEqual(["alpha_tool", "zeta_tool"]);
    expect(registry.has("alpha_tool")).toBe(true);
    expect(registry.has("missing_tool")).toBe(false);
    expect(registry.getPriceUsd("alpha_tool")).toBe(0.03);
    expect(registry.getTool("zeta_tool").packId).toBe("planning");

    const listed = registry.listTools();
    expect(listed.map((item) => item.name)).toEqual(["alpha_tool", "zeta_tool"]);
    expect(listed[0]?.title).toBe("Alpha Tool");
    expect(listed[0]?.annotations).toEqual({
      title: "Alpha Tool",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("rejects invalid names, empty descriptions, empty titles, non-positive prices, and duplicates", () => {
    const registry = new DeterministicToolRegistry();
    const schema = z.object({}).strict();

    expect(() =>
      registry.register({
        name: "Invalid-Name",
        description: "desc",
        priceUsd: 0.03,
        inputSchema: schema,
        execute: () => ({}),
      })
    ).toThrow(InvalidToolDefinitionError);

    expect(() =>
      registry.register({
        name: "valid_tool",
        title: "   ",
        description: "desc",
        priceUsd: 0.03,
        inputSchema: schema,
        execute: () => ({}),
      })
    ).toThrow(InvalidToolDefinitionError);

    expect(() =>
      registry.register({
        name: "valid_tool",
        description: "   ",
        priceUsd: 0.03,
        inputSchema: schema,
        execute: () => ({}),
      })
    ).toThrow(InvalidToolDefinitionError);

    expect(() =>
      registry.register({
        name: "valid_tool",
        description: "Zero price not allowed",
        priceUsd: 0,
        inputSchema: schema,
        execute: () => ({}),
      })
    ).toThrow(InvalidToolDefinitionError);

    registry.register({
      name: "valid_tool",
      description: "Valid tool",
      priceUsd: 0.03,
      inputSchema: schema,
      execute: () => ({ ok: true }),
    });

    expect(() =>
      registry.register({
        name: "valid_tool",
        description: "Duplicate",
        priceUsd: 0.03,
        inputSchema: schema,
        execute: () => ({}),
      })
    ).toThrow(DuplicateToolError);

    expect(() => registry.getPriceUsd("missing_tool")).toThrow(ToolNotFoundError);
  });
});
