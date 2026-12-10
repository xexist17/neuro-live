import type { RecordingState } from '@soniox/client';
import { LectureMic } from './audio';
import {
  COMMIT_AT,
  COMMIT_AT_FAST,
  browserSttAvailable,
  browserSttLog,
  localSttMissing,
  localSttSupported,
  localSttTakesTerms,
  prepareLocalStt,
  startBrowserStt,
} from './browser-stt';
import { DEFAULT_TERMS, parseTerms } from './glossary';
import { runDemo } from './demo';
import { Llm, describeLlmError, isKeyProblem, isOutOfCredit, type Prep, type Turn } from './llm';
import { BRISK, PATIENT, PATIENT_FAST, Segmenter } from './segmenter';
import {
  loadIndex,
  newSessionId,
  readEntry,
  removeEntry,
  takeLegacy,
  titleFrom,
  writeEntry,
  type SessionIndex,
  type SessionMeta,
} from './sessions';
import { MODELS, SOURCE_LANGS, loadSettings, saveSettings, type Engine, type ModelId, type Settings } from './settings';
import { dollars, loadSpending, remaining, saveSpending, type Spending } from './usage';
import { describeSttError, startStt, type SttEvents, type SttRun } from './stt';

declare const __DEV__: boolean;

// Test builds can point the two services at local stand-ins. Release builds
// ignore these, so a crafted link cannot redirect the API keys.
const query = new URLSearchParams(location.search);
const DEV_STT = __DEV__ ? query.get('stt') ?? undefined : undefined;
const DEV_LLM = __DEV__ ? query.get('llm') ?? undefined : undefined;

// ---------------------------------------------------------------- data

interface Seg {
  id: number;
  at: number;
  source: string;
  translation: string;
  /** `plain` = shown in the source language only, because nothing is translating this run. */
  state: 'pending' | 'done' | 'failed' | 'plain';
  explanation?: string;
  /** Recognizer translation before script conversion (recognizer-translated runs only). */
  raw?: string;
}

interface Card {
  id: number;
  at: number;
  kind: 'term' | 'recap' | 'notes';
  term: string;
  zh: string;
  note: string;
}

interface Session {
  id: string;
  /** What the listener said this talk is about; its first line names the session. */
  context: string;
  at: number;
  segs: Seg[];
  cards: Card[];
  /** What this session has cost in Claude API calls, in US dollars. */
  cost?: number;
  /** Vocabulary and outline worked out from `context` before listening. */
  prep?: Prep;
}

let settings: Settings = loadSettings();

function blankSession(context: string): Session {
  return { id: newSessionId(), context, at: Date.now(), segs: [], cards: [] };
}

function metaOf(s: Session): SessionMeta {
  return { id: s.id, title: titleFrom(s.context), at: s.segs[0]?.at ?? s.at, count: s.segs.length, cost: s.cost ?? 0 };
}

function asPrep(saved: unknown): Prep | undefined {
  const p = saved as Partial<Prep> | null;
  if (!p || typeof p.context !== 'string' || !Array.isArray(p.terms)) return undefined;
  return {
    context: p.context,
    terms: p.terms.filter((t): t is string => typeof t === 'string'),
    outline: typeof p.outline === 'string' ? p.outline : '',
  };
}

function asSession(saved: unknown): Session | null {
  const s = saved as Partial<Session> | null;
  if (!s || !Array.isArray(s.segs) || !Array.isArray(s.cards)) return null;
  // A translation that was in flight when the page closed will never arrive.
  for (const seg of s.segs) if (seg.state === 'pending') seg.state = 'failed';
  return {
    id: typeof s.id === 'string' ? s.id : newSessionId(),
    context: typeof s.context === 'string' ? s.context : settings.talkContext,
    at: typeof s.at === 'number' ? s.at : (s.segs[0]?.at ?? Date.now()),
    segs: s.segs,
    cards: s.cards,
    cost: Number(s.cost) || 0,
    prep: asPrep(s.prep),
  };
}

let index: SessionIndex = loadIndex() ?? { current: '', list: [] };

function loadSession(): Session {
  const current = asSession(readEntry(index.current));
  if (current) return current;
  // First run of this version: carry over what the single-session version left.
  const carried = asSession(takeLegacy()) ?? blankSession(settings.talkContext);
  index = { current: carried.id, list: [metaOf(carried), ...index.list.filter((m) => m.id !== carried.id)] };
  writeEntry(carried.id, carried, index);
  return carried;
}

let session: Session = loadSession();
let isDemo = false;
let nextId = 1;
function resumeIds(): void {
  nextId = Math.max(0, ...session.segs.map((s) => s.id), ...session.cards.map((c) => c.id)) + 1;
}
resumeIds();

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let storageFullWarned = false;

function saveNow(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  if (isDemo) return;
  const meta = metaOf(session);
  index.current = session.id;
  index.list = index.list.some((m) => m.id === session.id)
    ? index.list.map((m) => (m.id === session.id ? meta : m))
    : [meta, ...index.list];
  if (!writeEntry(session.id, session, index) && !storageFullWarned) {
    storageFullWarned = true;
    // The transcript stays on screen and can still be exported.
    showNotice('瀏覽器的儲存空間滿了，這一場之後的內容不會被存下來。請先匯出，再到「場次」刪除舊的場次。');
  }
}

function save(): void {
  if (isDemo || saveTimer) return;
  saveTimer = setTimeout(saveNow, 800);
}
addEventListener('pagehide', saveNow);

// ---------------------------------------------------------------- elements

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

const dot = $('dot');
const statusText = $('status-text');
const timerEl = $('timer');
const rateEl = $('rate');
const levelEl = $('level');
const toggle = $<HTMLButtonElement>('toggle');
const notice = $('notice');
const noticeText = $('notice-text');
const captions = $('captions');
const emptyEl = $('empty');
const segmentsEl = $('segments');
const liveEl = $('live');
const jump = $('jump');
const cardsEl = $('cards');
const sideHint = $('side-hint');
const dialog = $<HTMLDialogElement>('settings');

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString('zh-TW', { hour12: false });
}

// ---------------------------------------------------------------- notices

let noticeTag = '';
function showNotice(text: string, tag = ''): void {
  noticeTag = tag;
  noticeText.textContent = text;
  notice.hidden = false;
}
function hideNotice(tag?: string): void {
  if (tag !== undefined && tag !== noticeTag) return;
  notice.hidden = true;
}
$('notice-close').addEventListener('click', () => hideNotice());

// ---------------------------------------------------------------- captions

interface SegView {
  root: HTMLElement;
  zh: HTMLElement;
  en: HTMLElement;
  explain: HTMLElement;
}
const segViews = new Map<number, SegView>();

