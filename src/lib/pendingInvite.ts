// An invitation token survives sign-in and sign-up (which may return to /app) in localStorage.
const KEY = 'vensaos.pendingInvite';
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function storePendingInvite(token: string): boolean {
  if (!TOKEN.test(token)) return false;
  try { localStorage.setItem(KEY, token); } catch { return false; }
  return true;
}

export function readPendingInvite(): string | null {
  try {
    const token = localStorage.getItem(KEY);
    return token && TOKEN.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function clearPendingInvite(): void {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}
