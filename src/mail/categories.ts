import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config.js";
import type {
  BoardColumn,
  BuiltinBoardCategory,
  CategoryModel,
} from "./types.js";

export const BUILTIN_BOARD_CATEGORIES: BuiltinBoardCategory[] = [
  "Personal",
  "Receipts",
  "Updates",
  "Other",
  "Delete",
];

export const DEFAULT_COLUMNS: BoardColumn[] = [
  {
    id: "Personal",
    name: "Important / Personal",
    description:
      "People and actionable mail that needs a reply or decision. Not marketing.",
    order: 0,
    builtin: true,
  },
  {
    id: "Receipts",
    name: "Receipts",
    description:
      "Orders, invoices, and purchase confirmations worth keeping for records.",
    order: 1,
    builtin: true,
  },
  {
    id: "Updates",
    name: "Updates-ish",
    description:
      "Status mail — shipping, school, statements — useful but not a conversation.",
    order: 2,
    builtin: true,
  },
  {
    id: "Other",
    name: "Other",
    description:
      "Everything else that isn’t clearly personal, a receipt, or junk.",
    order: 3,
    builtin: true,
  },
  {
    id: "Delete",
    name: "Suggested delete",
    description:
      "Clear junk/marketing candidates for Trash (recoverable ~30 days). Never expunged.",
    order: 4,
    builtin: true,
  },
];

type StoreFile = {
  version: 2;
  columns: BoardColumn[];
};

function slugify(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-|-$/g, "");
}

