// Speech recognition built into the browser (Google's service in Chrome, Apple's
// dictation in Safari). Free
// and needs no key, at a price: no custom vocabulary, lower accuracy on
// specialist terms, and the browser ends a session whenever it likes, so this
// module keeps restarting it and stitches the pieces together.
import type { SttEvents, SttRun } from './stt';

interface SpeechResult {
  isFinal: boolean;
  [index: number]: { transcript: string };
}
interface SpeechResultEvent {
  resultIndex: number;
  results: { length: number; [index: number]: SpeechResult };
}
interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  /** Chrome: recognize on this device instead of sending audio to the service. */
  processLocally?: boolean;
  /** Chrome, on-device only: terms the recognizer should lean towards. */
  phrases?: unknown[];
  start(): void;
  stop(): void;
  abort(): void;
}
type Availability = 'available' | 'downloadable' | 'downloading' | 'unavailable';
interface LocalOptions {
  langs: string[];
  processLocally: boolean;
}
type RecognizerClass = (new () => Recognizer) & {
  available?: (options: LocalOptions) => Promise<Availability>;
  install?: (options: LocalOptions) => Promise<boolean>;
};
type PhraseClass = new (phrase: string, boost?: number) => unknown;

function phraseClass(): PhraseClass | undefined {
  return (window as unknown as { SpeechRecognitionPhrase?: PhraseClass }).SpeechRecognitionPhrase;
}

