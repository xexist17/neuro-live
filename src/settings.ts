export type ModelId = 'claude-opus-5-5' | 'claude-sonnet-5-5' | 'claude-haiku-5-5';

export const MODELS: { id: ModelId; label: string }[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5（最準，較慢較貴）' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5（折衷）' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5（最快，最便宜）' },
];

export const SOURCE_LANGS: { code: string; label: string }[] = [
  { code: 'en', label: '英文' },
  { code: 'ja', label: '日文' },
  { code: 'ko', label: '韓文' },
  { code: 'auto', label: '自動偵測' },
];

export type Engine = 'soniox' | 'browser' | 'local';

export interface Settings {
  /** Which speech recognizer listens: the Soniox service, or the one built into the browser. */
  engine: Engine;
  sonioxKey: string;
  anthropicKey: string;
  model: ModelId;
  sourceLang: string;
  /** Talk title, abstract, speaker — anything that tells the models what this session is about. */
  talkContext: string;
  /** Extra vocabulary for this talk, one per line. */
  customTerms: string;
  /** Who is reading, so term cards skip what they already know. */
  listener: string;
  autoCards: boolean;
  /** Write running notes of what the speaker covered, every minute or two. */
  autoNotes: boolean;
  /** Have Claude work out each talk's vocabulary from its description before listening. */
  autoPrep: boolean;
  /**
   * How long captions wait when the speaker does not pause (browser recognizers):
   * `full` waits for more text, which makes misheard words easier to work out;
   * `fast` captions sooner and revises once the following words are in.
   */
  pace: 'full' | 'fast';
  /** Stop calling Claude once this many US dollars have been spent in all; null for no limit. */
  spendLimit: number | null;
  showOriginal: boolean;
  fontScale: number;
}

export const DEFAULT_LISTENER =
  '神經外科住院醫師。基礎解剖、常見疾病與常規術式不用解釋；需要解釋的是較新的臨床試驗名稱、分級或評分量表、新器械與新技術、縮寫，以及神外以外領域（放射腫瘤、分子病理、統計方法等）的名詞。';

const DEFAULTS: Settings = {
  engine: 'soniox',
  sonioxKey: '',
  anthropicKey: '',
  model: 'claude-opus-5-5',
  sourceLang: 'en',
  talkContext: '',
  customTerms: '',
  listener: DEFAULT_LISTENER,
  autoCards: true,
  autoNotes: true,
  autoPrep: true,
  pace: 'full',
  spendLimit: 70,
  showOriginal: true,
  fontScale: 1,
};

const KEY = 'neurolive.settings.v1';

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULTS };
    const saved = JSON.parse(raw) as Partial<Settings>;
    const merged = { ...DEFAULTS, ...saved };
    if (!MODELS.some((m) => m.id === merged.model)) merged.model = DEFAULTS.model;
    if (merged.engine !== 'browser' && merged.engine !== 'local') merged.engine = 'soniox';
    if (merged.pace !== 'fast') merged.pace = 'full';
    if (merged.spendLimit !== null && !(typeof merged.spendLimit === 'number' && merged.spendLimit >= 0)) {
      merged.spendLimit = DEFAULTS.spendLimit;
    }
    return merged;
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // Private browsing or full storage: settings just won't persist.
  }
}
