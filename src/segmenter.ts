// Cuts the recognizer's continuous stream of finalized text into caption-sized
// segments. A lecturer can talk for a minute without the recognizer reporting a
// pause, so waiting for pauses alone would leave the translation far behind;
// cutting at sentence ends keeps each caption a few seconds long.

const SOFT_LIMIT = 140; // past this, cut at the next sentence end
const MIN_PIECE = 40; // don't split off pieces shorter than this

/** How long a fragment has to be before a pause alone makes it a caption. */
export interface Patience {
  short: number; // characters; anything shorter waits to join what follows
  holdMs: number; // how long it waits
  hard: number; // characters; past this, cut at a clause or word break without waiting for a sentence end
}

/** For a recognizer that punctuates and reports real pauses. */
export const BRISK: Patience = { short: 24, holdMs: 2500, hard: 320 };
/**
 * For the browser's recognizer, which reports a "pause" every few words and
 * mishears more: longer captions give the translator enough around a misheard
 * word to work out what it was. It rarely punctuates, so a speaker who does
 * not pause goes uncaptioned until the hard limit, some twenty seconds.
 */
export const PATIENT: Patience = { short: 90, holdMs: 3500, hard: 320 };
/**
 * The same, for a listener who would rather not wait: a non-stop speaker is
 * cut after about ten seconds. The caption has less to go on, so a segment cut
 * this way is looked at again once the words after it are in.
 */
export const PATIENT_FAST: Patience = { short: 90, holdMs: 3500, hard: 170 };

const SENTENCE_END = /[.?!][)"'\]]?\s|[。？！]/g;
const CLAUSE_BREAK = /[,;:]\s|[，；、]/g;
// Words a speaker starts a new clause with, for text that has no punctuation at all.
const CLAUSE_START = /\s(?=(?:so|then|but|because|now|okay|which|when|once|if)\s)/gi;

function lastMatchEnd(text: string, pattern: RegExp, from: number): number {
  pattern.lastIndex = from;
  let end = -1;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) end = m.index + m[0].length;
  return end;
}

export class Segmenter {
  private buffer = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  patience: Patience = BRISK;

  /** `midSentence` is set when the text was cut for length alone, not at a pause or a sentence end. */
  constructor(private readonly emit: (text: string, midSentence: boolean) => void) {}

  /** Finalized text not yet emitted, for the live line. */
  get pending(): string {
    return this.buffer;
  }

  push(text: string): void {
    this.buffer += text;
    this.clearTimer();
    for (;;) {
      if (this.buffer.length < SOFT_LIMIT) return;
      let cut = lastMatchEnd(this.buffer, SENTENCE_END, MIN_PIECE);
      const hard = this.patience.hard;
      let midSentence = false;
      if (cut < 0 && this.buffer.length >= hard) {
        midSentence = true;
        cut = lastMatchEnd(this.buffer, CLAUSE_BREAK, MIN_PIECE);
        if (cut < 0) cut = lastMatchEnd(this.buffer.slice(0, hard), CLAUSE_START, MIN_PIECE);
        if (cut < 0) cut = this.buffer.lastIndexOf(' ', hard) + 1;
        if (cut <= 0) cut = hard;
      }
      if (cut < 0) return;
      this.cutAt(cut, midSentence);
    }
  }

  /** The recognizer detected that the speaker paused. */
  endpoint(): void {
    this.clearTimer();
    const text = this.buffer.trim();
    if (!text) return;
    if (text.length >= this.patience.short) {
      this.flush();
    } else {
      // "Okay." "So…" — let it ride along with the next sentence if one comes soon.
      this.timer = setTimeout(() => this.flush(), this.patience.holdMs);
    }
  }

  flush(): void {
    this.clearTimer();
    if (this.buffer.trim()) this.cutAt(this.buffer.length);
    else this.buffer = '';
  }

  reset(): void {
    this.clearTimer();
    this.buffer = '';
  }

  private cutAt(index: number, midSentence = false): void {
    const piece = this.buffer.slice(0, index).trim();
    this.buffer = this.buffer.slice(index);
    if (piece) this.emit(piece, midSentence);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
