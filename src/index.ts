import { loadConfig, publicConfig } from "./config.js";
import { createMailServices } from "./mail/index.js";
import { createLlmClient } from "./llm/client.js";
import { createTriageTools } from "./agent/triage.js";
import { startDigestScheduler } from "./digest/scheduler.js";
import { createAppServer } from "./server/app.js";
import { log } from "./logger.js";

async function main() {
  const config = loadConfig();
  const mail = createMailServices(config);
  const llm = createLlmClient(config);
  const triage = createTriageTools(mail, config, llm);
  const digest = startDigestScheduler(config, triage);
  const server = createAppServer({ config, mail, triage, digest });

  server.listen(config.PORT, "0.0.0.0", () => {
    log.info("personal-agent listening", {
      ...publicConfig(config),
      note: "Browser stays off until an Outlook run; mail is processed in small batches.",
    });
  });

  const shutdown = () => {
    log.info("shutting down");
    digest.stop();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  log.error("fatal", { error: String(err) });
  process.exit(1);
});
