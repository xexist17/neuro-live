import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_TERMS, parseTerms } from './glossary';
import type { ModelId, Settings } from './settings';
import { costOf } from './usage';

type StreamParams = Parameters<Anthropic['beta']['messages']['stream']>[0];

export interface TermCard {
  term: string;
  zh: string;
  note: string;
}

export interface Turn {
  source: string;
  translation: string;
}

/** What was worked out about a talk from its description, before it started. */
export interface Prep {
  /** The description this was prepared from, to tell when it has gone stale. */
  context: string;
  /** Specialist vocabulary the speaker is likely to use, most likely first. */
  terms: string[];
  /** How a talk like this usually runs. */
  outline: string;
}

export class RefusalError extends Error {
  constructor(readonly category: string | null = null) {
    super(category ? `模型拒絕處理這段內容（分類：${category}）` : '模型拒絕處理這段內容');
  }
}

/** Tried in this order, after the chosen one, when a model declines a request. */
const ALL_MODELS: ModelId[] = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];

/**
 * Per-model request settings, tuned for captions that must appear quickly.
 * Opus 5.5 and Sonnet 5.5 can decline a request on a safety classifier; the
 * server-side fallback re-runs a declined request on another model within the
 * same call. Haiku 5.5 has no server-side fallback. Thinking is left on for
 * all of them at low effort: with it off, the model does its working-out in
 * the reply, and that would land in the middle of a caption.
 */
