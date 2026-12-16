import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createMailServices } from "../src/mail/index.js";
import { createHeuristicLlm } from "../src/llm/client.js";
import { createTriageTools } from "../src/agent/triage.js";
import { startDigestScheduler } from "../src/digest/scheduler.js";
import { createMailActions } from "../src/mail/actions.js";
import { createAppServer } from "../src/server/app.js";

async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return addr.port;
}

describe("static UI assets", () => {
  it("serves two-column CSS and cache-busts app.js/css", async () => {
    const css = readFileSync(join(process.cwd(), "public/styles.css"), "utf8");
    expect(css).toMatch(
      /\.kanban(?:-two)?\s*,\s*\.kanban(?:-two)?\s*\{[^}]*grid-template-columns:\s*repeat\(\s*2\s*,\s*minmax\(0,\s*1fr\)\)/s,
    );
    expect(css).not.toMatch(/grid-template-columns:\s*repeat\(\s*[356]\s*,/);
    expect(css).toMatch(/\.sender-group/);
    expect(css).toMatch(/\.kanban(?:-two)?\[hidden\][^}]*display:\s*none\s*!important/s);
    expect(css).toMatch(/\.sender-board\[hidden\][^}]*display:\s*none\s*!important/s);
    const htmlSrc = readFileSync(join(process.cwd(), "public/index.html"), "utf8");
    expect(htmlSrc).toMatch(/data-board-view="sender"/);
    expect(htmlSrc).toMatch(/id="board-sender"/);
    expect(htmlSrc).toMatch(/mail-fetch-limit/);
    expect(htmlSrc).toMatch(/value="200"/);

    const dataDir = mkdtempSync(join(tmpdir(), "pa-static-"));
    const config = loadConfig({
      AUTH_TOKEN: "test-token-1234",
      MAIL_MODE: "fixture",
      DATA_DIR: dataDir,
      DIGEST_ENABLED: "false",
    } as NodeJS.ProcessEnv);
    const mail = createMailServices(config);
    const triage = createTriageTools(mail, config, createHeuristicLlm());
    const digest = startDigestScheduler(config, triage);
    const actions = createMailActions(config, mail);
    const server = createAppServer({ config, mail, triage, digest, actions });
    const port = await listen(server);

    try {
      const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("cache-control")).toMatch(/no-cache/i);
      const html = await htmlRes.text();
      expect(html).toMatch(/\/styles\.css\?v=\d+/);
      expect(html).toMatch(/\/app\.js\?v=\d+/);

      const cssMatch = html.match(/\/styles\.css\?v=(\d+)/);
      const jsMatch = html.match(/\/app\.js\?v=(\d+)/);
      expect(cssMatch?.[1]).toBeTruthy();
      expect(jsMatch?.[1]).toBeTruthy();

      const cssRes = await fetch(
        `http://127.0.0.1:${port}/styles.css?v=${cssMatch![1]}`,
      );
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("cache-control")).toMatch(/no-cache/i);
      expect(cssRes.headers.get("etag")).toBeTruthy();
      const cssBody = await cssRes.text();
      expect(cssBody).toContain("repeat(2, minmax(0, 1fr))");

      const jsRes = await fetch(
        `http://127.0.0.1:${port}/app.js?v=${jsMatch![1]}`,
      );
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("cache-control")).toMatch(/no-cache/i);
      expect(jsRes.headers.get("etag")).toBeTruthy();

      const etag = cssRes.headers.get("etag");
      const revalidate = await fetch(`http://127.0.0.1:${port}/styles.css`, {
        headers: { "if-none-match": etag! },
      });
      expect(revalidate.status).toBe(304);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
