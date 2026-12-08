// Cuts the recognizer's continuous stream of finalized text into caption-sized
// segments. A lecturer can talk for a minute without the recognizer reporting a
// pause, so waiting for pauses alone would leave the translation far behind;
// cutting at sentence ends keeps each caption a few seconds long.

const SOFT_LIMIT = 140; // past this, cut at the next sentence end
const HARD_LIMIT = 320; // past this, cut at any clause or word break
const MIN_PIECE = 40; // don't split off pieces shorter than this
const SHORT = 24; // a fragment this short waits briefly to join what follows
const SHORT_HOLD_MS = 2500;

const SENTENCE_END = /[.?!][)"'\]]?\s|[。？！]/g;
const CLAUSE_BREAK = /[,;:]\s|[，；、]/g;

function lastMatchEnd(text: string, pattern: RegExp, from: number): number {
  pattern.lastIndex = from;
  let end = -1;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) end = m.index + m[0].length;
  return end;
}

export class Segmenter {
  private buffer = '';
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly emit: (text: string) => void) {}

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
      if (cut < 0 && this.buffer.length >= HARD_LIMIT) {
        cut = lastMatchEnd(this.buffer, CLAUSE_BREAK, MIN_PIECE);
        if (cut < 0) cut = this.buffer.lastIndexOf(' ', HARD_LIMIT) + 1;
        if (cut <= 0) cut = HARD_LIMIT;
      }
      if (cut < 0) return;
      this.cutAt(cut);
    }
  }

  /** The recognizer detected that the speaker paused. */
  endpoint(): void {
    this.clearTimer();
    const text = this.buffer.trim();
    if (!text) return;
    if (text.length >= SHORT) {
      this.flush();
    } else {
      // "Okay." "So…" — let it ride along with the next sentence if one comes soon.
      this.timer = setTimeout(() => this.flush(), SHORT_HOLD_MS);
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

  private cutAt(index: number): void {
    const piece = this.buffer.slice(0, index).trim();
    this.buffer = this.buffer.slice(index);
    if (piece) this.emit(piece);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