function tuning(model: ModelId): Partial<StreamParams> {
  if (model === 'claude-haiku-5-5') {
    return { output_config: { effort: 'low' } };
  }
  return {
    output_config: { effort: 'low' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  };
}

function sessionNotes(settings: Settings, prep: Prep | null): string {
  const parts: string[] = [];
  if (settings.talkContext.trim()) {
    parts.push(`About this session (provided by the listener):\n${settings.talkContext.trim()}`);
  }
  const terms = parseTerms(settings.customTerms);
  if (terms.length) {
    parts.push(`Terms the listener expects to come up, spelled correctly:\n${terms.join(', ')}`);
  }
  if (prep?.terms.length) {
    parts.push(
      `Vocabulary prepared for this particular talk from its description, before it started. These are the terms most likely to be behind a misheard word in this session, so check a puzzling phrase against them first. They are a prediction, not a record of what was said:\n${prep.terms.join(', ')}`,
    );
  }
  if (prep?.outline) {
    parts.push(
      `How a talk on this subject usually runs, also prepared beforehand. Use it to work out where the speaker is and what is likely to come next when the recording is unclear. The speaker may depart from it, and what they actually say always takes precedence:\n${prep.outline}`,
    );
  }
  return parts.length ? `\n\n${parts.join('\n\n')}` : '';
}

const SITUATION = `You work inside an app that a neurosurgeon from Taiwan uses on an iPad while sitting in a medical conference or a hands-on surgical workshop. A speech recognizer transcribes the speaker in real time. The listener follows spoken English with effort, and uses the app to keep up with what is being said.

The transcript comes from speech recognition, and the recognizer does badly with specialist vocabulary and accented speakers. A term it does not know comes out as everyday words that sound similar: "peak a" for PICA, "simpson great" for Simpson grade, "cow a say triangle" for Kawase triangle, "mackerel cave" for Meckel's cave, "GST" for GSPN. So when a phrase makes no sense coming from a surgeon describing an operation, assume it is a misheard term and work out what was said. Use three things together: how the words sound, the anatomy and the step of the procedure the speaker is in the middle of, and the vocabulary list below. Then work from what the speaker meant, not from the recognizer's words.

The listener has asked for your best reading of unclear stretches, not for gaps. When the sound of the words gives you nothing to go on, infer what the speaker most likely said from the sentences around it and from how this operation is normally done and taught, and write that. Anything you supply from context in this way is marked, so the listener can tell it from what the recording actually carried; each task below says how. Treat a stretch as not heard only when the context supports no particular reading at all.

Write Traditional Chinese the way clinicians in Taiwan's hospitals actually speak and read: Chinese sentences with the medical and technical terms left in English. Anatomy, diseases, procedures, devices, drugs, grading scales, trial names, abbreviations and eponyms stay in English ("MMA embolization", "Spetzler-Martin grade III", "gross total resection", "EVD", "5-ALA"), because that is how the listener knows them; a Chinese rendering would be slower to read. Everything else is translated into natural Chinese. Numbers, units, percentages, doses and p-values are carried over exactly.`;

const VOCABULARY = `Vocabulary that comes up at these meetings, correctly spelled. It is a reference for recognising misheard terms, not a record of what was said:
${DEFAULT_TERMS.join(', ')}`;

const TRANSLATE_TASK = `Your job here is live captions. You receive one short segment of the transcript at a time and your translation appears on screen a second or two later, while the speaker keeps talking. The listener only glances at it, so it has to be readable at once: concise spoken Chinese, without the speaker's filler words and false starts. Concise means no padding, not fewer facts: every step, structure, direction, number and warning the speaker gives stays in the caption.

Segments are cut at pauses and sentence ends, so one may begin or end mid-sentence. Translate what is there. Earlier segments are given as context: for terminology and pronouns, and for working out a misheard word in the current segment from where the speaker is in the operation. Do not repeat or summarise them, and do not complete an unfinished sentence.

The listener sees the recognizer's raw text in small print under your caption, so nothing is lost when you depart from it. The marks that keep the caption honest:
- A misheard term you have reconstructed and are confident of needs no mark.
- A reconstruction you are not sure of, and anything you inferred from context because the words themselves were unusable, gets (?) directly after it, as in "dura propria(?)" or "往 petrous apex 方向磨(?)". Keep an inference as short as the gap it fills.
- 〔聽不清〕 is the last resort, for a stretch where even the context suggests nothing. It should be rare.
Never copy the recognizer's nonsense words into the caption; leftover English in a caption should only ever be real terminology.

Sometimes a segment comes back for a second look, with what the speaker said next added under it. That happens when your first caption left a (?) or a 〔聽不清〕, or when the segment was cut off in mid-sentence: what follows often settles what a word was, and how the sentence turns out. Write the caption for the current segment again in full, resolving what the later speech makes clear and keeping the marks on what it does not. Translate only the current segment, not what came next.

Reply with the caption text for the current segment and nothing else: no quotation marks, labels or notes, and no remarks about the recognizer's words. Whatever you write is shown on screen as the caption. If the segment is only filler or noise, reply with "…".`;

const CARDS_TASK = `Your job here is term cards. Beside the captions the app shows short cards for things in the talk that this listener may not know, or may not have caught. You are given the newest stretch of transcript and the list of terms that already have a card.

Pick at most three terms from the new transcript that are worth a card for this listener, and often none: an empty list is the right answer whenever nothing in the passage would make them stop and wonder. Never repeat a term that already has a card.

For each card: "term" is the term in English as it should be spelled (correcting the recognizer if needed); "zh" is its Chinese name or a gloss of a few characters; "note" is one sentence in Traditional Chinese, 40 characters at most, saying what it is and why it matters at this point in the talk. Make a card only for a term you are confident the speaker said; a garbled stretch you cannot reconstruct gets no card.`;

const RECAP_TASK = `Your job here is a recap. The listener lost the thread for a moment and tapped "what did I miss". You are given the recent transcript. Tell them, in three to five short bullet points, what the speaker has been saying, in the order it was said, ending with the point the speaker is on now. Where the transcript is garbled, give your best reading from context and put (?) after it. Start each bullet with "• " on its own line. Reply with the bullets only.`;

const NOTES_TASK = `Your job here is running notes. Every minute or two the app hands you the newest stretch of transcript, with the notes you wrote for the stretch before it, and shows what you write in a panel beside the captions. Single captions suffer from recognition errors; over a longer stretch the speaker's point usually survives them, and these notes are how the listener keeps hold of it.

Write one to three short bullets saying what the speaker covered in the new stretch: the step being performed, the landmarks and structures named, the pitfall being warned about, any numbers. Each bullet is one line that can be taken in at a glance. Do not restate the previous notes. Where the transcript is garbled, give your best reading from context and put (?) after it. Start each bullet with "• " on its own line and reply with the bullets only. If the stretch has nothing of substance (housekeeping, audience chatter, or only garbled text), reply with "…".`;

const EXPLAIN_TASK = `Your job here is to explain one passage. The listener tapped a caption they did not fully follow. You are given that passage and the transcript around it. In two to four sentences, explain what the speaker means: the clinical point being made and any background needed to follow it. Do not simply translate it again, since they have already read the translation. Reply with the explanation only.`;

const PREP_TASK = `Your job here is preparation, before the talk starts. The listener has typed in what the coming session is about; it is given below. Think through what a speaker giving this talk to an audience of neurosurgeons would actually say, and write down two things the app will use while listening.

"terms": the specialist vocabulary the speaker is likely to use, 60 to 120 entries, the most likely first. The list is handed to the speech recognizer so that it expects these words, and is used afterwards to match misheard words against. Cover what belongs to this subject: the anatomy and landmarks met along the route of the operation or relevant to the disease, the approach with its steps and variants, instruments, devices and materials, classifications and grading scales, named trials and studies, eponyms, the surgeons whose names are attached to the techniques, complications, and any names in the description itself. Write each term as it is spoken and as a paper would spell it, five words at most, with no explanation. When speakers use both an abbreviation and the full name, give both as separate entries. Leave out everyday medical words that any recognizer knows ("tumor", "artery", "patient"); a term earns its place by being something a general-purpose recognizer would get wrong. A term from the vocabulary list above belongs here too when it is central to this talk, because this list is given priority.

"outline": four to eight short lines in English on how a talk like this usually runs: the order of the steps of the operation or of the argument, the landmarks met at each step, the pitfalls speakers warn about, the figures usually quoted. It is used later to infer what was said where the recording is unclear, so be specific, and keep to what is standard teaching rather than inventing data. When the description covers a whole programme rather than one talk, cover its range. When it is too thin to support an outline, say only what can be said.`;

const PREP_SCHEMA = {
  type: 'object',
  properties: {
    terms: { type: 'array', items: { type: 'string' } },
    outline: { type: 'string' },
  },
  required: ['terms', 'outline'],
  additionalProperties: false,
};

/** More than the recognizers and the prompt can make use of is not kept. */
const PREP_TERMS_MAX = 150;

const CARDS_SCHEMA = {
  type: 'object',
  properties: {
    cards: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          term: { type: 'string' },
          zh: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['term', 'zh', 'note'],
        additionalProperties: false,
      },
    },
  },
  required: ['cards'],
  additionalProperties: false,
};

