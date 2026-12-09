// What this app has spent on the Claude API, worked out from the token counts
// each response reports. The API has no way to ask how much credit is left, so
// the listener enters the balance the Console shows and it is counted down here.
// It knows nothing of spending by anything else on the same account.

export interface TokenUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/** US dollars per million tokens: input, cache write (5 minutes), cache read, output. */
const PRICES: Record<string, [number, number, number, number]> = {
  'claude-opus-5-5': [4, 5, 0.2, 20],
  'claude-sonnet-5-5': [2, 2.5, 0.1, 10],
  // Prompts here are far below the 100,000 tokens where this model's higher tier starts.
  'claude-haiku-5-5': [0.1, 0.125, 0.01, 0.5],
};

/** `served` is the model that answered, which differs from `requested` after a fallback. */
export function costOf(requested: string, served: string, usage: TokenUsage): number {
  const price = PRICES[served] ?? PRICES[requested];
  if (!price) return 0;
  const [input, write, read, output] = price;
  return (
    ((usage.input_tokens ?? 0) * input +
      (usage.cache_creation_input_tokens ?? 0) * write +
      (usage.cache_read_input_tokens ?? 0) * read +
      (usage.output_tokens ?? 0) * output) /
    1_000_000
  );
}

export interface Spending {
  /** The balance the listener last entered, or null if they never did. */
  balance: number | null;
  /** Spent since that balance was entered. */
  sinceBalance: number;
  /** Spent on this device in all. */
  total: number;
}

const KEY = 'neurolive.usage.v1';

export function loadSpending(): Spending {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Spending> | null;
    if (saved) {
      return {
        balance: typeof saved.balance === 'number' ? saved.balance : null,
        sinceBalance: Number(saved.sinceBalance) || 0,
        total: Number(saved.total) || 0,
      };
    }
  } catch {
    // Unreadable: start from nothing.
  }
  return { balance: null, sinceBalance: 0, total: 0 };
}

export function saveSpending(spending: Spending): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(spending));
  } catch {
    // The figure is an estimate anyway.
  }
}

export function remaining(spending: Spending): number | null {
  return spending.balance === null ? null : Math.max(0, spending.balance - spending.sinceBalance);
}

export function dollars(amount: number): string {
  return `US$${amount.toFixed(amount < 10 ? 2 : 1)}`;
}
