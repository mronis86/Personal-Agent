/**
 * Tool effect model for v1 and later phases.
 * v1 only registers read tools. Write tools must set needsApproval=true.
 */

export type ToolEffect = "read" | "write";

export type ToolResult = {
  ok: boolean;
  effect: ToolEffect;
  data?: unknown;
  error?: string;
  needsApproval?: boolean;
  approved?: boolean;
};

export type ToolContext = {
  /** When true, write tools may run. v1 never sets this. */
  approved?: boolean;
};

export type ToolDefinition<I = unknown> = {
  name: string;
  description: string;
  effect: ToolEffect;
  needsApproval: boolean;
  execute: (input: I, ctx: ToolContext) => Promise<ToolResult>;
};

export async function runTool<I>(
  tool: ToolDefinition<I>,
  input: I,
  ctx: ToolContext = {},
): Promise<ToolResult> {
  if (tool.effect === "write") {
    if (!tool.needsApproval) {
      return {
        ok: false,
        effect: "write",
        error: "Write tools must declare needsApproval: true.",
      };
    }
    if (!ctx.approved) {
      return {
        ok: false,
        effect: "write",
        needsApproval: true,
        approved: false,
        error:
          "Write action blocked. Explicit approval is required (not available in v1).",
      };
    }
  }
  return tool.execute(input, ctx);
}

/** Placeholder write tools for the roadmap — not registered in v1. */
export const futureWriteToolNames = [
  "draft_reply",
  "send_message",
  "archive_message",
  "label_message",
  "delete_message",
  "book_flight",
] as const;