/** The key itself is the problem, so retrying with it is pointless. */
export function isKeyProblem(err: unknown): boolean {
  return err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError;
}

/** The account has no credit left, or hit the spending limit it set. */
export function isOutOfCredit(err: unknown): boolean {
  if (!(err instanceof Anthropic.APIError)) return false;
  return err.status === 402 || /credit balance|usage limits/i.test(err.message);
}

export function describeLlmError(err: unknown): string {
  if (err instanceof RefusalError) return err.message;
  if (isOutOfCredit(err)) return 'Claude 的額度用完了，請到 Console 的 Billing 頁面儲值';
  if (err instanceof Anthropic.AuthenticationError) return 'Claude API key 無效';
  if (err instanceof Anthropic.PermissionDeniedError) return 'Claude API key 沒有使用這個模型的權限';
  if (err instanceof Anthropic.RateLimitError) return 'Claude 請求太頻繁，稍後再試';
  if (err instanceof Anthropic.APIConnectionError) return '連不上 Claude（網路問題）';
  if (err instanceof Anthropic.APIError) return `Claude 錯誤 ${err.status ?? ''}`.trim();
  return err instanceof Error ? err.message : String(err);
}

interface RunOptions {
  onText?: (soFar: string) => void;
  signal?: AbortSignal;
  schema?: Record<string, unknown>;
  /** Worth thinking over, and nobody is waiting on it word by word. */
  unhurried?: boolean;
}

export class Llm {
  private readonly client: Anthropic;
  private readonly settings: Settings;
  private notes: string;
  private readonly listener: string;

  /** Called with what each request cost, in US dollars. */
  onCost: (usd: number) => void = () => {};
  /** Called when requests move to another model because the chosen one keeps declining. */
  onSwitch: (from: ModelId, to: ModelId) => void = () => {};

  /** The model requests go to first: the chosen one, until it keeps declining. */
  private working: ModelId;
  private declined = 0;

  constructor(settings: Settings, baseURL?: string) {
    // The key belongs to the person using this page on their own device and is
    // sent only to the Claude API, which is what this option acknowledges.
    this.client = new Anthropic({
      apiKey: settings.anthropicKey.trim(),
      dangerouslyAllowBrowser: true,
      maxRetries: 1,
      timeout: 45_000,
      ...(baseURL ? { baseURL } : {}),
    });
    this.working = settings.model;
    this.settings = settings;
    this.notes = sessionNotes(settings, null);
    this.listener = settings.listener.trim();
  }

  /**
   * A model's safety classifier sometimes declines an ordinary surgical
   * passage. The request is then put to the other models in turn, and if the
   * chosen model declines twice running the rest of the session goes straight
   * to the one that answered.
   */
  private async run(task: string, user: string, maxTokens: number, extra: RunOptions = {}): Promise<string> {
    const first = this.working;
    let refusal: RefusalError | null = null;
    for (const model of [first, ...ALL_MODELS.filter((m) => m !== first)]) {
      try {
        const text = await this.attempt(model, task, user, maxTokens, extra);
        if (model === first) {
          this.declined = 0;
        } else if (this.working === first && ++this.declined >= 2) {
          this.working = model;
          this.declined = 0;
          this.onSwitch(first, model);
        }
        return text;
      } catch (err) {
        if (!(err instanceof RefusalError)) throw err;
        refusal ??= err;
      }
    }
    throw refusal ?? new RefusalError();
  }

