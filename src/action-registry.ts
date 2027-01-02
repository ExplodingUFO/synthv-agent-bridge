import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { BridgeError } from "./errors.js";
import type { LocalAction } from "./local-actions.js";
import type { BridgeAction } from "./protocol.js";
import { contextExpansionForAction } from "./v3-command-policy.js";

type ActionName =
  | BridgeAction
  | LocalAction
  | "bridge_status"
  | "sidebar_status";
type Args = Record<string, unknown>;

export const sharedContentOptions = z.object({
  sharedGroupPolicy: z.enum(["reject", "allowAllReferences"]).optional(),
  expectedReferenceCount: z.number().int().positive().optional(),
});

interface ActionMetadata {
  readonly title: string;
  readonly description: string;
  readonly annotations: ToolAnnotations;
}

export interface LocalCommandOptions {
  readonly phraseTrial?: import("./loop/phrase-mcp.js").PhraseDriver;
  readonly trial?: import("./diction/trial.js").TrialDriver;
  readonly preview: boolean;
  readonly signal: AbortSignal;
}

export interface ActionDefinition extends ActionMetadata {
  readonly inputSchema: z.ZodType;
  readonly invoke: (
    args: Args,
    options?: LocalCommandOptions,
  ) => Promise<unknown>;
}

export type ActionToolDefinitions = ReadonlyMap<string, ActionDefinition>;

/** Internal actions never enter the MCP SDK's public tool registry. */
export class ActionRegistry {
  private readonly actions = new Map<string, ActionDefinition>();

  get definitions(): ActionToolDefinitions {
    return this.actions;
  }

  define<S extends z.ZodType<Args>>(
    name: ActionName,
    config: ActionMetadata & { inputSchema: S },
    handler: (
      args: z.output<S>,
      options?: LocalCommandOptions,
    ) => Promise<unknown>,
  ): void {
    if (this.actions.has(name)) {
      throw new Error(`Duplicate SynthV action: ${name}`);
    }
    const shared = contextExpansionForAction(name)?.sharedGroupContent;
    this.actions.set(name, {
      ...config,
      invoke: async (args, options) => {
        const input = parse(name, config.inputSchema, args);
        if (shared)
          Object.assign(input, parse(name, sharedContentOptions, args));
        return handler(input, options);
      },
    });
  }
}

function parse<S extends z.ZodType>(
  action: string,
  schema: S,
  args: Args,
): z.output<S> {
  const result = schema.safeParse(args);
  if (!result.success) {
    throw new BridgeError(
      `Invalid arguments for ${action}`,
      "INVALID_ARGUMENT",
      {
        action,
        issues: result.error.issues.map(({ code, path, message }) => ({
          code,
          path,
          message,
        })),
      },
    );
  }
  return result.data;
}