let stick = true;
captions.addEventListener('scroll', () => {
  stick = captions.scrollHeight - captions.scrollTop - captions.clientHeight < 90;
  jump.hidden = stick;
});
function follow(): void {
  if (stick) captions.scrollTop = captions.scrollHeight;
}
jump.addEventListener('click', () => {
  stick = true;
  jump.hidden = true;
  follow();
});

/** `tentative` is unconfirmed translation text shown after the confirmed part. */
function paintSeg(seg: Seg, tentative = ''): void {
  const view = segViews.get(seg.id);
  if (!view) return;
  const text = (seg.translation + tentative).trim();
  view.root.classList.toggle('plain', seg.state === 'plain');
  view.zh.classList.toggle('pending', !text && seg.state !== 'failed');
  view.zh.classList.toggle('failed', !text && seg.state === 'failed');
  view.zh.textContent = text || (seg.state === 'failed' ? '（這段沒有翻譯）' : '…');
  view.en.textContent = seg.source.trim();
  view.explain.hidden = seg.explanation === undefined || view.explain.dataset.closed === '1';
  view.explain.textContent = seg.explanation ?? '';
}

function mountSeg(seg: Seg): void {
  const root = el('article', 'seg');
  const view: SegView = { root, zh: el('p', 'zh'), en: el('p', 'en'), explain: el('p', 'explain') };
  root.append(view.zh, view.en, view.explain);
  root.addEventListener('click', () => void explain(seg));
  segViews.set(seg.id, view);
  segmentsEl.append(root);
  emptyEl.hidden = true;
  paintSeg(seg);
}

function addSegment(source: string): Seg {
  const seg: Seg = { id: nextId++, at: Date.now(), source, translation: '', state: 'pending' };
  session.segs.push(seg);
  mountSeg(seg);
  follow();
  save();
  return seg;
}

/** When the recognizer last delivered any words, confirmed or not. */
let lastWordsAt = 0;
const QUIET_MS = 10_000;

/** Says so on the live line when nothing has been recognized for a while, so a stall explains itself. */
function paintQuiet(): void {
  if (!running || !lastWordsAt) return;
  const quiet = Date.now() - lastWordsAt;
  if (quiet < QUIET_MS || (liveEl.textContent && !liveEl.classList.contains('quiet'))) return;
  liveEl.classList.add('quiet');
  liveEl.textContent = `已 ${Math.floor(quiet / 1000)} 秒沒有辨識到語音`;
}

function heardWords(): void {
  lastWordsAt = Date.now();
  if (liveEl.classList.contains('quiet')) {
    liveEl.classList.remove('quiet');
    liveEl.textContent = '';
  }
}

function setLive(firm: string, tentative: string): void {
  const empty = !(firm + tentative).trim();
  if (empty && liveEl.classList.contains('quiet') && running) return;
  if (!empty) heardWords();
  liveEl.classList.remove('quiet');
  liveEl.replaceChildren(el('span', 'firm', firm), document.createTextNode(tentative));
  if (!(firm + tentative).trim()) waitingSince = 0;
  else if (!waitingSince) waitingSince = Date.now();
  follow();
}

// Where a caption's delay came from: how long the words waited to become a
// segment (for a pause, or for enough text), and how long Claude then took to
// start answering. Shown for the latest caption, so a stall can be told apart.
const lagEl = $('lag');
/** When the oldest words not yet in a caption were first heard; 0 when there are none. */
let waitingSince = 0;
const cutWaits = new Map<number, number>();
const SLOW_CUT_MS = 20_000;
const SLOW_REPLY_MS = 8_000;

function paintLag(cutMs: number | null, replyMs: number | null): void {
  if (cutMs === null || replyMs === null) {
    lagEl.textContent = '';
    return;
  }
  const seconds = (ms: number): string => String(Math.round(ms / 1000));
  lagEl.textContent = `延遲 ${seconds(cutMs)}＋${seconds(replyMs)} 秒`;
  lagEl.classList.toggle('low', cutMs > SLOW_CUT_MS || replyMs > SLOW_REPLY_MS);
}

// ---------------------------------------------------------------- cards

const cardViews = new Map<number, HTMLElement>();

function paintCard(card: Card): void {
  const root = cardViews.get(card.id);
  if (!root) return;
  if (card.kind === 'recap') {
    root.replaceChildren(el('div', 'label', `重點回顧 ${clock(card.at).slice(0, 5)}`), el('p', 'note', card.note));
  } else if (card.kind === 'notes') {
    root.replaceChildren(el('div', 'label', `重點 ${clock(card.at).slice(0, 5)}`), el('p', 'note', card.note));
  } else {
    const head = el('div', '');
    head.append(el('span', 'term', card.term), el('span', 'zh', card.zh));
    root.replaceChildren(head, el('p', 'note', card.note));
  }
}

function mountCard(card: Card, fresh: boolean): void {
  const root = el('div', `card ${card.kind}${fresh ? ' fresh' : ''}`);
  cardViews.set(card.id, root);
  cardsEl.prepend(root);
  paintCard(card);
}

function addCard(kind: Card['kind'], term: string, zh: string, note: string): Card {
  const card: Card = { id: nextId++, at: Date.now(), kind, term, zh, note };
  session.cards.push(card);
  mountCard(card, true);
  paintSideHint();
  save();
  return card;
}

function paintSideHint(): void {
  // Without a Claude key there is nothing to put in the side panel, so give the room to the captions.
  document.body.classList.toggle('no-side', !isDemo && !settings.anthropicKey.trim() && !session.cards.length);
  if (isDemo) sideHint.textContent = '';
  else if (!settings.anthropicKey.trim()) sideHint.textContent = '填入 Claude API key 後，這裡會出現術語卡與重點回顧。';
  else if (!session.cards.length) sideHint.textContent = '聽到值得解釋的名詞時會出現在這裡。點任何一句字幕，可以看那一句的解釋。';
  else sideHint.textContent = '';
}

function renderAll(): void {
  segViews.clear();
  cardViews.clear();
  segmentsEl.replaceChildren();
  cardsEl.replaceChildren();
  emptyEl.hidden = session.segs.length > 0;
  for (const seg of session.segs) mountSeg(seg);
  for (const card of session.cards) mountCard(card, false);
  setLive('', '');
  paintSideHint();
  stick = true;
  follow();
}

/** Empties the session on screen; it keeps its place in the list. */
function resetSession(): void {
  session.segs = [];
  session.cards = [];
  isDemo = false;
  cardBuffer = '';
  noteBuffer = '';
  renderAll();
  saveNow();
}

// ---------------------------------------------------------------- language model

let llm: Llm | null = null;

// ---------------------------------------------------------------- spending

