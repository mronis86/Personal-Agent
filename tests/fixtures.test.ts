import { describe, expect, it } from "vitest";
import {
  createFixtureProvider,
  heuristicCleanup,
} from "../src/mail/fixtures.js";

describe("fixture mailbox", () => {
  it("lists sample gmail messages", async () => {
    const gmail = createFixtureProvider("gmail");
    const messages = (await gmail.listMessages({ limit: 10 })).messages;
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]?.mailbox).toBe("gmail");
  });

  it("suggests cleanup without mutating", async () => {
    const gmail = createFixtureProvider("gmail");
    const messages = (await gmail.listMessages({ limit: 30, scope: "all" }))
      .messages;
    const suggestions = heuristicCleanup(messages);
    expect(suggestions.length).toBe(messages.length);
    expect(suggestions.some((s) => s.action === "delete")).toBe(true);
    expect(suggestions.some((s) => s.action === "keep")).toBe(true);
  });

  it("exposes about thirty diverse fixtures", async () => {
    const gmail = createFixtureProvider("gmail");
    const messages = (await gmail.listMessages({ limit: 50, scope: "all" }))
      .messages;
    expect(messages.length).toBeGreaterThanOrEqual(28);
  });
});
