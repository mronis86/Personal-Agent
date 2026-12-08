import { describe, expect, it } from "vitest";
import { runTool, type ToolDefinition } from "../src/agent/tools.js";

describe("tool effects", () => {
  it("allows read tools", async () => {
    const tool: ToolDefinition = {
      name: "list_inbox",
      description: "read",
      effect: "read",
      needsApproval: false,
      async execute() {
        return { ok: true, effect: "read", data: { n: 1 } };
      },
    };
    const res = await runTool(tool, {});
    expect(res.ok).toBe(true);
  });

  it("blocks write tools without approval", async () => {
    const tool: ToolDefinition = {
      name: "send_message",
      description: "write",
      effect: "write",
      needsApproval: true,
      async execute() {
        return { ok: true, effect: "write" };
      },
    };
    const res = await runTool(tool, {}, { approved: false });
    expect(res.ok).toBe(false);
    expect(res.needsApproval).toBe(true);
  });
});