const spendEl = $('spend');
let spending: Spending = loadSpending();
const LOW_BALANCE = 1;
let lowBalanceWarned = false;

function limitReached(): boolean {
  return settings.spendLimit !== null && spending.total >= settings.spendLimit;
}

function limitMessage(): string {
  return `Claude 的累計花費已達你設的上限 US$${settings.spendLimit}，不再呼叫 Claude，字幕只顯示原文。要繼續請到設定調高「花費上限」，再重新開始聆聽。`;
}

let limitWarned = false;
let nearLimitWarned = false;

function paintSpend(): void {
  const left = remaining(spending);
  const limit = settings.spendLimit;
  if (left !== null) {
    spendEl.textContent = `約剩 ${dollars(left)}`;
    spendEl.classList.toggle('low', left < LOW_BALANCE || limitReached());
  } else if (limit !== null && spending.total > 0) {
    spendEl.textContent = `已用 ${dollars(spending.total)}／${limit}`;
    spendEl.classList.toggle('low', spending.total >= limit * 0.9);
  } else {
    spendEl.textContent = session.cost ? `本場 ${dollars(session.cost)}` : '';
    spendEl.classList.remove('low');
  }
}

function spent(usd: number): void {
  if (!(usd > 0)) return;
  spending.sinceBalance += usd;
  spending.total += usd;
  saveSpending(spending);
  if (!isDemo) {
    session.cost = (session.cost ?? 0) + usd;
    save();
  }
  paintSpend();
  const limit = settings.spendLimit;
  if (limitReached()) {
    // Requests already on their way still finish and are paid for; nothing new is sent.
    llm = null;
    if (!limitWarned) {
      limitWarned = true;
      showNotice(limitMessage());
    }
    return;
  }
  if (limit !== null && spending.total >= limit * 0.9 && !nearLimitWarned && notice.hidden) {
    nearLimitWarned = true;
    showNotice(`Claude 的累計花費 ${dollars(spending.total)}，接近你設的上限 US$${limit}。到上限後字幕會只剩原文。`);
    return;
  }
  const left = remaining(spending);
  if (left !== null && left < LOW_BALANCE && !lowBalanceWarned && notice.hidden) {
    lowBalanceWarned = true;
    showNotice(`Claude 的估計剩餘額度不到 ${dollars(LOW_BALANCE)}。額度用完後字幕會只剩原文，請到 Console 的 Billing 頁面儲值。`);
  }
}

function makeLlm(): Llm | null {
  if (!settings.anthropicKey.trim() || limitReached()) return null;
  const made = new Llm(settings, DEV_LLM);
  made.onCost = spent;
  made.onSwitch = (from, to) => {
    const name = (id: ModelId): string => MODELS.find((m) => m.id === id)?.label.split('（')[0]?.trim() ?? id;
    showNotice(`${name(from)} 一直拒絕處理這一場的內容，這次聆聽改由 ${name(to)} 翻譯。`);
  };
  made.usePrep(currentPrep());
  return made;
}

/** Why there is no Claude to ask, for a feature that needs it. */
function noLlmMessage(feature: string): string {
  return settings.anthropicKey.trim() && limitReached() ? limitMessage() : `${feature}需要 Claude API key，請到設定填入。`;
}

/** The run's engine, or a fresh one so recap and explain also work after stopping. */
function engine(): Llm | null {
  if (llm) return llm;
  return makeLlm();
}

// ---------------------------------------------------------------- talk preparation

// Once the listener has said what a talk is about, Claude works out the
// vocabulary to expect and how the talk will run. The recognizers that accept
// hints are primed with the terms, and every later request carries both.

const prepEl = $('prep');
interface PrepJob {
  context: string;
  abort: AbortController;
  done: Promise<void>;
}
let prepJob: PrepJob | null = null;
/** How long starting to listen waits for a preparation that is still running. */
const PREP_WAIT_MS = 12_000;

/** What was prepared for this session, unless its description has changed since. */
function currentPrep(): Prep | null {
  return session.prep && session.prep.context === session.context.trim() ? session.prep : null;
}

function paintPrep(): void {
  const prep = isDemo ? null : currentPrep();
  prepEl.textContent = prepJob ? '預備詞彙中…' : prep ? `已預備 ${prep.terms.length} 詞` : '';
}

/** Gives up on a preparation whose talk is no longer the one on screen. */
function dropStalePrep(): void {
  if (prepJob && prepJob.context !== session.context.trim()) {
    prepJob.abort.abort();
    prepJob = null;
  }
  paintPrep();
}

function ensurePrep(): void {
  dropStalePrep();
  const context = session.context.trim();
  if (isDemo || !settings.autoPrep || !context || currentPrep() || prepJob) return;
  const worker = engine();
  if (!worker) return;
  const abort = new AbortController();
  const target = session.id;
  const job: PrepJob = { context, abort, done: Promise.resolve() };
  job.done = worker.prepare(context, abort.signal).then(
    (prep) => {
      if (prepJob !== job) return;
      prepJob = null;
      if (session.id === target && session.context.trim() === context) {
        session.prep = prep;
        llm?.usePrep(prep);
        saveNow();
      }
      paintPrep();
    },
    (err) => {
      if (prepJob !== job) return;
      prepJob = null;
      paintPrep();
      llmFailed('預備這一場的詞彙', err);
    },
  );
  prepJob = job;
  paintPrep();
}

/** For recognizers that take their hints once, at the start: give a running preparation a moment to finish. */
async function awaitPrep(): Promise<void> {
  if (!prepJob) return;
  setStatus('busy', '預備這一場的詞彙');
  await Promise.race([prepJob.done, new Promise((resolve) => setTimeout(resolve, PREP_WAIT_MS))]);
}

/** The listener's own terms and the ones prepared for this talk, for a recognizer that accepts hints. */
function talkTerms(): string[] {
  return parseTerms([settings.customTerms, ...(currentPrep()?.terms ?? [])].join('\n'));
}

function llmFailed(what: string, err: unknown): void {
  if (isOutOfCredit(err)) {
    llm = null;
    showNotice(`${describeLlmError(err)}。這次聆聽先只顯示原文。`);
  } else if (isKeyProblem(err)) {
    llm = null;
    showNotice(`${describeLlmError(err)}，請到設定檢查。這次聆聽先只顯示原文。`);
  } else {
    showNotice(`${what}失敗：${describeLlmError(err)}`, 'llm');
  }
}

