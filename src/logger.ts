const SECRET_KEYS =
  /(password|passwd|secret|token|api[_-]?key|authorization|cookie|app_password)/i;

function scrub(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.length > 8 && /^(ya29\.|xox|sk-|ghp_|eyJ)/.test(value)) {
      return "[redacted]";
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.test(k) ? "[redacted]" : scrub(v);
    }
    return out;
  }
  return value;
}

export const log = {
  info(msg: string, meta?: unknown) {
    if (meta === undefined) console.log(`[info] ${msg}`);
    else console.log(`[info] ${msg}`, scrub(meta));
  },
  warn(msg: string, meta?: unknown) {
    if (meta === undefined) console.warn(`[warn] ${msg}`);
    else console.warn(`[warn] ${msg}`, scrub(meta));
  },
  error(msg: string, meta?: unknown) {
    if (meta === undefined) console.error(`[error] ${msg}`);
    else console.error(`[error] ${msg}`, scrub(meta));
  },
};
