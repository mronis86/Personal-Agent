import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config.js";
import type {
  BuiltinBoardCategory,
  CategoryModel,
  CustomCategory,
} from "./types.js";

export const BUILTIN_BOARD_CATEGORIES: BuiltinBoardCategory[] = [
  "Personal",
  "Receipts",
  "Updates",
  "Other",
  "Delete",
];

type StoreFile = {
  version: 1;
  custom: CustomCategory[];
};

/**
 * Persistent category model. Built-ins are fixed; custom categories live in
 * `/data/state/custom-categories.json` for future UI + prompt/rules use.
 */
export function createCategoryStore(config: AppConfig) {
  const path = join(config.stateDir, "custom-categories.json");

  function read(): StoreFile {
    if (!existsSync(path)) return { version: 1, custom: [] };
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as StoreFile;
      if (!parsed || !Array.isArray(parsed.custom)) {
        return { version: 1, custom: [] };
      }
      return { version: 1, custom: parsed.custom };
    } catch {
      return { version: 1, custom: [] };
    }
  }

  function write(store: StoreFile) {
    writeFileSync(path, JSON.stringify(store, null, 2), "utf8");
  }

  function getModel(): CategoryModel {
    return {
      builtin: [...BUILTIN_BOARD_CATEGORIES],
      custom: read().custom,
    };
  }

  function listCustom(): CustomCategory[] {
    return read().custom;
  }

  function upsertCustom(
    input: Omit<CustomCategory, "createdAt"> & { createdAt?: string },
  ): CustomCategory {
    const store = read();
    const id = input.id
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-|-$/g, "");
    if (!id) throw new Error("custom category id required");
    if ((BUILTIN_BOARD_CATEGORIES as string[]).includes(id)) {
      throw new Error(`"${id}" is a built-in category`);
    }
    const existing = store.custom.find((c) => c.id === id);
    const next: CustomCategory = {
      id,
      name: input.name.trim() || id,
      description: input.description?.trim() || undefined,
      keywords: input.keywords?.map((k) => k.trim()).filter(Boolean) || [],
      createdAt: existing?.createdAt || input.createdAt || new Date().toISOString(),
    };
    store.custom = [...store.custom.filter((c) => c.id !== id), next];
    write(store);
    return next;
  }

  function removeCustom(id: string): boolean {
    const store = read();
    const before = store.custom.length;
    store.custom = store.custom.filter((c) => c.id !== id);
    write(store);
    return store.custom.length < before;
  }

  /** Text for LLM prompts / heuristic rules. */
  function promptBlock(): string {
    const custom = listCustom();
    if (!custom.length) return "- No custom categories yet.";
    return custom
      .map(
        (c) =>
          `- ${c.name} (id:${c.id})${
            c.description ? `: ${c.description}` : ""
          }${
            c.keywords?.length ? ` [keywords: ${c.keywords.join(", ")}]` : ""
          }`,
      )
      .join("\n");
  }

  return {
    getModel,
    listCustom,
    upsertCustom,
    removeCustom,
    promptBlock,
  };
}

export type CategoryStore = ReturnType<typeof createCategoryStore>;

export function scopeToTab(
  scope: string | undefined,
): import("./types.js").GmailTab | "all" {
  switch ((scope || "primary").toLowerCase()) {
    case "promotions":
      return "Promotions";
    case "social":
      return "Social";
    case "updates":
      return "Updates";
    case "forums":
      return "Forums";
    case "all":
      return "all";
    case "primary":
    default:
      return "Primary";
  }
}

export function tabToGmrawCategory(tab: import("./types.js").GmailTab): string {
  switch (tab) {
    case "Primary":
      return "category:primary";
    case "Promotions":
      return "category:promotions";
    case "Social":
      return "category:social";
    case "Updates":
      return "category:updates";
    case "Forums":
      return "category:forums";
  }
}