async function translate(seg: Seg): Promise<void> {
  const active = llm;
  if (!active) {
    seg.state = 'failed';
    paintSeg(seg);
    return;
  }
  const index = session.segs.indexOf(seg);
  const previous: Turn[] = session.segs
    .slice(Math.max(0, index - 6), index)
    .map((s) => ({ source: s.source, translation: s.translation }));
  const sent = Date.now();
  let replied = false;
  try {
    const text = await active.translate(seg.source, previous, (soFar) => {
      if (!replied && soFar.trim()) {
        replied = true;
        paintLag(cutWaits.get(seg.id) ?? 0, Date.now() - sent);
      }
      seg.translation = soFar;
      paintSeg(seg);
      follow();
    });
    if (text) seg.translation = text;
    seg.state = 'done';
    hideNotice('llm');
  } catch (err) {
    seg.state = 'failed';
    llmFailed('翻譯', err);
  }
  paintSeg(seg);
  save();
  void revise(seg);
}

// A caption that had to guess at a misheard word, or give up on one, gets a
// second look once the speaker's next words are in: they often settle it.
const UNSURE = /\(\?\)|（？）|〔聽不清〕/;
const revised = new Set<number>();
/** Captions cut off in mid-sentence, which get the second look whatever they say. */
const cutShort = new Set<number>();

async function revise(seg: Seg): Promise<void> {
  const active = llm;
  if (!active || seg.state !== 'done' || revised.has(seg.id)) return;
  if (!UNSURE.test(seg.translation) && !cutShort.has(seg.id)) return;
  const index = session.segs.indexOf(seg);
  const following = session.segs
    .slice(index + 1, index + 3)
    .map((s) => s.source)
    .join(' ')
    .trim();
  if (!following) return; // called again when the next segment arrives
  revised.add(seg.id);
  const previous: Turn[] = session.segs
    .slice(Math.max(0, index - 6), index)
    .map((s) => ({ source: s.source, translation: s.translation }));
  try {
    // The first caption stays on screen until the whole second one is in.
    const text = await active.translate(seg.source, previous, () => {}, following);
    if (text && text !== seg.translation) {
      seg.translation = text;
      paintSeg(seg);
      segViews.get(seg.id)?.zh.classList.add('revised');
      save();
    }
  } catch {
    // The first caption stands.
  }
}

// Running notes: over a minute or two of speech the speaker's point survives
// recognition errors that wreck single captions.
const NOTES_MIN_CHARS = 450;
const NOTES_MIN_GAP_MS = 75_000;
let noteBuffer = '';
let notesBusy = false;
let lastNoteAt = 0;

async function makeNotes(final = false): Promise<void> {
  const active = llm;
  if (!active || !settings.autoNotes || notesBusy) return;
  const fresh = noteBuffer.trim();
  if (final ? fresh.length < 200 : fresh.length < NOTES_MIN_CHARS || Date.now() - lastNoteAt < NOTES_MIN_GAP_MS) return;
  noteBuffer = '';
  notesBusy = true;
  lastNoteAt = Date.now();
  const previous = session.cards.filter((c) => c.kind === 'notes').at(-1)?.note ?? '';
  try {
    const text = await active.runningNotes(fresh, previous, () => {});
    if (text && text !== '…') addCard('notes', '', '', text);
  } catch (err) {
    // A missed note is not worth interrupting the captions for.
    if (isKeyProblem(err)) llmFailed('重點整理', err);
  } finally {
    notesBusy = false;
  }
}

// Term cards are made from batches of transcript, not per caption: a batch
// gives the model enough context to judge what is worth a card.
const CARD_BATCH = 400;
let cardBuffer = '';
let cardsBusy = false;

async function makeCards(final = false): Promise<void> {
  const active = llm;
  if (!active || !settings.autoCards || cardsBusy) return;
  if (cardBuffer.trim().length < (final ? 120 : CARD_BATCH)) return;
  const fresh = cardBuffer.trim();
  cardBuffer = '';
  cardsBusy = true;
  const all = session.segs.map((s) => s.source).join(' ');
  const earlier = all.slice(0, Math.max(0, all.length - fresh.length)).slice(-600);
  const existing = session.cards.filter((c) => c.kind === 'term').map((c) => c.term);
  try {
    const known = new Set(existing.map((t) => t.toLowerCase()));
    for (const card of await active.cards(fresh, earlier, existing)) {
      const key = card.term.trim().toLowerCase();
      if (known.has(key)) continue;
      known.add(key);
      addCard('term', card.term.trim(), card.zh.trim(), card.note.trim());
    }
  } catch (err) {
    // A missed batch of cards is not worth interrupting the captions for.
    if (isKeyProblem(err)) llmFailed('術語卡', err);
  } finally {
    cardsBusy = false;
  }
  void makeCards();
}

async function recap(): Promise<void> {
  const active = engine();
  if (!active) {
    showNotice(noLlmMessage('重點回顧'));
    return;
  }
  const cutoff = Date.now() - 4 * 60_000;
  let recent = session.segs.filter((s) => s.at >= cutoff);
  if (recent.length < 6) recent = session.segs.slice(-12);
  const transcript = [...recent.map((s) => s.source), segmenter.pending].join('\n').trim();
  if (transcript.length < 60) {
    showNotice('內容還不夠多，晚一點再試。');
    return;
  }
  const card = addCard('recap', '', '', '整理中…');
  try {
    const text = await active.recap(transcript, (soFar) => {
      card.note = soFar;
      paintCard(card);
    });
    if (text) card.note = text;
  } catch (err) {
    card.note = `整理失敗：${describeLlmError(err)}`;
  }
  paintCard(card);
  save();
}

async function explain(seg: Seg): Promise<void> {
  const view = segViews.get(seg.id);
  if (!view || isDemo) return;
  if (seg.explanation !== undefined) {
    view.explain.dataset.closed = view.explain.dataset.closed === '1' ? '' : '1';
    paintSeg(seg);
    return;
  }
  const active = engine();
  if (!active) {
    showNotice(noLlmMessage('逐句解釋'));
    return;
  }
  const index = session.segs.indexOf(seg);
  const around = session.segs
    .slice(Math.max(0, index - 4), index + 3)
    .map((s) => s.source)
    .join('\n');
  seg.explanation = '…';
  paintSeg(seg);
  try {
    const text = await active.explain(seg.source, around, (soFar) => {
      seg.explanation = soFar;
      paintSeg(seg);
    });
    if (text) seg.explanation = text;
    save();
  } catch (err) {
    delete seg.explanation;
    showNotice(`無法解釋這一句：${describeLlmError(err)}`);
  }
  paintSeg(seg);
}

// ---------------------------------------------------------------- recognizer → captions

let partial = '';

