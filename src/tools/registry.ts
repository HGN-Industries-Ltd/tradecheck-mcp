import type { ZodType } from "zod";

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

export interface ToolDefinition<TInput, TOutput> {
  readonly name: string;
  readonly description: string;
  readonly priceUsd: number;
  readonly inputSchema: ZodType<TInput>;
  execute(input: TInput): Promise<TOutput> | TOutput;
}

export class DeterministicToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<unknown, unknown>>();

  register<TInput, TOutput>(tool: ToolDefinition<TInput, TOutput>): void {
    const key = tool.name.trim();
    if (!key) {
      throw new Error("Tool name must not be empty.");
    }
    if (this.tools.has(key)) {
      throw new DuplicateToolError(key);
    }
    if (tool.priceUsd < 0) {
      throw new Error(`Tool '${key}' priceUsd must be non-negative.`);
    }
    this.tools.set(key, tool as ToolDefinition<unknown, unknown>);
  }

  async invoke(name: string, rawInput: unknown): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolNotFoundError(name);
    }
    const parsed = tool.inputSchema.parse(rawInput);
    return await tool.execute(parsed);
  }

  listNames(): string[] {
    return Array.from(this.tools.keys());
  }
}
