import type { AppConfig } from "../config.js";
import { createFixtureProvider } from "./fixtures.js";
import { createGmailImapProvider } from "./gmail-imap.js";
import { createOutlookWebProvider } from "./outlook-web.js";
import type { MailboxId, MailboxProvider } from "./types.js";

export type MailServices = {
  gmail: MailboxProvider;
  outlook: MailboxProvider | null;
  get: (id: MailboxId) => MailboxProvider;
  listAvailable: () => MailboxProvider[];
};

export function createMailServices(config: AppConfig): MailServices {
  const gmail =
    config.MAIL_MODE === "fixture"
      ? createFixtureProvider("gmail")
      : createGmailImapProvider(config);

  const outlook =
    config.MAIL_MODE === "fixture"
      ? createFixtureProvider("outlook-web")
      : config.OUTLOOK_ENABLED
        ? createOutlookWebProvider(config)
        : null;

  return {
    gmail,
    outlook,
    get(id) {
      if (id === "gmail") return gmail;
      if (!outlook) {
        throw new Error(
          "outlook-web is not available (enable OUTLOOK_ENABLED or use MAIL_MODE=fixture).",
        );
      }
      return outlook;
    },
    listAvailable() {
      return outlook ? [gmail, outlook] : [gmail];
    },
  };
}

export type * from "./types.js";