// With a Claude key: finalized text is cut into segments and each is translated by Claude.
const segmenter = new Segmenter((text, midSentence) => {
  const seg = addSegment(text);
  if (midSentence && segmenter.patience === PATIENT_FAST) cutShort.add(seg.id);
  cutWaits.set(seg.id, waitingSince ? Date.now() - waitingSince : 0);
  // What is left over has been waiting since about now.
  waitingSince = (segmenter.pending + partial).trim() ? Date.now() : 0;
  if (plainOnly) {
    seg.state = 'plain';
    paintSeg(seg);
    return;
  }
  cardBuffer += ` ${text}`;
  noteBuffer += ` ${text}`;
  void translate(seg);
  const before = session.segs[session.segs.length - 2];
  if (before) void revise(before);
  void makeCards();
  void makeNotes();
});

// Without one, on the browser's recognizer: captions in the source language only.
let plainOnly = false;

// Without one, on Soniox: the recognizer translates, and rows fill in as both streams arrive.
let sonioxTranslates = false;
let block: Seg | null = null;
let blockClosing = false;
let lastFinalWasTranslation = false;
let toTaiwan: (text: string) => string = (text) => text;

async function loadConverter(): Promise<void> {
  try {
    const OpenCC = await import('opencc-js/cn2t');
    toTaiwan = OpenCC.Converter({ from: 'cn', to: 'twp' });
  } catch {
    // Without the converter the recognizer's own script is shown as-is.
  }
}

function closeBlock(): void {
  if (block) save();
  block = null;
  blockClosing = false;
}

// How much the recognizer is actually catching. A lecturer says roughly 120 to
// 160 English words a minute; far fewer arriving means speech is going unheard,
// which no later step can put back.
const SPARSE_PER_MINUTE = 60;
let heard: { at: number; count: number }[] = [];
let sparseWarned = false;

function countUnits(text: string): number {
  const cjk = text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g)?.length ?? 0;
  const words = text.replace(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g, ' ').match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
  return words + Math.round(cjk / 2);
}

function paintRate(elapsedMs: number): void {
  const now = Date.now();
  heard = heard.filter((h) => now - h.at <= 60_000);
  if (elapsedMs < 30_000) {
    rateEl.textContent = '';
    return;
  }
  const window = Math.min(elapsedMs, 60_000);
  const perMinute = Math.round((heard.reduce((sum, h) => sum + h.count, 0) * 60_000) / window);
  const low = perMinute < SPARSE_PER_MINUTE;
  rateEl.textContent = `每分鐘 ${perMinute} 字`;
  rateEl.classList.toggle('low', low);
  if (low && elapsedMs >= 60_000 && !sparseWarned && notice.hidden) {
    sparseWarned = true;
    showNotice(
      `過去一分鐘只辨識到約 ${perMinute} 個字（一般演講每分鐘約 120–160 個）。如果講者一直在說話，代表很多內容沒被聽到：把裝置移近講者或喇叭，或接外接麥克風。`,
      'sparse',
    );
  } else if (!low) {
    hideNotice('sparse');
  }
}

const sttEvents: SttEvents = {
  onFinal(text) {
    heard.push({ at: Date.now(), count: countUnits(text) });
    if (text.trim()) heardWords();
    if (!sonioxTranslates) {
      segmenter.push(text);
      return;
    }
    // The recognizer sends a stretch of source, then its translation; a new
    // stretch of source after a pause or a finished sentence starts a new row.
    const sentenceDone = block !== null && block.source.length > 180 && /[.?!。？！]\s*$/.test(block.source);
    if (!block || blockClosing || (lastFinalWasTranslation && sentenceDone)) {
      closeBlock();
      block = addSegment('');
      block.state = 'done';
      block.raw = '';
    }
    block.source += text;
    lastFinalWasTranslation = false;
    paintSeg(block);
  },
  onFinalTranslation(text) {
    if (!block) return;
    block.raw = (block.raw ?? '') + text;
    block.translation = toTaiwan(block.raw);
    lastFinalWasTranslation = true;
    paintSeg(block);
    follow();
  },
  onPartial(source, translation) {
    partial = source;
    setLive(sonioxTranslates ? '' : segmenter.pending, partial);
    if (block && translation) {
      paintSeg(block, toTaiwan(translation));
      follow();
    }
  },
  onEndpoint() {
    if (sonioxTranslates) blockClosing = true;
    else segmenter.endpoint();
  },
  onState: (state) => onSttState(state),
  onError: (message) => showNotice(message),
  onRestart() {
    partial = '';
    setLive(sonioxTranslates ? '' : segmenter.pending, '');
  },
};

// ---------------------------------------------------------------- run lifecycle

let recording: SttRun | null = null;
let mic: LectureMic | null = null;
let running = false;
let sttState: RecordingState = 'idle';

function setStatus(kind: 'idle' | 'on' | 'busy' | 'bad', text: string): void {
  dot.className = `dot${kind === 'idle' ? '' : ` ${kind}`}`;
  statusText.textContent = text;
}

function paintToggle(): void {
  toggle.textContent = running ? '停止' : '開始聆聽';
  toggle.className = running ? 'stop' : 'primary';
  toggle.disabled = false;
}

let timerId: ReturnType<typeof setInterval> | null = null;
function startTimer(): void {
  const startedAt = Date.now();
  heard = [];
  sparseWarned = false;
  const tick = () => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    timerEl.textContent = `${mm}:${String(s % 60).padStart(2, '0')}`;
    if (s % 5 === 0) paintRate(Date.now() - startedAt);
    paintQuiet();
  };
  tick();
  timerId = setInterval(tick, 1000);
}

let wakeLock: WakeLockSentinel | null = null;
async function holdWakeLock(): Promise<void> {
  try {
    wakeLock = (await navigator.wakeLock?.request('screen')) ?? null;
  } catch {
    // Not supported or refused: the user keeps the screen awake themselves.
  }
}

const QUIET_PEAK = 0.01;
const QUIET_AFTER_MS = 12_000;
let lastLoud = 0;

function onLevel(peak: number): void {
  const db = 20 * Math.log10(Math.max(peak, 1e-4));
  levelEl.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
  if (peak > QUIET_PEAK) {
    lastLoud = Date.now();
    hideNotice('quiet');
  } else if (sttState === 'recording' && Date.now() - lastLoud > QUIET_AFTER_MS && notice.hidden) {
    showNotice('幾乎收不到聲音。請把裝置靠近講者或喇叭，或接上外接麥克風。', 'quiet');
  }
}

function micErrorMessage(err: unknown): string {
  if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
    return '沒有麥克風權限。請在瀏覽器網址列的網站設定，把麥克風改成允許。';
  }
  if (err instanceof DOMException && err.name === 'NotFoundError') return '找不到麥克風。';
  return describeSttError(err);
}

// How many built-in terms the on-device recognizer is asked to lean towards.
// The list is skull base first; how long a list the model copes with is not documented.
const LOCAL_HINTS = 150;
/** How many of the listener's own terms and the ones prepared for this talk go in ahead of them. */
const LOCAL_STRONG = 150;
const LOCAL_TOTAL = 250;