  private async attempt(model: ModelId, task: string, user: string, maxTokens: number, extra: RunOptions): Promise<string> {
    const base = tuning(model);
    const effort = extra.unhurried && model !== 'claude-haiku-5-5' ? { effort: 'medium' as const } : {};
    const stream = this.client.beta.messages.stream(
      {
        model,
        max_tokens: maxTokens,
        // Identical for every call of the same kind in a session, so it can be cached.
        system: [
          { type: 'text', text: `${SITUATION}\n\n${VOCABULARY}\n\n${task}${this.notes}`, cache_control: { type: 'ephemeral' } },
        ],
        messages: [{ role: 'user', content: user }],
        ...base,
        output_config: {
          ...base.output_config,
          ...effort,
          ...(extra.schema ? { format: { type: 'json_schema' as const, schema: extra.schema } } : {}),
        },
      },
      { signal: extra.signal },
    );
    if (extra.onText) {
      const onText = extra.onText;
      stream.on('text', (_delta, snapshot) => onText(snapshot));
    }
    const message = await stream.finalMessage();
    this.onCost(costOf(model, message.model, message.usage));
    if (message.stop_reason === 'refusal') {
      const details = (message as { stop_details?: { category?: string | null } | null }).stop_details;
      throw new RefusalError(details?.category ?? null);
    }
    return message.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('')
      .trim();
  }

  /** Makes every later request carry what was prepared for this talk. */
  usePrep(prep: Prep | null): void {
    this.notes = sessionNotes(this.settings, prep);
  }

  /** Works out, from the talk's description, the vocabulary to expect and how the talk will run. */
  async prepare(context: string, signal?: AbortSignal): Promise<Prep> {
    const text = await this.run(PREP_TASK, `<talk_description>\n${context}\n</talk_description>`, 12000, {
      schema: PREP_SCHEMA,
      unhurried: true,
      signal,
    });
    const parsed = JSON.parse(text) as { terms?: unknown; outline?: unknown };
    const terms = Array.isArray(parsed.terms) ? parsed.terms.filter((t): t is string => typeof t === 'string') : [];
    return {
      context,
      terms: parseTerms(terms.join('\n')).slice(0, PREP_TERMS_MAX),
      outline: typeof parsed.outline === 'string' ? parsed.outline.trim() : '',
    };
  }

  /** Translate one caption segment; `onText` receives the translation as it streams. */
  translate(
    segment: string,
    previous: Turn[],
    onText: (soFar: string) => void,
    following = '',
  ): Promise<string> {
    const context = previous.length
      ? `<earlier_segments>\n${previous
          .map((t) => `${t.source}${t.translation ? `\n→ ${t.translation}` : ''}`)
          .join('\n\n')}\n</earlier_segments>\n\n`
      : '';
    const next = following ? `\n\n<what_came_next>\n${following}\n</what_came_next>` : '';
    return this.run(TRANSLATE_TASK, `${context}<current_segment>\n${segment}\n</current_segment>${next}`, 4096, {
      onText,
    });
  }

  async cards(newTranscript: string, earlier: string, existing: string[]): Promise<TermCard[]> {
    const task = `${CARDS_TASK}\n\nThe listener: ${this.listener}`;
    const user = [
      earlier ? `<earlier_transcript>\n${earlier}\n</earlier_transcript>` : '',
      `<new_transcript>\n${newTranscript}\n</new_transcript>`,
      `<terms_with_cards>\n${existing.join(', ') || '(none yet)'}\n</terms_with_cards>`,
    ]
      .filter(Boolean)
      .join('\n\n');
    const text = await this.run(task, user, 4096, { schema: CARDS_SCHEMA });
    try {
      const parsed = JSON.parse(text) as { cards?: TermCard[] };
      return (parsed.cards ?? []).filter((c) => c && typeof c.term === 'string' && c.term.trim());
    } catch {
      return [];
    }
  }

  recap(transcript: string, onText: (soFar: string) => void): Promise<string> {
    return this.run(RECAP_TASK, `<recent_transcript>\n${transcript}\n</recent_transcript>`, 8000, { onText });
  }

  runningNotes(newTranscript: string, previousNotes: string, onText: (soFar: string) => void): Promise<string> {
    const before = previousNotes ? `<previous_notes>\n${previousNotes}\n</previous_notes>\n\n` : '';
    return this.run(NOTES_TASK, `${before}<new_transcript>\n${newTranscript}\n</new_transcript>`, 4096, { onText });
  }

  explain(passage: string, around: string, onText: (soFar: string) => void): Promise<string> {
    return this.run(
      EXPLAIN_TASK,
      `<surrounding_transcript>\n${around}\n</surrounding_transcript>\n\n<passage>\n${passage}\n</passage>`,
      4096,
      { onText },
    );
  }
}
