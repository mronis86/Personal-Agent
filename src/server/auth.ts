import type { IncomingMessage } from "node:http";

export function extractToken(req: IncomingMessage, url: URL): string | null {
  const header = req.headers.authorization;
  if (header?.toLowerCase().startsWith("bearer ")) {
    return header.slice(7).trim();
  }
  const cookie = req.headers.cookie || "";
  const match = /(?:^|;\s*)pa_token=([^;]+)/.exec(cookie);
  if (match) return decodeURIComponent(match[1]);
  const q = url.searchParams.get("token");
  return q;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}