async function start(): Promise<void> {
  if (running) return;
  stopDemo();
  const local = settings.engine === 'local';
  const builtIn = local || settings.engine === 'browser';
  if (!builtIn && !settings.sonioxKey.trim()) {
    openSettings();
    return;
  }
  if (builtIn && !browserSttAvailable()) {
    showNotice('這個瀏覽器沒有內建語音辨識。請用 Chrome 或 Safari 開啟這個網頁，或到設定改用 Soniox。');
    return;
  }
  if (local && !localSttSupported()) {
    showNotice('這個瀏覽器不支援本機辨識。請用電腦版 Chrome，或到設定改用「瀏覽器內建」。');
    return;
  }
  if (isDemo) resetSession();
  running = true;
  paintToggle();
  hideNotice();
  llm = makeLlm();
  ensurePrep();
  sonioxTranslates = !builtIn && !llm;
  plainOnly = builtIn && !llm;
  segmenter.reset();
  const fast = settings.pace === 'fast';
  segmenter.patience = !builtIn ? BRISK : fast ? PATIENT_FAST : PATIENT;
  const commitAt = fast ? COMMIT_AT_FAST : COMMIT_AT;
  cutShort.clear();
  waitingSince = 0;
  lastWordsAt = Date.now();
  liveEl.classList.remove('quiet');
  cutWaits.clear();
  paintLag(null, null);
  closeBlock();
  partial = '';
  cardBuffer = '';
  noteBuffer = '';
  lastNoteAt = Date.now();
  // The browser's recognizer owns the microphone, so there is no level to show.
  document.body.classList.toggle('no-meter', builtIn);
  if (local) {
    setStatus('busy', '準備本機辨識');
    try {
      await prepareLocalStt(settings.sourceLang, () => setStatus('busy', '下載本機辨識模型'));
    } catch (err) {
      running = false;
      paintToggle();
      setStatus('idle', '待機');
      showNotice(err instanceof Error ? err.message : String(err));
      return;
    }
    await awaitPrep();
    const strong = talkTerms().slice(0, LOCAL_STRONG);
    const known = new Set(strong.map((t) => t.toLowerCase()));
    recording = startBrowserStt(
      settings.sourceLang,
      sttEvents,
      {
        strong,
        normal: DEFAULT_TERMS.filter((t) => !known.has(t.toLowerCase())).slice(0, Math.min(LOCAL_HINTS, LOCAL_TOTAL - strong.length)),
      },
      commitAt,
    );
  } else if (builtIn) {
    // Nothing may be awaited before this: iOS only starts recognition from inside the tap.
    recording = startBrowserStt(settings.sourceLang, sttEvents, undefined, commitAt);
  } else {
    setStatus('busy', '準備麥克風');
    try {
      mic = await LectureMic.open();
    } catch (err) {
      running = false;
      paintToggle();
      setStatus('idle', '待機');
      showNotice(micErrorMessage(err));
      return;
    }
    lastLoud = Date.now();
    mic.onLevel = onLevel;
    if (sonioxTranslates) void loadConverter();
    await awaitPrep();
    recording = startStt(
      { settings, mic, translate: sonioxTranslates, talkTerms: currentPrep()?.terms ?? [], wsUrl: DEV_STT },
      sttEvents,
    );
  }
  startTimer();
  void holdWakeLock();
  if (!llm && settings.anthropicKey.trim() && limitReached()) showNotice(limitMessage());
}

function finishRun(): void {
  if (!running) return;
  running = false;
  if (liveEl.classList.contains('quiet')) setLive('', '');
  segmenter.flush();
  closeBlock();
  void makeCards(true);
  void makeNotes(true);
  recording = null;
  mic?.stop();
  mic = null;
  if (timerId) clearInterval(timerId);
  timerId = null;
  void wakeLock?.release();
  wakeLock = null;
  partial = '';
  setLive('', '');
  levelEl.style.width = '0';
  hideNotice('quiet');
  hideNotice('sparse');
  rateEl.textContent = '';
  if (sttState !== 'error') setStatus('idle', '待機');
  paintToggle();
  save();
}

async function stop(): Promise<void> {
  const active = recording;
  if (!active) return;
  toggle.disabled = true;
  setStatus('busy', '收尾中');
  // Normally the service confirms the last words within a second or two. If
  // the connection is gone it never will, so don't leave the button stuck.
  const gaveUp = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 6000));
  try {
    if ((await Promise.race([active.stop(), gaveUp])) === 'timeout') active.cancel();
  } catch {
    // Already closed; whatever arrived is on screen.
  }
  finishRun();
}

function onSttState(state: RecordingState): void {
  sttState = state;
  switch (state) {
    case 'starting':
    case 'connecting':
      setStatus('busy', '連線中');
      break;
    case 'recording':
      setStatus('on', plainOnly ? '聆聽中（僅原文）' : sonioxTranslates ? '聆聽中（內建翻譯）' : '聆聽中');
      break;
    case 'reconnecting':
      setStatus('busy', '重新連線中');
      break;
    case 'error':
      setStatus('bad', '已中斷');
      finishRun();
      break;
    case 'stopped':
    case 'canceled':
      finishRun();
      break;
    default:
      break;
  }
}

toggle.addEventListener('click', () => void (running ? stop() : start()));
$('recap').addEventListener('click', () => void recap());

// The tablet sleeping or the browser being backgrounded stalls both the
// microphone and the connection; pick both back up on return.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    hiddenAt = Date.now();
    return;
  }
  if (!running) return;
  void holdWakeLock();
  void mic?.wake();
  if (Date.now() - hiddenAt > 5000) recording?.reconnect();
});

// ---------------------------------------------------------------- demo

let demoAbort: AbortController | null = null;

function stopDemo(): void {
  demoAbort?.abort();
  demoAbort = null;
}

$('demo').addEventListener('click', () => {
  if (running || demoAbort) return;
  resetSession();
  isDemo = true;
  paintSideHint();
  showNotice('這是示範內容，不會連線也不會存檔。');
  demoAbort = new AbortController();
  void runDemo(
    {
      setLive,
      addSegment(source) {
        const seg = addSegment(source);
        return {
          setTranslation(text, done) {
            seg.translation = text;
            if (done) seg.state = 'done';
            paintSeg(seg);
            follow();
          },
        };
      },
      addTermCard: (term, zh, note) => void addCard('term', term, zh, note),
      addRecap: (text) => void addCard('recap', '', '', text),
    },
    demoAbort.signal,
  ).finally(() => {
    demoAbort = null;
  });
});

// ---------------------------------------------------------------- export

