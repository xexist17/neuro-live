// Speech recognition built into the browser (Safari's dictation on iPad). Free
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
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognizerClass = new () => Recognizer;

function recognizerClass(): RecognizerClass | undefined {
  const w = window as unknown as { SpeechRecognition?: RecognizerClass; webkitSpeechRecognition?: RecognizerClass };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export function browserSttAvailable(): boolean {
  return recognizerClass() !== undefined;
}

const LOCALES: Record<string, string> = { en: 'en-US', ja: 'ja-JP', ko: 'ko-KR' };

const FATAL: Record<string, string> = {
  'not-allowed': '沒有語音辨識權限。請允許 Safari 使用麥克風與語音辨識，並確認 iPad 設定裡的「聽寫」已開啟。',
  'service-not-allowed': '這台裝置沒有開啟語音辨識。請到 iPad 設定 → 一般 → 鍵盤，開啟「啟用聽寫」。',
  'audio-capture': '找不到麥克風。',
  'language-not-supported': '內建語音辨識不支援這個語言，請到設定改用 Soniox。',
};

/**
 * Browsers differ in when they confirm text: some confirm each phrase at a
 * pause, others only when the session ends. Waiting for confirmation could
 * leave a minute of speech untranslated, so once enough unconfirmed words pile
 * up, all but the newest few (which may still be revised) are treated as final.
 */
const COMMIT_AT = 26;
const HOLD_BACK = 6;

export function startBrowserStt(lang: string, events: SttEvents): SttRun {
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
  let committed = new Map<number, number>(); // result index → units already emitted
  let pending = ''; // unconfirmed text that would be lost if the session ended now
  let startedAt = 0;
  let heardSomething = false;
  let quickFailures = 0;
  let stopped: (() => void) | null = null;

  function fail(message: string): void {
    wanted = false;
    current?.abort();
    events.onError(message);
    events.onState('error');
  }

  function onResult(event: SpeechResultEvent): void {
    heardSomething = true;
    let tentative = '';
    let firstOpen = true;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i]!;
      const parts = units(result[0]?.transcript ?? '');
      const done = committed.get(i) ?? 0;
      if (result.isFinal) {
        const rest = join(parts.slice(done));
        committed.set(i, parts.length);
        if (rest) events.onFinal(rest);
        events.onEndpoint();
      } else if (firstOpen) {
        firstOpen = false;
        let upTo = done;
        if (parts.length - done >= COMMIT_AT * scale) {
          upTo = parts.length - Math.round(HOLD_BACK * scale);
          committed.set(i, upTo);
          events.onFinal(join(parts.slice(done, upTo)));
        }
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
    setTimeout(begin, 200);
  }

  function begin(): void {
    if (!wanted || active) return;
    const rec = new Recognizer();
    rec.lang = LOCALES[lang] ?? 'en-US';
    rec.continuous = true;
    rec.interimResults = true;
    rec.onstart = () => {
      active = true;
      events.onState('recording');
    };
    rec.onresult = onResult;
    rec.onerror = ({ error }) => {
      const message = FATAL[error];
      if (message) fail(message);
      // "no-speech", "aborted" and "network" end the session; onEnd restarts it.
    };
    rec.onend = onEnd;
    current = rec;
    startedAt = Date.now();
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
      current?.abort();
      events.onState('canceled');
    },
    reconnect() {
      begin();
    },
  };
}