function normalizeColumns(raw: BoardColumn[]): BoardColumn[] {
  const byId = new Map<string, BoardColumn>();
  for (const col of raw) {
    if (!col?.id) continue;
    byId.set(col.id, {
      ...col,
      name: col.name?.trim() || col.id,
      description: col.description?.trim() || "",
      order: Number.isFinite(col.order) ? col.order : byId.size,
      hidden: Boolean(col.hidden),
      builtin: Boolean(col.builtin) ||
        (BUILTIN_BOARD_CATEGORIES as string[]).includes(col.id),
      keywords: col.keywords || [],
    });
  }
  // Ensure every builtin exists (re-add if user deleted the row).
  for (const def of DEFAULT_COLUMNS) {
    if (!byId.has(def.id)) byId.set(def.id, { ...def });
  }
  return [...byId.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

/**
 * Persistent board column model in `/data/state/custom-categories.json`.
 * Built-ins can be renamed/hidden/reordered; custom columns can be added.
 */
export function createCategoryStore(config: AppConfig) {
  const path = join(config.stateDir, "custom-categories.json");

  function read(): StoreFile {
    if (!existsSync(path)) {
      return { version: 2, columns: DEFAULT_COLUMNS.map((c) => ({ ...c })) };
    }
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as {
        version?: number;
        columns?: BoardColumn[];
        custom?: BoardColumn[];
      };
      // Migrate v1 { custom: [...] } → v2 columns list.
      if (parsed?.version === 2 && Array.isArray(parsed.columns)) {
        return { version: 2, columns: normalizeColumns(parsed.columns) };
      }
      const custom = Array.isArray(parsed?.custom) ? parsed.custom : [];
      const merged = [
        ...DEFAULT_COLUMNS.map((c) => ({ ...c })),
        ...custom.map((c, i) => ({
          ...c,
          id: slugify(c.id || c.name || `custom-${i}`),
          builtin: false,
          order: DEFAULT_COLUMNS.length + i,
          description: c.description || "",
        })),
      ];
      return { version: 2, columns: normalizeColumns(merged) };
    } catch {
      return { version: 2, columns: DEFAULT_COLUMNS.map((c) => ({ ...c })) };
    }
  }

  function write(store: StoreFile) {
    writeFileSync(
      path,
      JSON.stringify(
        { version: 2, columns: normalizeColumns(store.columns) },
        null,
        2,
      ),
      "utf8",
    );
  }

  function getModel(): CategoryModel {
    const columns = read().columns;
    return {
      columns,
      visible: columns.filter((c) => !c.hidden),
      builtinIds: [...BUILTIN_BOARD_CATEGORIES],
    };
  }

  function listCustom(): BoardColumn[] {
    return read().columns.filter((c) => !c.builtin);
  }

  function saveColumns(columns: BoardColumn[]): CategoryModel {
    write({ version: 2, columns: normalizeColumns(columns) });
    return getModel();
  }

  function upsertCustom(
    input: Omit<BoardColumn, "createdAt" | "order" | "builtin"> & {
      createdAt?: string;
      order?: number;
    },
  ): BoardColumn {
    const store = read();
    const id = slugify(input.id);
    if (!id) throw new Error("column id required");
    if ((BUILTIN_BOARD_CATEGORIES as string[]).includes(id)) {
      // Allow updating builtin name/description/hidden/order via upsert.
      const existing = store.columns.find((c) => c.id === id);
      const next: BoardColumn = {
        ...(existing || DEFAULT_COLUMNS.find((c) => c.id === id)!),
        name: input.name?.trim() || existing?.name || id,
        description:
          input.description?.trim() || existing?.description || "",
        hidden: input.hidden ?? existing?.hidden ?? false,
        order: input.order ?? existing?.order ?? 0,
        keywords: input.keywords ?? existing?.keywords ?? [],
        builtin: true,
      };
      store.columns = normalizeColumns([
        ...store.columns.filter((c) => c.id !== id),
        next,
      ]);
      write(store);
      return next;
    }
    const existing = store.columns.find((c) => c.id === id);
    const next: BoardColumn = {
      id,
      name: input.name.trim() || id,
      description: input.description?.trim() || "",
      hidden: Boolean(input.hidden),
      order:
        input.order ??
        existing?.order ??
        Math.max(0, ...store.columns.map((c) => c.order)) + 1,
      builtin: false,
      keywords: input.keywords?.map((k) => k.trim()).filter(Boolean) || [],
      createdAt:
        existing?.createdAt || input.createdAt || new Date().toISOString(),
    };
    store.columns = normalizeColumns([
      ...store.columns.filter((c) => c.id !== id),
      next,
    ]);
    write(store);
    return next;
  }

  function removeCustom(id: string): boolean {
    if ((BUILTIN_BOARD_CATEGORIES as string[]).includes(id)) {
      // Builtins cannot be removed — hide instead.
      const store = read();
      const col = store.columns.find((c) => c.id === id);
      if (!col) return false;
      col.hidden = true;
      write(store);
      return true;
    }
    const store = read();
    const before = store.columns.length;
    store.columns = store.columns.filter((c) => c.id !== id);
    write(store);
    return store.columns.length < before;
  }

  /** Text for LLM prompts / heuristic rules. */
  function promptBlock(): string {
    const cols = getModel().visible;
    return cols
      .map(
        (c) =>
          `- ${c.name} (id:${c.id}): ${c.description || "(no description)"}${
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
    saveColumns,
    promptBlock,
    defaults: DEFAULT_COLUMNS,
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

const GMAIL_TAB_SET = new Set<import("./types.js").GmailTab>([
  "Primary",
  "Promotions",
  "Social",
  "Updates",
  "Forums",
]);

/**
 * Normalize an explicit multi-select tab list (Sender Search).
 * Returns [] when empty/invalid so callers fall back to scope.
 */
export function normalizeRequestedGmailTabs(
  tabs: unknown,
): import("./types.js").GmailTab[] {
  if (!Array.isArray(tabs) || tabs.length === 0) return [];
  const wanted = new Set<import("./types.js").GmailTab>();
  for (const raw of tabs) {
    const t = String(raw || "").trim();
    // User shorthand: Marketing = Promotions
    const mapped =
      t.toLowerCase() === "marketing"
        ? "Promotions"
        : (t as import("./types.js").GmailTab);
    if (GMAIL_TAB_SET.has(mapped)) wanted.add(mapped);
  }
  // Stable Gmail order
  return (["Primary", "Promotions", "Social", "Updates", "Forums"] as const)
    .filter((t) => wanted.has(t));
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
