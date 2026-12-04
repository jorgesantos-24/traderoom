/** Invite code from a /convite/<code> link, kept until the visitor signs up (30 days at most). */
const KEY = 'traderoom:invite';
const TTL_MS = 30 * 24 * 3600 * 1000;

export function saveInviteCode(code: string): void {
  const clean = code.trim().toUpperCase();
  if (!/^[A-Z0-9]{4,32}$/.test(clean)) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ code: clean, at: Date.now() }));
  } catch {
    /* private mode: the link just won't count */
  }
}

export function readInviteCode(): string | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { code?: unknown; at?: unknown };
    if (typeof v.code !== 'string' || typeof v.at !== 'number' || Date.now() - v.at > TTL_MS) return null;
    return v.code;
  } catch {
    return null;
  }
}

export function clearInviteCode(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
}

/** "/convite/AB12CD34" → "AB12CD34"; null for any other path. */
export function inviteCodeFromPath(pathname: string): string | null {
  const m = /^\/convite\/([A-Za-z0-9]{4,32})\/?$/.exec(pathname);
  return m ? (m[1] as string) : null;
}
