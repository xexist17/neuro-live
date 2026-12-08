// A canned excerpt that plays through the real UI, so the layout can be judged
// on the device before any API key exists. Nothing here touches the network.

export interface DemoStage {
  setLive(firm: string, tentative: string): void;
  addSegment(source: string): { setTranslation(text: string, done: boolean): void };
  addTermCard(term: string, zh: string, note: string): void;
  addRecap(text: string): void;
}

interface Line {
  en: string;
  zh: string;
  card?: [term: string, zh: string, note: string];
}

const LINES: Line[] = [
  {
    en: 'So, chronic subdural hematoma. We all know the problem: you do a burr hole, the patient looks great, and a month later they are back.',
    zh: 'Chronic subdural hematoma 的問題大家都知道：做完 burr hole 病人恢復得很好，結果一個月後又回來了。',
  },
  {
    en: 'Recurrence after surgical evacuation runs somewhere between ten and twenty percent in most series.',
    zh: '多數 series 裡，手術引流後的復發率大約落在 10% 到 20%。',
  },
  {
    en: 'The idea behind MMA embolization is that the membranes are fed by the middle meningeal artery, so if you cut off that supply, the hematoma stops reaccumulating.',
    zh: 'MMA embolization 的想法是：hematoma 的 membrane 靠 middle meningeal artery 供血，把這條血流阻斷，血腫就不會再積回來。',
  },
  {
    en: 'In the EMBOLISE trial, adding Onyx embolization to surgery cut reoperation for recurrence from eleven point three percent to four point one percent at ninety days.',
    zh: 'EMBOLISE trial 裡，手術再加上 Onyx embolization，90 天內因復發而再次手術的比例從 11.3% 降到 4.1%。',
    card: ['EMBOLISE', '臨床試驗', '2024 年發表的 RCT：手術合併 Onyx 栓塞 MMA，降低慢性 SDH 復發再手術率。'],
  },
  {
    en: 'Before you inject, always look for the dangerous anastomoses: the petrosal branch to the facial nerve, and the ophthalmic collaterals.',
    zh: '打藥之前一定要先找 dangerous anastomoses：供應 facial nerve 的 petrosal branch，以及通往 ophthalmic artery 的 collateral。',
    card: ['Dangerous anastomoses', '危險吻合', 'MMA 與眼動脈、顏面神經供血之間的交通支，誤栓可能造成失明或顏面神經麻痺。'],
  },
];

const RECAP = [
  '• Chronic SDH 做完 burr hole 後，復發率約 10–20%。',
  '• MMA embolization 的原理：阻斷供應 hematoma membrane 的血流。',
  '• EMBOLISE trial：手術加 Onyx 栓塞，90 天再手術率 11.3% → 4.1%。',
  '• 現在講到：注射前要先確認 dangerous anastomoses。',
].join('\n');

/** Plays the excerpt; resolves when finished or when `signal` aborts. */
export async function runDemo(stage: DemoStage, signal: AbortSignal): Promise<void> {
  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });

  for (const line of LINES) {
    const words = line.en.split(' ');
    for (let i = 1; i <= words.length; i++) {
      if (signal.aborted) return;
      // The recognizer confirms words a little behind the newest ones.
      const firm = words.slice(0, Math.max(0, i - 3)).join(' ');
      const tentative = words.slice(Math.max(0, i - 3), i).join(' ');
      stage.setLive(firm, (firm ? ' ' : '') + tentative);
      await wait(110);
    }
    if (signal.aborted) return;
    stage.setLive('', '');
    const row = stage.addSegment(line.en);
    await wait(350);
    for (let i = 4; i < line.zh.length; i += 4) {
      if (signal.aborted) return;
      row.setTranslation(line.zh.slice(0, i), false);
      await wait(40);
    }
    row.setTranslation(line.zh, true);
    if (line.card) {
      await wait(500);
      if (signal.aborted) return;
      stage.addTermCard(...line.card);
    }
    await wait(500);
  }
  if (signal.aborted) return;
  await wait(600);
  if (!signal.aborted) stage.addRecap(RECAP);
}