function buildMarkdown(): string {
  const first = session.segs[0]?.at ?? Date.now();
  const when = new Date(first).toLocaleString('zh-TW', { hour12: false });
  const lines: string[] = [`# ${titleFrom(session.context) || 'NeuroLive 紀錄'}`, '', when, ''];
  const about = session.context.trim().split('\n').slice(1).join('\n').trim();
  if (about) lines.push(about, '');
  const notes = session.cards.filter((c) => c.kind === 'notes');
  if (notes.length) {
    lines.push('## 重點筆記', '');
    for (const card of notes) lines.push(`**${clock(card.at)}**`, '', card.note, '');
  }
  const recaps = session.cards.filter((c) => c.kind === 'recap');
  const terms = session.cards.filter((c) => c.kind === 'term');
  if (recaps.length) {
    lines.push('## 重點回顧', '');
    for (const card of recaps) lines.push(`### ${clock(card.at)}`, '', card.note, '');
  }
  if (terms.length) {
    lines.push('## 術語', '');
    for (const card of terms) lines.push(`- **${card.term}**（${card.zh}）：${card.note}`);
    lines.push('');
  }
  lines.push('## 逐段字幕', '');
  for (const seg of session.segs) {
    if (seg.state === 'plain') lines.push(`**${clock(seg.at)}** ${seg.source.trim()}`, '');
    else lines.push(`**${clock(seg.at)}** ${seg.translation.trim() || '（未翻譯）'}`, '', `> ${seg.source.trim()}`, '');
    if (seg.explanation) lines.push(`解釋：${seg.explanation}`, '');
  }
  return lines.join('\n');
}

$('export').addEventListener('click', async () => {
  if (!session.segs.length) {
    showNotice('還沒有內容可以匯出。');
    return;
  }
  const stamp = new Date(session.segs[0]!.at).toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const file = new File([buildMarkdown()], `neurolive-${stamp}.md`, { type: 'text/markdown' });
  // On iPad the share sheet is how a file reaches Files, Notes or AirDrop.
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
    }
  }
  const link = el('a', '');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
});

// ---------------------------------------------------------------- settings

const fEngine = $<HTMLSelectElement>('f-engine');
const fSoniox = $<HTMLInputElement>('f-soniox');
const fAnthropic = $<HTMLInputElement>('f-anthropic');
const fModel = $<HTMLSelectElement>('f-model');
const fLang = $<HTMLSelectElement>('f-lang');
const fContext = $<HTMLTextAreaElement>('f-context');
const fTerms = $<HTMLTextAreaElement>('f-terms');
const fListener = $<HTMLTextAreaElement>('f-listener');
const fCards = $<HTMLInputElement>('f-cards');
const fNotes = $<HTMLInputElement>('f-notes');
const fBalance = $<HTMLInputElement>('f-balance');
const spendNote = $('spend-note');
let balanceShown = '';
const fLimit = $<HTMLInputElement>('f-limit');
const limitNote = $('limit-note');
const fOriginal = $<HTMLInputElement>('f-original');

for (const model of MODELS) fModel.append(new Option(model.label, model.id));
for (const lang of SOURCE_LANGS) fLang.append(new Option(lang.label, lang.code));

function applySettings(): void {
  document.documentElement.style.setProperty('--scale', String(settings.fontScale));
  document.body.classList.toggle('hide-original', !settings.showOriginal);
  paintSideHint();
}

const sonioxField = $('soniox-field');
const localNote = $('local-note');
const localOption = fEngine.querySelector<HTMLOptionElement>('option[value="local"]')!;
const localMissing = $('local-missing');
const LOCAL_LABEL = localOption.textContent ?? '';

function paintEngineFields(): void {
  sonioxField.hidden = fEngine.value !== 'soniox';
  localNote.hidden = fEngine.value !== 'local';
}

/** The on-device choice is always listed; where it cannot work, it says why instead of vanishing. */
function paintLocalOption(): void {
  const missing = localSttMissing();
  const usable = missing.length === 0;
  localOption.disabled = !usable && settings.engine !== 'local';
  localOption.textContent = usable ? LOCAL_LABEL : '本機辨識（這個瀏覽器不支援，原因見下方）';
  localMissing.hidden = usable;
  if (usable) {
    localNote.textContent = localSttTakesTerms()
      ? '聲音不離開這台電腦，辨識時會偏向你的名詞表。第一次使用要下載語言模型。這個選項沒有在真實的 Chrome 上驗證過，準確度可能比「瀏覽器內建」好，也可能更差，請兩種都試。'
      : '聲音不離開這台電腦。第一次使用要下載語言模型。這一版 Chrome 的本機辨識還不接受名詞表，所以不會偏向你的名詞。這個選項沒有在真實的 Chrome 上驗證過，準確度可能比「瀏覽器內建」好，也可能更差，請兩種都試。';
    return;
  }
  const chrome = /Chrome\/(\d+)/.exec(navigator.userAgent)?.[1];
  const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const who = mobile ? '手機和平板的瀏覽器' : chrome ? `這個瀏覽器（Chrome ${chrome}）` : '這個瀏覽器（不是 Chrome）';
  localMissing.textContent = `「本機辨識」不能用：${who}沒有提供本機語音辨識（缺少 ${missing.join('、')}）。需要較新的電腦版 Chrome，請更新到最新版後再試。`;
}
fEngine.addEventListener('change', paintEngineFields);

const fPrep = $<HTMLInputElement>('f-prep');
const fPace = $<HTMLSelectElement>('f-pace');
const prepBox = $<HTMLDetailsElement>('prep-box');
const prepSummary = $('prep-summary');
const prepTerms = $('prep-terms');
const prepOutline = $('prep-outline');
function paintPrepBox(): void {
  const prep = isDemo ? null : currentPrep();
  prepBox.hidden = !prep;
  prepBox.open = false;
  if (!prep) return;
  prepSummary.textContent = `Claude 為這一場預備的詞彙（${prep.terms.length} 個）與大綱`;
  prepTerms.textContent = prep.terms.join('、');
  prepOutline.textContent = prep.outline;
}

