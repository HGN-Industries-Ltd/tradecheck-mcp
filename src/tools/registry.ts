import type { ZodType } from "zod";
import type { PackId } from "../config.js";

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{2,63}$/;

export class DuplicateToolError extends Error {
  constructor(toolName: string) {
    super(`Deterministic tool '${toolName}' is already registered.`);
    this.name = "DuplicateToolError";
  }
}

export class ToolNotFoundError extends Error {
  constructor(toolName: string) {
    super(`Deterministic tool '${toolName}' is not registered.`);
    this.name = "ToolNotFoundError";
  }
}

export class InvalidToolDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidToolDefinitionError";
  }
}

export interface ToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

const DEFAULT_ANNOTATIONS: ToolAnnotations = Object.freeze({
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
});

export interface ToolDefinition<TInput, TOutput> {
  readonly name: string;
  readonly description: string;
  readonly priceUsd: number;
  readonly packId?: PackId;
  readonly annotations?: ToolAnnotations;
  readonly inputSchema: ZodType<TInput>;
  execute(input: TInput): Promise<TOutput> | TOutput;
}

export interface ToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly priceUsd: number;
  readonly packId: PackId | "custom";
  readonly annotations: ToolAnnotations;
  readonly inputSchema: ZodType<unknown>;
}

export class DeterministicToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<unknown, unknown>>();

  register<TInput, TOutput>(tool: ToolDefinition<TInput, TOutput>): void {
    const key = tool.name.trim();
    if (!TOOL_NAME_PATTERN.test(key)) {
      throw new InvalidToolDefinitionError(
        `Tool name '${tool.name}' must match ${TOOL_NAME_PATTERN.source}.`
      );
    }
    if (tool.description.trim().length === 0) {
      throw new InvalidToolDefinitionError(`Tool '${key}' description must not be empty.`);
    }
    if (!Number.isFinite(tool.priceUsd) || tool.priceUsd <= 0) {
      throw new InvalidToolDefinitionError(
        `Tool '${key}' priceUsd must be a finite positive number.`
      );
    }
    if (this.tools.has(key)) {
      throw new DuplicateToolError(key);
    }
    const normalized: ToolDefinition<unknown, unknown> = {
      ...(tool as ToolDefinition<unknown, unknown>),
      name: key,
      annotations: tool.annotations ?? DEFAULT_ANNOTATIONS,
    };
    this.tools.set(key, normalized);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  getTool(name: string): ToolDefinition<unknown, unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolNotFoundError(name);
    }
    return tool;
  }

  getPriceUsd(name: string): number {
    return this.getTool(name).priceUsd;
  }

  async invoke(name: string, rawInput: unknown): Promise<unknown> {
    const tool = this.getTool(name);
    const parsed = tool.inputSchema.parse(rawInput);
    return await tool.execute(parsed);
  }

  listNames(): string[] {
    return Array.from(this.tools.keys()).sort();
  }

  listTools(): readonly ToolDescriptor[] {
    return Array.from(this.tools.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        priceUsd: tool.priceUsd,
        packId: tool.packId ?? "custom",
        annotations: tool.annotations ?? DEFAULT_ANNOTATIONS,
        inputSchema: tool.inputSchema,
      }));
  }
}
