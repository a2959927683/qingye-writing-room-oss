export function accountKey(key: string, userId?: string): string {
  return userId ? `qingye-user:${encodeURIComponent(userId)}:${key}` : key;
}

export const SESSION_CHANGE_KEY = "qingye-session-change";

export function announceSessionChange(): void {
  try {
    localStorage.setItem(SESSION_CHANGE_KEY, crypto.getRandomValues(new Uint32Array(2)).join("-"));
  } catch {

  }
}