function recognizerClass(): RecognizerClass | undefined {
  const w = window as unknown as { SpeechRecognition?: RecognizerClass; webkitSpeechRecognition?: RecognizerClass };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export function browserSttAvailable(): boolean {
  return recognizerClass() !== undefined;
}

const LOCALES: Record<string, string> = { en: 'en-US', ja: 'ja-JP', ko: 'ko-KR' };

/**
 * What this browser lacks for recognizing on the device; empty when it can.
 * The list of terms to lean towards is a later addition to browsers and is not
 * required: without it the recognizer simply runs without the list.
 */
export function localSttMissing(): string[] {
  const found = recognizerClass();
  if (!found) return ['SpeechRecognition'];
  const missing: string[] = [];
  if (typeof found.available !== 'function') missing.push('SpeechRecognition.available');
  if (typeof found.install !== 'function') missing.push('SpeechRecognition.install');
  if (!('processLocally' in found.prototype)) missing.push('processLocally');
  return missing;
}

export function localSttSupported(): boolean {
  return localSttMissing().length === 0;
}

/** Whether the on-device recognizer here can be given a list of terms. */
export function localSttTakesTerms(): boolean {
  return typeof phraseClass() === 'function';
}

/** Makes sure the on-device model for this language is installed, downloading it if need be. */
export async function prepareLocalStt(lang: string, onDownload: () => void): Promise<void> {
  const found = recognizerClass();
  if (!found?.available || !found.install) throw new Error('這個瀏覽器不支援本機語音辨識，請用電腦版 Chrome。');
  const options: LocalOptions = { langs: [LOCALES[lang] ?? 'en-US'], processLocally: true };
  const status = await found.available(options);
  if (status === 'available') return;
  if (status === 'unavailable') throw new Error('這個瀏覽器沒有這個語言的本機辨識模型。請到設定改用「瀏覽器內建」。');
  onDownload();
  if (!(await found.install(options))) throw new Error('本機辨識模型下載失敗。請確認網路後再試，或到設定改用「瀏覽器內建」。');
}

/** For on-device recognition: terms to lean towards, the first group more strongly. */
export interface Hints {
  strong: string[];
  normal: string[];
}

const FATAL: Record<string, string> = {
  'not-allowed': '沒有麥克風或語音辨識權限。請在網址列的網站設定允許麥克風；iPad 另外要確認「設定 → 一般 → 鍵盤 → 啟用聽寫」已開啟。',
  'service-not-allowed': '這台裝置沒有開啟語音辨識。iPad：設定 → 一般 → 鍵盤，開啟「啟用聽寫」。Mac：系統設定 → 隱私權與安全性 → 麥克風，允許瀏覽器使用。',
  'audio-capture': '找不到麥克風。',
  'language-not-supported': '這個辨識方式不支援這個語言，請到設定換一種語音辨識。',
};

/**
 * Browsers differ in when they confirm text: some confirm each phrase at a
 * pause, others only when the session ends. Waiting for confirmation could
 * leave a minute of speech untranslated, so once enough unconfirmed words pile
 * up, all but the newest few (which may still be revised) are treated as final.
 */
/**
 * Chrome's recognizer sometimes goes deaf in the middle of a session: no more
 * results, and no error or end event either, for the better part of a minute.
 * A session that has given no sign of life for this long is replaced.
 */
const STALL_MS = 12_000;

export const COMMIT_AT = 26;
/** For a listener who would rather have the words sooner than settled. */
export const COMMIT_AT_FAST = 16;
const HOLD_BACK = 6;

export function startBrowserStt(lang: string, events: SttEvents, hints?: Hints, commitAt = COMMIT_AT): SttRun {
  const found = recognizerClass();
  if (!found) throw new Error('這個瀏覽器沒有內建語音辨識。');
  const Recognizer: RecognizerClass = found;

  // Japanese is written without spaces, so count characters instead of words.
  const spaced = lang !== 'ja';
  const scale = spaced ? 1 : 2.5;
  const units = (text: string): string[] => (spaced ? text.trim().split(/\s+/).filter(Boolean) : [...text.trim()]);
  const join = (parts: string[]): string => (parts.length ? (spaced ? ` ${parts.join(' ')}` : parts.join('')) : '');

  let wanted = true;
  let active = false;
  let current: Recognizer | null = null;
  let committed = new Map<number, string[]>(); // result index → units already emitted, normalized
  const norm = (unit: string): string => unit.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

  /**
   * How many leading units of a result repeat what was already emitted for it.
   * Recognizers revise words as they go, and some reuse a result slot for the
   * next utterance, so position alone cannot be trusted: counting on it would
   * silently drop the start of every new utterance.
   */
  function alreadyEmitted(done: string[], now: string[]): number {
    if (!done.length) return 0;
    const span = Math.min(done.length, now.length);
    let same = 0;
    for (let k = 0; k < span; k++) if (now[k] === done[k]) same++;
    if (same >= span * 0.6) return span; // the same text, grown or lightly revised
    const tail = done.slice(-3);
    for (let j = now.length - tail.length; j >= 0; j--) {
      if (tail.every((unit, k) => now[j + k] === unit)) return j + tail.length; // start was rewritten
    }
    return 0; // a new utterance in a reused slot
  }
  let pending = ''; // unconfirmed text that would be lost if the session ended now
  let startedAt = 0;
  let heardSomething = false;
  let quickFailures = 0;
  let stopped: (() => void) | null = null;
  let useHints = hints !== undefined;
  let lastSign = 0; // when the current session last started or produced a result
  let afterStall = false;

  function checkStall(): void {
    const stuck = current;
    if (!wanted || !stuck || Date.now() - lastSign < STALL_MS) return;
    lastSign = Date.now();
    afterStall = true;
    stuck.abort();
    // A session this far gone may not even report that it ended.
    setTimeout(() => {
      if (current !== stuck) return;
      stuck.onstart = stuck.onresult = stuck.onerror = stuck.onend = null;
      onEnd();
    }, 1500);
  }
  const watchdog = setInterval(checkStall, 2000);

  function fail(message: string): void {
    wanted = false;
    clearInterval(watchdog);
    current?.abort();
    events.onError(message);
    events.onState('error');
  }

  function onResult(event: SpeechResultEvent): void {
    heardSomething = true;
    lastSign = Date.now();
    let tentative = '';
    let firstOpen = true;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i]!;
      const parts = units(result[0]?.transcript ?? '');
      const now = parts.map(norm);
      const done = committed.get(i) ?? [];
      const skip = alreadyEmitted(done, now);
      // Text that shrank back keeps its record, so regrowing does not repeat it.
      const shrank = skip === now.length && now.length < done.length;
      if (result.isFinal) {
        const rest = join(parts.slice(skip));
        if (!shrank) committed.set(i, now);
        if (rest) events.onFinal(rest);
        events.onEndpoint();
      } else if (firstOpen) {
        firstOpen = false;
        let upTo = skip;
        if (parts.length - skip >= commitAt * scale) {
          upTo = parts.length - Math.round(HOLD_BACK * scale);
          events.onFinal(join(parts.slice(skip, upTo)));
        }
        if (!shrank) committed.set(i, now.slice(0, upTo));
        tentative += join(parts.slice(upTo));
      } else {
        tentative += join(parts);
      }
    }
    pending = tentative;
    events.onPartial(tentative, '');
  }

  function onEnd(): void {
    active = false;
    current = null;
    // A session that ends on its own may not confirm its last words; keep them.
    if (pending.trim()) {
      events.onFinal(pending);
      events.onEndpoint();
    }
    pending = '';
    events.onPartial('', '');
    committed = new Map();
    if (!wanted) {
      stopped?.();
      return;
    }
    quickFailures = !heardSomething && Date.now() - startedAt < 1500 ? quickFailures + 1 : 0;
    if (quickFailures >= 4) {
      fail('內建語音辨識一直無法啟動。請確認網路與聽寫設定，或到設定改用 Soniox。');
      return;
    }
    // Speech during the gap is lost, so restart at once unless the last start failed outright.
    setTimeout(begin, quickFailures || afterStall ? 400 : 50);
    afterStall = false;
  }

  function begin(): void {
    if (!wanted || active) return;
    const rec = new Recognizer();
    rec.lang = LOCALES[lang] ?? 'en-US';
    rec.continuous = true;
    rec.interimResults = true;
    rec.onstart = () => {
      active = true;
      lastSign = Date.now();
      events.onState('recording');
    };
    rec.onresult = onResult;
    if (hints) {
      rec.processLocally = true;
      const Phrase = phraseClass();
      if (useHints && Phrase) {
        try {
          rec.phrases = [
            ...hints.strong.map((term) => new Phrase(term, 7)),
            ...hints.normal.map((term) => new Phrase(term, 3)),
          ];
        } catch {
          useHints = false;
        }
      }
    }
    rec.onerror = ({ error }) => {
      if (error === 'phrases-not-supported' && useHints) {
        // The session ends; onEnd restarts it without the list.
        useHints = false;
        events.onError('這個本機辨識模型不接受名詞表，改為不帶名詞表繼續聆聽。');
        return;
      }
      const message = FATAL[error];
      if (message) fail(message);
      // "no-speech", "aborted" and "network" end the session; onEnd restarts it.
    };
    rec.onend = onEnd;
    current = rec;
    startedAt = Date.now();
    lastSign = startedAt;
    heardSomething = false;
    try {
      rec.start();
    } catch {
      current = null;
      setTimeout(onEnd, 400);
    }
  }

  events.onState('connecting');
  begin();

  return {
    stop() {
      wanted = false;
      clearInterval(watchdog);
      return new Promise<void>((resolve) => {
        const finish = () => {
          stopped = null;
          events.onState('stopped');
          resolve();
        };
        if (!current) return finish();
        stopped = finish;
        current.stop();
        setTimeout(() => stopped?.(), 2000);
      });
    },
    cancel() {
      wanted = false;
      clearInterval(watchdog);
      current?.abort();
      events.onState('canceled');
    },
    reconnect() {
      begin();
    },
  };
}
