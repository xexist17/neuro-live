import {
  AudioDeviceError,
  AudioPermissionError,
  AuthError,
  QuotaError,
  SonioxClient,
  type RealtimeResult,
  type Recording,
  type RecordingState,
  type TranscriptionContext,
} from '@soniox/client';
import type { LectureMic } from './audio';
import { DEFAULT_TERMS, parseTerms } from './glossary';
import type { Settings } from './settings';

const MODEL = 'stt-rt-v6';

export interface SttEvents {
  /** Newly finalized source-language text. */
  onFinal(text: string): void;
  /** Newly finalized translation text (only when the recognizer translates). */
  onFinalTranslation(text: string): void;
  /** Current unconfirmed tail, replaced on every update. */
  onPartial(source: string, translation: string): void;
  onEndpoint(): void;
  onState(state: RecordingState): void;
  onError(message: string): void;
  /** A fresh session replaced a dropped one; unconfirmed text is gone. */
  onRestart(): void;
}

/** What the app needs from a running recognizer, whichever engine is behind it. */
export interface SttRun {
  /** Ends the stream and resolves once the last words have been delivered. */
  stop(): Promise<void>;
  cancel(): void;
  /** Called when the page returns from the background, in case the session died meanwhile. */
  reconnect(): void;
}

export interface SttOptions {
  settings: Settings;
  mic: LectureMic;
  /** Have the recognizer translate, for use without a Claude key. */
  translate: boolean;
  /** Vocabulary prepared for this talk; ranked above the built-in list. */
  talkTerms?: string[];
  /** Test builds only: point the client at a local server. */
  wsUrl?: string;
}

const CONTEXT_BUDGET = 8000; // characters, across the talk description and the terms
const CONTEXT_TEXT_MAX = 3000;

function buildContext(settings: Settings, talkTerms: string[]): TranscriptionContext {
  const general = [
    { key: 'domain', value: 'Neurosurgery' },
    { key: 'setting', value: 'Medical conference lecture or hands-on surgical workshop' },
  ];
  // The service limits how much context a session may carry. The talk
  // description and the listener's own terms go first, then the terms prepared
  // for this talk; the built-in list fills what is left.
  const text = settings.talkContext.trim().slice(0, CONTEXT_TEXT_MAX);
  let room = CONTEXT_BUDGET - text.length;
  const terms: string[] = [];
  for (const term of parseTerms([settings.customTerms, ...talkTerms, ...DEFAULT_TERMS].join('\n'))) {
    room -= term.length + 2;
    if (room < 0) break;
    terms.push(term);
  }
  const context: TranscriptionContext = { general, terms };
  if (text) context.text = text;
  return context;
}

export function describeSttError(err: unknown): string {
  if (err instanceof AuthError) return 'Soniox API key 無效，請到設定檢查。';
  if (err instanceof QuotaError) return 'Soniox 額度用完或超過同時連線上限。';
  if (err instanceof AudioPermissionError) return '沒有麥克風權限，請在 Safari 的網站設定允許麥克風。';
  if (err instanceof AudioDeviceError) return '找不到麥克風。';
  const message = err instanceof Error ? err.message : String(err);
  return `語音辨識中斷：${message}`;
}

export function startStt(options: SttOptions, events: SttEvents): Recording {
  const { settings, mic } = options;
  const client = new SonioxClient({
    config: {
      api_key: settings.sonioxKey.trim(),
      ...(options.wsUrl ? { stt_ws_url: options.wsUrl } : {}),
    },
  });

  const auto = settings.sourceLang === 'auto';
  const recording = client.realtime.record({
    model: MODEL,
    audio_format: 'pcm_s16le',
    sample_rate: mic.sampleRate,
    num_channels: 1,
    ...(auto ? { enable_language_identification: true } : { language_hints: [settings.sourceLang] }),
    enable_endpoint_detection: true,
    context: buildContext(settings, options.talkTerms ?? []),
    ...(options.translate ? { translation: { type: 'one_way' as const, target_language: 'zh' } } : {}),
    source: mic,
    // Conference Wi-Fi drops; keep the same stream when possible, else start a new one.
    auto_reconnect: true,
    max_reconnect_attempts: 8,
  });

  recording.on('result', (result: RealtimeResult) => {
    let partialSource = '';
    let partialTranslation = '';
    for (const token of result.tokens) {
      const isTranslation = token.translation_status === 'translation';
      if (token.is_final) {
        if (isTranslation) events.onFinalTranslation(token.text);
        else events.onFinal(token.text);
      } else if (isTranslation) {
        partialTranslation += token.text;
      } else {
        partialSource += token.text;
      }
    }
    events.onPartial(partialSource, partialTranslation);
  });
  recording.on('endpoint', () => events.onEndpoint());
  recording.on('state_change', ({ new_state }) => events.onState(new_state));
  recording.on('session_restart', () => events.onRestart());
  recording.on('error', (err) => events.onError(describeSttError(err)));
  return recording;
}
