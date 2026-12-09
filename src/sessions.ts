// Each talk is kept as its own session in the browser's storage: a small index
// of what exists, and one entry per session holding its captions and cards.

export interface SessionMeta {
  id: string;
  title: string;
  at: number;
  /** Captions in it, for the list. */
  count: number;
  /** Spent on Claude API calls in it, in US dollars. */
  cost?: number;
}

export interface SessionIndex {
  current: string;
  list: SessionMeta[];
}

const INDEX_KEY = 'neurolive.sessions.v1';
/** Where the single session of earlier versions was kept. */
const LEGACY_KEY = 'neurolive.session.v1';
const entryKey = (id: string): string => `neurolive.session.${id}`;

export function newSessionId(): string {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** A session's name is the first line of what the listener said it is about. */
export function titleFrom(context: string): string {
  const line = context.trim().split('\n')[0]?.trim() ?? '';
  return line.length > 48 ? `${line.slice(0, 47)}…` : line;
}

export function loadIndex(): SessionIndex | null {
  try {
    const saved = JSON.parse(localStorage.getItem(INDEX_KEY) ?? 'null') as SessionIndex | null;
    if (saved && typeof saved.current === 'string' && Array.isArray(saved.list)) return saved;
  } catch {
    // Unreadable: treated as no sessions.
  }
  return null;
}

export function readEntry(id: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(entryKey(id)) ?? 'null');
  } catch {
    return null;
  }
}

/** The session an earlier version left behind, removed once read. */
export function takeLegacy(): unknown {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(LEGACY_KEY) ?? 'null');
    localStorage.removeItem(LEGACY_KEY);
    return saved;
  } catch {
    return null;
  }
}

/** False when the browser refused, which in practice means storage is full. */
export function writeEntry(id: string, data: unknown, index: SessionIndex): boolean {
  try {
    localStorage.setItem(entryKey(id), JSON.stringify(data));
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
    return true;
  } catch {
    return false;
  }
}

export function removeEntry(id: string, index: SessionIndex): void {
  try {
    localStorage.removeItem(entryKey(id));
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    // Nothing to remove.
  }
}