function readLimit(text: string): number | null {
  const value = Number.parseFloat(text);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function openSettings(): void {
  paintLocalOption();
  fEngine.value = settings.engine;
  paintEngineFields();
  fSoniox.value = settings.sonioxKey;
  fAnthropic.value = settings.anthropicKey;
  fModel.value = settings.model;
  fLang.value = settings.sourceLang;
  fContext.value = settings.talkContext;
  fTerms.value = settings.customTerms;
  fListener.value = settings.listener;
  fCards.checked = settings.autoCards;
  fNotes.checked = settings.autoNotes;
  fPrep.checked = settings.autoPrep;
  fPace.value = settings.pace;
  paintPrepBox();
  // The field shows the estimate; changing it means the listener has a truer figure.
  const left = remaining(spending);
  balanceShown = left === null ? '' : left.toFixed(2);
  fBalance.value = balanceShown;
  fLimit.value = settings.spendLimit === null ? '' : String(settings.spendLimit);
  limitNote.textContent = ` 目前累計已用 ${dollars(spending.total)}。`;
  spendNote.textContent = spending.total > 0 ? ` 這台裝置累計已用 ${dollars(spending.total)}。` : '';
  fOriginal.checked = settings.showOriginal;
  dialog.showModal();
}

$('open-settings').addEventListener('click', openSettings);
$('cancel-settings').addEventListener('click', () => dialog.close());
$('settings-form').addEventListener('submit', () => {
  settings = {
    ...settings,
    engine: fEngine.value as Engine,
    sonioxKey: fSoniox.value.trim(),
    anthropicKey: fAnthropic.value.trim(),
    model: fModel.value as ModelId,
    sourceLang: fLang.value,
    talkContext: fContext.value,
    customTerms: fTerms.value,
    listener: fListener.value,
    autoCards: fCards.checked,
    autoNotes: fNotes.checked,
    autoPrep: fPrep.checked,
    pace: fPace.value === 'fast' ? 'fast' : 'full',
    spendLimit: readLimit(fLimit.value),
    showOriginal: fOriginal.checked,
  };
  limitWarned = false;
  nearLimitWarned = false;
  if (fBalance.value.trim() !== balanceShown) {
    const entered = Number.parseFloat(fBalance.value);
    spending = { ...spending, balance: Number.isFinite(entered) && entered >= 0 ? entered : null, sinceBalance: 0 };
    saveSpending(spending);
    lowBalanceWarned = false;
  }
  paintSpend();
  saveSettings(settings);
  if (!isDemo && session.context !== settings.talkContext) {
    session.context = settings.talkContext;
    saveNow();
    paintSessionTitle();
  }
  applySettings();
  if (running) showNotice('新的設定會在下次開始聆聽時生效。');
  else ensurePrep();
});
$('copy-log').addEventListener('click', () => {
  const text = browserSttLog();
  dialog.close();
  if (!text) {
    showNotice('還沒有辨識紀錄。先用「瀏覽器內建」或「本機辨識」聽一段再複製。');
    return;
  }
  const report = `NeuroLive 辨識紀錄｜引擎 ${settings.engine}｜${navigator.userAgent}\n${text}`;
  navigator.clipboard.writeText(report).then(
    () => showNotice('辨識紀錄已複製，可以直接貼上。'),
    () => showNotice('無法複製到剪貼簿。'),
  );
});
$('clear').addEventListener('click', () => {
  if (running) {
    showNotice('請先停止聆聽再清空。');
  } else if (confirm('清空這一場的字幕、術語卡與重點？其他場次不受影響。這個動作無法復原。')) {
    stopDemo();
    resetSession();
  }
  dialog.close();
});

// ---------------------------------------------------------------- sessions

const sessionsDialog = $<HTMLDialogElement>('sessions');
const sList = $('s-list');
const sContext = $<HTMLTextAreaElement>('s-context');
const sessionTitle = $('session-title');

function paintSessionTitle(): void {
  sessionTitle.textContent = isDemo ? '' : titleFrom(session.context);
}

function show(next: Session): void {
  stopDemo();
  isDemo = false;
  session = next;
  resumeIds();
  cardBuffer = '';
  noteBuffer = '';
  // The talk description belongs to the session; settings hold the one in use.
  settings = { ...settings, talkContext: session.context };
  saveSettings(settings);
  hideNotice();
  renderAll();
  saveNow();
  paintSessionTitle();
  paintSpend();
  dropStalePrep();
}

function startNewSession(context: string): void {
  saveNow();
  const empty = !session.segs.length && !session.cards.length;
  // An untouched session is reused, so pressing "new" twice leaves no blank entries behind.
  show(empty ? { ...session, context, at: Date.now() } : blankSession(context));
  ensurePrep();
}

function openSession(id: string): void {
  if (id === session.id) return;
  saveNow();
  const found = asSession(readEntry(id));
  if (found) show(found);
  else showNotice('這個場次讀不出來。');
}

function deleteSession(id: string): void {
  index.list = index.list.filter((m) => m.id !== id);
  removeEntry(id, index);
  if (id !== session.id) return;
  const next = index.list[0] ? asSession(readEntry(index.list[0].id)) : null;
  show(next ?? blankSession(''));
}

function paintSessionList(): void {
  sList.replaceChildren();
  for (const meta of index.list) {
    const row = el('li', meta.id === session.id ? 'current' : '');
    const open = el('button', 'open');
    open.setAttribute('type', 'button');
    const when = new Date(meta.at).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    open.append(
      el('span', 'name', meta.title || '未命名的場次'),
      el('span', 'meta', `${when} · ${meta.count} 段${meta.cost ? ` · ${dollars(meta.cost)}` : ''}${meta.id === session.id ? ' · 目前' : ''}`),
    );
    open.addEventListener('click', () => {
      openSession(meta.id);
      sessionsDialog.close();
    });
    const remove = el('button', 'danger', '刪除');
    remove.setAttribute('type', 'button');
    remove.setAttribute('aria-label', `刪除「${meta.title || '未命名的場次'}」`);
    remove.addEventListener('click', () => {
      if (!confirm(`刪除「${meta.title || '未命名的場次'}」？裡面的字幕和重點會一起刪掉，無法復原。`)) return;
      deleteSession(meta.id);
      paintSessionList();
    });
    row.append(open, remove);
    sList.append(row);
  }
}

$('open-sessions').addEventListener('click', () => {
  if (running) {
    showNotice('請先停止聆聽，再開新的一場或切換場次。');
    return;
  }
  if (isDemo) {
    // The demo is not a session; put the real one back before listing them.
    stopDemo();
    resetSession();
  } else {
    saveNow();
  }
  sContext.value = '';
  paintSessionList();
  sessionsDialog.showModal();
});
$('s-new').addEventListener('click', () => {
  startNewSession(sContext.value);
  sessionsDialog.close();
});
$('s-close').addEventListener('click', () => sessionsDialog.close());
paintSessionTitle();
paintSpend();
paintPrep();

function scaleFont(step: number): void {
  settings.fontScale = Math.round(Math.max(0.7, Math.min(1.8, settings.fontScale + step)) * 10) / 10;
  saveSettings(settings);
  applySettings();
  follow();
}
$('smaller').addEventListener('click', () => scaleFont(-0.1));
$('larger').addEventListener('click', () => scaleFont(0.1));

// ---------------------------------------------------------------- boot

applySettings();
renderAll();
paintToggle();
