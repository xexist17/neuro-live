// End-to-end check of the built app in Chromium with a fake microphone and
// local stand-ins for both services. Run with: npm test
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { startMockLlm, startMockStt, startStatic } from './mock-servers.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const SHOTS = process.env.SHOTS_DIR;

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`  ok  ${name}`);
  } catch (err) {
    results.push([false, name]);
    console.log(`FAIL  ${name}\n      ${String(err.message).split('\n').join('\n      ')}`);
  }
}

// ---- segmenter (pure logic, no browser)

await build({ entryPoints: ['src/segmenter.ts'], outfile: 'dist-dev/segmenter.test.mjs', format: 'esm', logLevel: 'silent' });
const { Segmenter } = await import('../dist-dev/segmenter.test.mjs');

await check('segmenter: cuts long speech at sentence ends, holds short fragments', async () => {
  const out = [];
  const seg = new Segmenter((t) => out.push(t));
  seg.push('This is the first sentence of the talk and it is fairly long. ');
  assert.equal(out.length, 0, 'below the soft limit nothing is cut');
  seg.push('Here is a second sentence that pushes the buffer past the limit for sure. And a third that is unfinished');
  assert.equal(out.length, 1);
  assert.ok(out[0].endsWith('for sure.'), out[0]);
  assert.equal(seg.pending.trim(), 'And a third that is unfinished');
  seg.endpoint();
  assert.equal(out.length, 2, 'a pause flushes what is left');

  seg.push('Okay.');
  seg.endpoint();
  assert.equal(out.length, 2, 'a short fragment waits');
  seg.push(' Now the next point is about patient selection.');
  seg.endpoint();
  assert.equal(out.at(-1), 'Okay. Now the next point is about patient selection.');

  seg.push('word '.repeat(80));
  assert.ok(out.at(-1).length <= 320, 'unpunctuated speech is still cut');
  assert.ok(seg.pending.length < 140);
});

// ---- browser

const [site, stt, llm] = await Promise.all([startStatic('dist-dev'), startMockStt(), startMockLlm()]);
const browser = await chromium.launch({
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
});

async function open(settings, { viewport = { width: 1180, height: 820 }, mocks = true } = {}) {
  const context = await browser.newContext({ viewport, acceptDownloads: true, colorScheme: 'dark' });
  await context.addInitScript((s) => {
    if (s && !localStorage.getItem('neurolive.settings.v1')) localStorage.setItem('neurolive.settings.v1', JSON.stringify(s));
  }, settings);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(mocks ? `${site.url}/?stt=${encodeURIComponent(stt.url)}&llm=${encodeURIComponent(llm.url)}` : site.url);
  return { context, page, errors };
}

const texts = (page, selector) => page.$$eval(selector, (nodes) => nodes.map((n) => n.textContent));
const resetMocks = () => {
  Object.assign(stt.state, { config: null, audioBytes: 0, ended: false });
  llm.requests.length = 0;
};

await check('Claude run: audio streams, captions translate, cards, recap, explain, export, restore', async () => {
  resetMocks();
  const { context, page, errors } = await open({ sonioxKey: 'soniox-test', anthropicKey: 'claude-test', model: 'claude-opus-5-5' });
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg .zh:not(.pending)').length >= 4, null, { timeout: 15000 });

  // What the recognizer was asked for.
  const config = stt.state.config;
  assert.equal(stt.state.protocols[1], 'soniox-test', 'key travels in the WebSocket handshake');
  assert.equal(config.model, 'stt-rt-v6');
  assert.equal(config.audio_format, 'pcm_s16le');
  assert.equal(config.num_channels, 1);
  assert.ok([16000, 44100, 48000].includes(config.sample_rate), `sample rate ${config.sample_rate}`);
  assert.deepEqual(config.language_hints, ['en']);
  assert.equal(config.enable_endpoint_detection, true);
  assert.equal(config.translation, undefined, 'Claude translates, so the recognizer does not');
  assert.ok(config.context.terms.length > 250, `${config.context.terms.length} terms`);
  assert.ok(config.context.terms.includes('MMA embolization'));
  assert.ok(config.context.terms.includes('GSPN') && config.context.terms.includes('dura propria'), 'skull base terms sent');
  const contextChars = config.context.terms.join(', ').length + (config.context.text ?? '').length;
  assert.ok(contextChars <= 8000, `recognizer context ${contextChars} chars`);
  assert.ok(stt.state.audioBytes > 8000, 'microphone audio reached the recognizer');

  // Captions.
  const zh = await texts(page, '.seg .zh');
  const en = await texts(page, '.seg .en');
  assert.equal(en.length, 4, `segments: ${JSON.stringify(en)}`);
  assert.ok(en[0].startsWith('Recurrence after burr hole'));
  assert.ok(en[3].startsWith('Okay. We use a dual lumen balloon'), 'short fragment merged into the next sentence');
  assert.ok(zh.every((t) => t.startsWith('【譯】')), JSON.stringify(zh));
  assert.equal(await page.textContent('#status-text'), '聆聽中');

  // What Claude was asked.
  const translateReq = llm.requests.find((r) => r.body.system[0].text.includes('live captions'));
  assert.equal(translateReq.headers.authorization, 'Bearer claude-test');
  assert.equal(translateReq.body.model, 'claude-opus-5-5');
  assert.equal(translateReq.body.stream, true);
  assert.equal(translateReq.body.fallbacks, 'default');
  assert.match(translateReq.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.deepEqual(translateReq.body.output_config, { effort: 'low' });
  assert.equal(translateReq.body.thinking, undefined);
  assert.deepEqual(translateReq.body.system[0].cache_control, { type: 'ephemeral' });
  assert.ok(translateReq.body.system[0].text.includes("Meckel's cave"), 'translator gets the vocabulary');
  assert.ok(translateReq.body.system[0].text.includes('〔聽不清〕'), 'translator told how to mark what it could not hear');
  const later = llm.requests.filter((r) => r.body.system[0].text.includes('live captions')).at(-1);
  assert.ok(later.body.messages[0].content.includes('<earlier_segments>'), 'later segments carry context');

  // Stop: the stream is ended properly, leftover text is flushed, cards are made.
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  assert.equal(stt.state.ended, true);
  assert.equal(await page.textContent('#toggle'), '開始聆聽');
  await page.waitForSelector('.card.term', { timeout: 5000 });
  assert.deepEqual(await texts(page, '.card.term .term'), ['EMBOLISE']);
  const cardsReq = llm.requests.find((r) => r.body.system[0].text.includes('term cards'));
  assert.equal(cardsReq.body.output_config.format.type, 'json_schema');
  assert.equal(cardsReq.body.output_config.effort, 'low');

  // Recap and explain work after stopping.
  await page.click('#recap');
  await page.waitForFunction(() => document.querySelector('.card.recap .note')?.textContent.includes('EMBOLISE trial'));
  await page.click('.seg:nth-child(3)');
  await page.waitForFunction(() => document.querySelector('.seg:nth-child(3) .explain')?.textContent.includes('危險吻合'));
  await page.click('.seg:nth-child(3)');
  assert.equal(await page.isHidden('.seg:nth-child(3) .explain'), true, 'tapping again folds the explanation');

  if (SHOTS) await page.screenshot({ path: `${SHOTS}/run-landscape.png` });

  // Export.
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const markdown = await readFile(await download.path(), 'utf8');
  assert.match(download.suggestedFilename(), /^neurolive-\d{12}\.md$/);
  for (const expected of ['## 重點筆記', '## 重點回顧', '## 術語', '**EMBOLISE**', '## 逐段字幕', '> Recurrence after burr hole', '解釋：']) {
    assert.ok(markdown.includes(expected), `export contains ${expected}`);
  }

  // A reload keeps the transcript.
  await page.waitForTimeout(1000);
  await page.reload();
  assert.equal((await texts(page, '.seg .en')).length, 4);
  assert.equal((await texts(page, '.card')).length, 3, 'term card, running notes and recap all restored');
  assert.deepEqual(errors, []);
  await context.close();
});

await check('Haiku: low effort with thinking left on, no server-side fallback', async () => {
  resetMocks();
  const { context, page } = await open({ sonioxKey: 'soniox-test', anthropicKey: 'claude-test', model: 'claude-haiku-5-5' });
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg .zh:not(.pending)').length >= 1, null, { timeout: 15000 });
  const req = llm.requests[0];
  assert.equal(req.body.model, 'claude-haiku-5-5');
  assert.equal(req.body.thinking, undefined);
  assert.equal(req.body.output_config.effort, 'low');
  assert.equal(req.body.fallbacks, undefined);
  assert.equal(req.headers['anthropic-beta'], undefined);
  await context.close();
});

await check('no Claude key: recognizer translates, output converted to Traditional Chinese', async () => {
  resetMocks();
  const { context, page, errors } = await open({ sonioxKey: 'soniox-test', anthropicKey: '' }, { viewport: { width: 820, height: 1180 } });
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg').length >= 5 && document.querySelector('.seg:last-child .zh').textContent.includes('球囊'), null, { timeout: 15000 });
  assert.deepEqual(stt.state.config.translation, { type: 'one_way', target_language: 'zh' });
  const zh = await texts(page, '.seg .zh');
  const en = await texts(page, '.seg .en');
  assert.equal(zh[0], '慢性硬腦膜下血腫鑽孔引流後的復發率在多數系列中為百分之十到二十。');
  assert.ok(en[1].startsWith('In the EMBOLISE trial'));
  assert.ok(zh[1].includes('EMBOLISE 試驗'));
  assert.equal(llm.requests.length, 0, 'nothing is sent to Claude');
  assert.equal(await page.textContent('#status-text'), '聆聽中（內建翻譯）');
  assert.equal(await page.isHidden('.side'), true, 'side panel is folded away without a Claude key');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/soniox-portrait.png` });
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  assert.deepEqual(errors, []);
  await context.close();
});

await check('bad Claude key: one clear notice, captions fall back to the original text', async () => {
  resetMocks();
  const { context, page } = await open({ sonioxKey: 'soniox-test', anthropicKey: 'bad-key' });
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg .zh.failed').length >= 3, null, { timeout: 15000 });
  assert.ok((await page.textContent('#notice-text')).includes('Claude API key 無效'));
  assert.ok(llm.requests.length <= 3, `stopped calling after the key was rejected (${llm.requests.length} calls)`);
  assert.equal(await page.textContent('#status-text'), '聆聽中', 'recognition keeps going');
  await page.click('#toggle');
  await context.close();
});

await check('a model that declines: the request goes to another model, which takes over after two in a row', async () => {
  resetMocks();
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'refuse-haiku', model: 'claude-haiku-5-5', autoCards: false, autoNotes: false });
  await page.addInitScript(fakeSkullBaseTalk);
  await page.reload();
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg .zh:not(.pending)').length === 3, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#notice-text').textContent.includes('改由 Claude Opus 5.5 翻譯'));
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  await page.waitForTimeout(600);
  const shown = await texts(page, '.seg .zh');
  assert.ok(shown.every((t) => t && !t.includes('沒有翻譯')), `captions ${JSON.stringify(shown)}`);
  const models = llm.requests.map((r) => r.body.model);
  assert.equal(models[0], 'claude-haiku-5-5');
  assert.ok(models.includes('claude-opus-5-5'));
  assert.ok(models.filter((m) => m === 'claude-haiku-5-5').length <= 3, `asked ${models}`);
  assert.equal(models.at(-1), 'claude-opus-5-5', 'the model that answers is asked directly from then on');
  assert.deepEqual(errors, []);
  await context.close();

  // Every model declines: the original text stays, and the notice names the classifier's category.
  resetMocks();
  const all = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'refuse-claude', autoCards: false, autoNotes: false });
  await all.page.addInitScript(fakeSkullBaseTalk);
  await all.page.reload();
  await all.page.click('#toggle');
  await all.page.waitForFunction(() => document.querySelector('#notice-text').textContent.includes('模型拒絕處理這段內容（分類：bio）'), null, { timeout: 15000 });
  await all.page.waitForFunction(() => document.querySelectorAll('.seg').length === 3, null, { timeout: 15000 });
  assert.ok((await texts(all.page, '.seg .en'))[0].includes('GSPN'));
  assert.deepEqual([...new Set(llm.requests.map((r) => r.body.model))].sort(), ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  await all.context.close();
});

await check('bad Soniox key: explains and returns to idle', async () => {
  resetMocks();
  const { context, page } = await open({ sonioxKey: 'bad-key', anthropicKey: '' });
  await page.click('#toggle');
  await page.waitForFunction(() => !document.querySelector('#notice').hidden, null, { timeout: 15000 });
  assert.ok((await page.textContent('#notice-text')).includes('Soniox API key 無效'));
  await page.waitForFunction(() => document.querySelector('#toggle').textContent === '開始聆聽');
  assert.equal(await page.textContent('#status-text'), '已中斷');
  await context.close();
});

await check('first run: start opens settings; saved settings persist; demo plays without network', async () => {
  resetMocks();
  const { context, page, errors } = await open(null);
  await page.click('#toggle');
  assert.equal(await page.evaluate(() => document.querySelector('#settings').open), true);
  await page.fill('#f-soniox', 'abc');
  await page.selectOption('#f-model', 'claude-haiku-5-5');
  await page.fill('#f-context', 'MMA embolization workshop');
  await page.click('#settings-form button[type=submit]');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neurolive.settings.v1')));
  assert.equal(saved.sonioxKey, 'abc');
  assert.equal(saved.model, 'claude-haiku-5-5');
  assert.equal(saved.talkContext, 'MMA embolization workshop');

  await page.click('#demo');
  await page.waitForSelector('.card.recap', { timeout: 60000 });
  assert.equal((await texts(page, '.seg')).length, 5);
  assert.equal((await texts(page, '.card.term')).length, 2);
  assert.equal(stt.state.config, null);
  assert.equal(llm.requests.length, 0);
  const kept = await page.evaluate(() => {
    const index = JSON.parse(localStorage.getItem('neurolive.sessions.v1'));
    return JSON.parse(localStorage.getItem(`neurolive.session.${index.current}`)).segs.length;
  });
  assert.equal(kept, 0, 'demo is not saved');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/demo-landscape.png` });
  await page.click('#larger');
  await page.click('#larger');
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--scale')), '1.2');
  assert.deepEqual(errors, []);
  await context.close();
});

// A scripted stand-in for the browser's own recognizer. Session 1 confirms one
// sentence, then keeps a long one unconfirmed and ends without confirming it;
// session 2 (after the app restarts it) confirms a third.
function fakeSpeechRecognition() {
  const LONG = Array.from({ length: 40 }, (_, i) => `word${i + 1}`).join(' ');
  let sessions = 0;
  window.__micRequests = 0;
  const realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = (c) => { window.__micRequests += 1; return realGetUserMedia(c); };
  const result = (transcript, isFinal) => ({ isFinal, length: 1, 0: { transcript } });
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      const session = ++sessions;
      window.__recognizerLang = this.lang;
      const emit = (results, resultIndex) => this.onresult?.({ resultIndex, results });
      const steps = session === 1
        ? [
            () => this.onstart?.(),
            () => emit([result('Recurrence after burr hole', false)], 0),
            () => emit([result('Recurrence after burr hole evacuation runs between ten and twenty percent.', true)], 0),
            ...[8, 16, 24, 32, 40].map((n) => () =>
              emit([result('Recurrence after burr hole evacuation runs between ten and twenty percent.', true), result(LONG.split(' ').slice(0, n).join(' '), false)], 1)),
            () => this.onend?.(),
          ]
        : session === 2
          ? [
              () => this.onstart?.(),
              () => emit([result('Before you inject always look for the dangerous anastomoses.', true)], 0),
            ]
          : [() => this.onstart?.()];
      steps.forEach((step, i) => setTimeout(step, 40 * (i + 1)));
    }
    stop() { setTimeout(() => this.onend?.(), 20); }
    abort() { setTimeout(() => this.onend?.(), 20); }
  };
}

const SPOKEN = ['Recurrence after burr hole evacuation runs between ten and twenty percent.',
  Array.from({ length: 40 }, (_, i) => `word${i + 1}`).join(' '),
  'Before you inject always look for the dangerous anastomoses.'].join(' ');

await check('built-in recognizer + Claude: no Soniox, every word kept once across a restart, translated', async () => {
  resetMocks();
  const before = stt.state.connections;
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'claude-test', model: 'claude-haiku-5-5' });
  await page.addInitScript(fakeSpeechRecognition);
  await page.reload();
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#segments').textContent.includes('anastomoses'), null, { timeout: 15000 });
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  await page.waitForFunction(() => document.querySelectorAll('.seg .zh.pending').length === 0);
  const en = (await texts(page, '.seg .en')).join(' ').replace(/\s+/g, ' ').trim();
  assert.equal(en, SPOKEN, 'transcript is complete, in order, with nothing repeated');
  assert.ok((await texts(page, '.seg .zh')).every((t) => t.startsWith('【譯】')));
  assert.equal(stt.state.connections, before, 'Soniox was never contacted');
  assert.equal(await page.evaluate(() => window.__micRequests), 0, 'the app does not open the microphone itself');
  assert.equal(await page.evaluate(() => window.__recognizerLang), 'en-US');
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.meter')).visibility), 'hidden');
  assert.deepEqual(errors, []);
  await context.close();
});

// Three confirmed sentences, the first with a misheard phrase in it.
function fakeSkullBaseTalk() {
  const LINES = [
    'You begin by locating the GSPN and then you kill the funeral home from lateral to medial along its whole length.',
    'You do not have to expose it completely but the petrous carotid sits right underneath so stay shallow there.',
    'Once the dura is elevated you can see V3 at the foramen ovale and the middle meningeal artery at spinosum.',
  ];
  const result = (transcript) => ({ isFinal: true, length: 1, 0: { transcript } });
  let started = false;
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      setTimeout(() => this.onstart?.(), 20);
      if (started) return;
      started = true;
      LINES.forEach((_, i) => setTimeout(() =>
        this.onresult?.({ resultIndex: i, results: LINES.slice(0, i + 1).map(result) }), 150 * (i + 1)));
    }
    stop() { setTimeout(() => this.onend?.(), 20); }
    abort() { setTimeout(() => this.onend?.(), 20); }
  };
}

await check('Claude only: an unsure caption is settled by what came next; running notes are written', async () => {
  resetMocks();
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'claude-test' });
  await page.addInitScript(fakeSkullBaseTalk);
  await page.reload();
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg').length === 3, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('.seg .zh').textContent === '找到 GSPN 後，由外往內剝離 dura propria', null, { timeout: 15000 });
  const captions = llm.requests.filter((r) => r.body.system[0].text.includes('live captions'));
  const second = captions.filter((r) => r.body.messages[0].content.includes('<what_came_next>'));
  assert.equal(second.length, 1, 'only the unsure caption got a second look');
  assert.ok(second[0].body.messages[0].content.includes('funeral home'));
  assert.ok(second[0].body.messages[0].content.split('<what_came_next>')[1].includes('petrous carotid'));
  assert.equal(captions.length, 4, 'three captions and one second look');
  assert.equal((await texts(page, '.seg .en'))[0].includes('funeral home'), true, 'the raw text stays visible');
  assert.equal(await page.locator('.card.notes').count(), 0, 'no notes yet: not enough said');
  await page.click('#toggle');
  await page.waitForSelector('.card.notes');
  assert.ok((await texts(page, '.card.notes .note'))[0].includes('dura propria'));
  const notesReq = llm.requests.find((r) => r.body.system[0].text.includes('running notes'));
  assert.ok(notesReq.body.messages[0].content.includes('foramen ovale'), 'notes are written from the transcript');
  assert.deepEqual(errors, []);

  // With the option off, no notes are requested.
  await page.click('#open-settings');
  await page.uncheck('#f-notes');
  await page.click('#settings-form button[type=submit]');
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('neurolive.settings.v1')).autoNotes);
  assert.equal(stored, false);
  await context.close();
});

await check('spending: each call is costed from its token counts and counted down from the entered balance', async () => {
  resetMocks();
  // The stand-in reports 1,000 input, 3,000 cache-read and 200 output tokens per call.
  const perCall = { 'claude-opus-5-5': (1000 * 4 + 3000 * 0.2 + 200 * 20) / 1e6, 'claude-haiku-5-5': (1000 * 0.1 + 3000 * 0.01 + 200 * 0.5) / 1e6 };
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'claude-test', model: 'claude-opus-5-5' });
  await page.addInitScript(fakeSkullBaseTalk);
  await page.reload();
  assert.equal(await page.isVisible('#spend'), false, 'nothing shown before anything is spent or entered');
  await page.click('#open-settings');
  assert.equal(await page.inputValue('#f-balance'), '');
  await page.fill('#f-balance', '5');
  await page.click('#settings-form button[type=submit]');
  assert.equal(await page.textContent('#spend'), '約剩 US$5.00');

  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg').length === 3, null, { timeout: 15000 });
  await page.click('#toggle');
  await page.waitForSelector('.card.notes');
  await page.waitForFunction(() => document.querySelectorAll('.seg .zh.pending').length === 0);
  await page.waitForTimeout(600);
  const calls = llm.requests.length;
  assert.ok(calls >= 5, `${calls} calls`);
  const left = 5 - calls * perCall['claude-opus-5-5'];
  assert.equal(await page.textContent('#spend'), `約剩 US$${left.toFixed(2)}`);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('neurolive.usage.v1')));
  assert.ok(Math.abs(stored.sinceBalance - calls * perCall['claude-opus-5-5']) < 1e-9);

  // The settings field shows the estimate; leaving it alone changes nothing, correcting it restarts the count.
  await page.click('#open-settings');
  assert.equal(await page.inputValue('#f-balance'), left.toFixed(2));
  assert.match(await page.textContent('#spend-note'), /累計已用 US\$0\.0\d/);
  await page.click('#settings-form button[type=submit]');
  assert.equal(await page.textContent('#spend'), `約剩 US$${left.toFixed(2)}`);
  await page.click('#open-settings');
  await page.fill('#f-balance', '0.5');
  await page.click('#settings-form button[type=submit]');
  assert.equal(await page.textContent('#spend'), '約剩 US$0.50');
  assert.equal(await page.evaluate(() => document.querySelector('#spend').classList.contains('low')), true);

  // The session remembers what it cost, and the figure survives a reload.
  await page.reload();
  assert.equal(await page.textContent('#spend'), '約剩 US$0.50');
  await page.click('#open-sessions');
  assert.match((await texts(page, '#s-list .meta'))[0], /3 段 · US\$0\.0\d · 目前/);
  assert.deepEqual(errors, []);
  await context.close();
});

await check('spending: with no balance or limit the bar shows what this session cost; an empty account is explained', async () => {
  resetMocks();
  const { context, page } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'claude-test', model: 'claude-haiku-5-5', spendLimit: null });
  await page.addInitScript(fakeSkullBaseTalk);
  await page.reload();
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg').length === 3, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#spend').textContent.startsWith('本場 US$0.00'));
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  await context.close();

  const empty = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'no-credit' });
  await empty.page.addInitScript(fakeSkullBaseTalk);
  await empty.page.reload();
  await empty.page.click('#toggle');
  await empty.page.waitForFunction(() => document.querySelector('#notice-text').textContent.includes('額度用完了'), null, { timeout: 15000 });
  await empty.page.waitForFunction(() => document.querySelectorAll('.seg').length === 3, null, { timeout: 15000 });
  assert.ok((await texts(empty.page, '.seg .en'))[0].includes('GSPN'), 'the original text is still shown');
  assert.equal(await empty.page.isVisible('#spend'), false);
  await empty.context.close();
});

await check('spending limit: Claude is no longer called once the total reaches it; raising it resumes', async () => {
  resetMocks();
  // One Opus call on the stand-in costs US$0.0086, so US$0.02 is passed during the third call.
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'claude-test', model: 'claude-opus-5-5', spendLimit: 0.02 });
  await page.addInitScript(fakeSkullBaseTalk);
  await page.reload();
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#notice-text').textContent.includes('已達你設的上限 US$0.02'), null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll('.seg').length === 3, null, { timeout: 15000 });
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  await page.waitForTimeout(1500);
  const calls = llm.requests.length;
  // Calls already on their way when the limit was passed are allowed to finish, nothing after them.
  assert.ok(calls >= 3 && calls <= 6, `${calls} calls`);
  assert.ok((await texts(page, '.seg .en')).every((t) => t.trim().length > 0), 'the original text is still shown');
  const total = await page.evaluate(() => JSON.parse(localStorage.getItem('neurolive.usage.v1')).total);
  assert.ok(total >= 0.02 && total < 0.06, `spent ${total}`);
  assert.match(await page.textContent('#spend'), /^已用 US\$0\.0\d／0\.02$/);
  assert.equal(await page.evaluate(() => document.querySelector('#spend').classList.contains('low')), true);

  // Recap and a fresh start send nothing either, and say why.
  await page.click('#notice-close');
  await page.click('#recap');
  await page.waitForFunction(() => document.querySelector('#notice-text').textContent.includes('已達你設的上限'));
  await page.click('#notice-close');
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#notice-text').textContent.includes('已達你設的上限'), null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#status-text').textContent.includes('僅原文'));
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  await page.waitForTimeout(600);
  assert.equal(llm.requests.length, calls, 'no call after the limit');

  // Raising the limit lets Claude be called again.
  await page.click('#open-settings');
  assert.equal(await page.inputValue('#f-limit'), '0.02');
  assert.match(await page.textContent('#limit-note'), /累計已用 US\$0\.0\d/);
  await page.fill('#f-limit', '5');
  await page.click('#settings-form button[type=submit]');
  await page.click('#recap');
  await page.waitForSelector('.card.recap', { timeout: 15000 });
  assert.ok(llm.requests.length > calls, 'called again after the limit was raised');
  assert.deepEqual(errors, []);
  await context.close();
});

await check('spending limit: US$70 unless changed; an empty field means no limit', async () => {
  const { context, page } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'claude-test' });
  await page.click('#open-settings');
  assert.equal(await page.inputValue('#f-limit'), '70');
  await page.fill('#f-limit', '');
  await page.click('#settings-form button[type=submit]');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('neurolive.settings.v1')).spendLimit), null);
  await page.reload();
  await page.click('#open-settings');
  assert.equal(await page.inputValue('#f-limit'), '');
  await context.close();
});

// Says one numbered sentence each time listening starts.
function fakeOneLinePerRun() {
  let runs = 0;
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      const n = ++runs;
      setTimeout(() => this.onstart?.(), 20);
      setTimeout(() => this.onresult?.({ resultIndex: 0, results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript: `This is what the speaker said in talk number ${n}, about the approach and its landmarks in some detail.` } } } }), 80);
    }
    stop() { setTimeout(() => this.onend?.(), 20); }
    abort() { setTimeout(() => this.onend?.(), 20); }
  };
}

await check('sessions: a new one per talk; earlier ones stay, reopen, export and delete', async () => {
  resetMocks();
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: '', talkContext: 'Kawase approach\nDr. A' });
  await page.addInitScript(fakeOneLinePerRun);
  await page.reload();
  const listen = async (n) => {
    await page.click('#toggle');
    await page.waitForFunction((k) => document.querySelector('#segments').textContent.includes(`talk number ${k},`), n, { timeout: 15000 });
    await page.click('#toggle');
    await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  };
  assert.equal(await page.textContent('#session-title'), 'Kawase approach');
  await listen(1);

  // While listening, sessions cannot be switched.
  await page.click('#toggle');
  await page.click('#open-sessions');
  assert.equal(await page.isVisible('#sessions'), false);
  assert.match(await page.textContent('#notice-text'), /先停止聆聽/);
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  assert.equal(await page.locator('.seg').count(), 2, 'the second run added to the same session');

  // A new session starts empty and takes its name and context from what was typed.
  await page.click('#open-sessions');
  assert.equal(await page.locator('#s-list li').count(), 1);
  await page.fill('#s-context', 'Far lateral approach\nDr. B');
  await page.click('#s-new');
  assert.equal(await page.locator('.seg').count(), 0);
  assert.equal(await page.textContent('#session-title'), 'Far lateral approach');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('neurolive.settings.v1')).talkContext), 'Far lateral approach\nDr. B');
  await listen(3);
  assert.equal(await page.locator('.seg').count(), 1);

  // Pressing "new" on an untouched session does not pile up blank ones.
  await page.click('#open-sessions');
  await page.click('#s-new');
  await page.click('#open-sessions');
  await page.click('#s-new');
  await page.click('#open-sessions');
  assert.deepEqual(await texts(page, '#s-list .name'), ['未命名的場次', 'Far lateral approach', 'Kawase approach']);
  assert.match((await texts(page, '#s-list .meta'))[2], /2 段/);

  // Reopen the first talk: its captions and its context come back.
  await page.click('#s-list li:nth-child(3) .open');
  assert.equal(await page.isVisible('#sessions'), false);
  assert.equal(await page.locator('.seg').count(), 2);
  assert.ok((await texts(page, '.seg .en'))[0].includes('talk number 1,'));
  assert.equal(await page.textContent('#session-title'), 'Kawase approach');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('neurolive.settings.v1')).talkContext), 'Kawase approach\nDr. A');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const markdown = await readFile(await download.path(), 'utf8');
  assert.ok(markdown.startsWith('# Kawase approach\n'), 'the export is titled after the session');
  assert.ok(markdown.includes('Dr. A') && markdown.includes('talk number 1,') && !markdown.includes('talk number 3,'));

  // It is still the open session after a reload.
  await page.reload();
  assert.equal(await page.locator('.seg').count(), 2);
  assert.equal(await page.textContent('#session-title'), 'Kawase approach');

  // Deleting the open session moves to another one; the rest are untouched.
  page.on('dialog', (d) => d.accept());
  await page.click('#open-sessions');
  await page.click('#s-list li.current button.danger');
  assert.deepEqual(await texts(page, '#s-list .name'), ['未命名的場次', 'Far lateral approach']);
  await page.click('#s-list li:nth-child(2) .open');
  assert.ok((await texts(page, '.seg .en'))[0].includes('talk number 3,'));
  assert.equal(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('neurolive.session.')).length), 2);
  assert.deepEqual(errors, []);
  await context.close();
});

await check('sessions: the single session of an earlier version is carried over', async () => {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  await context.addInitScript(() => {
    if (localStorage.getItem('neurolive.sessions.v1')) return;
    localStorage.setItem('neurolive.settings.v1', JSON.stringify({ engine: 'browser', talkContext: 'Old talk' }));
    localStorage.setItem('neurolive.session.v1', JSON.stringify({
      segs: [{ id: 1, at: 1765000000000, source: 'An older caption.', translation: '舊的字幕', state: 'done' }],
      cards: [{ id: 2, at: 1765000001000, kind: 'term', term: 'GSPN', zh: '岩大淺神經', note: '定位用' }],
    }));
  });
  const page = await context.newPage();
  await page.goto(site.url);
  assert.deepEqual(await texts(page, '.seg .zh'), ['舊的字幕']);
  assert.deepEqual(await texts(page, '.card.term .term'), ['GSPN']);
  assert.equal(await page.textContent('#session-title'), 'Old talk');
  assert.equal(await page.evaluate(() => localStorage.getItem('neurolive.session.v1')), null);
  await page.click('#open-sessions');
  assert.deepEqual(await texts(page, '#s-list .name'), ['Old talk']);
  await context.close();
});

// Chrome's on-device recognizer: needs its language model installed, takes a
// list of terms to lean towards, and may refuse the list.
function fakeLocalRecognizer(refusesPhrases) {
  window.__local = { installs: 0, sessions: [] };
  window.SpeechRecognitionPhrase = class { constructor(phrase, boost) { this.phrase = phrase; this.boost = boost; } };
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    static available() { return Promise.resolve(window.__local.installs ? 'available' : 'downloadable'); }
    static install() { window.__local.installs += 1; return new Promise((r) => setTimeout(() => r(true), 150)); }
    start() {
      const phrases = this.phrases ?? [];
      window.__local.sessions.push({ local: this.processLocally, phrases: phrases.map((p) => `${p.phrase}:${p.boost}`) });
      if (refusesPhrases && phrases.length) {
        setTimeout(() => { this.onerror?.({ error: 'phrases-not-supported' }); this.onend?.(); }, 30);
        return;
      }
      setTimeout(() => this.onstart?.(), 20);
      setTimeout(() => this.onresult?.({ resultIndex: 0, results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript: 'We drill the Kawase triangle medial to the GSPN.' } } } }), 80);
    }
    stop() { setTimeout(() => this.onend?.(), 20); }
    abort() { setTimeout(() => this.onend?.(), 20); }
  };
  SpeechRecognition.prototype.processLocally = false;
}

for (const refuses of [false, true]) {
  await check(`on-device recognizer: model installed, terms passed${refuses ? '; carries on without them when refused' : ''}`, async () => {
    resetMocks();
    const { context, page, errors } = await open({ engine: 'local', sonioxKey: '', anthropicKey: '', customTerms: 'Dr. Fukushima' });
    await page.addInitScript(fakeLocalRecognizer, refuses);
    await page.reload();
    await page.click('#toggle');
    await page.waitForFunction(() => document.querySelector('#status-text').textContent === '下載本機辨識模型');
    await page.waitForFunction(() => document.querySelector('#segments').textContent.includes('Kawase triangle'), null, { timeout: 15000 });
    const local = await page.evaluate(() => window.__local);
    assert.equal(local.installs, 1);
    assert.equal(local.sessions[0].local, true);
    assert.ok(local.sessions[0].phrases.includes('Dr. Fukushima:7'), 'the listener\'s own terms lean hardest');
    assert.ok(local.sessions[0].phrases.includes('GSPN:3') && local.sessions[0].phrases.includes('dura propria:3'));
    assert.ok(local.sessions[0].phrases.length <= 151);
    if (refuses) {
      assert.equal(local.sessions.length, 2);
      assert.deepEqual(local.sessions[1], { local: true, phrases: [] });
      assert.match(await page.textContent('#notice-text'), /不接受名詞表/);
    } else {
      assert.equal(local.sessions.length, 1);
    }
    await page.click('#toggle');
    await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
    await page.click('#open-settings');
    assert.equal(await page.isVisible('#local-note'), true);
    assert.equal(await page.isHidden('#soniox-field'), true);
    assert.deepEqual(errors, []);
    await context.close();
  });
}

const systemOf = (request) => request.body.system.map((b) => b.text).join('\n');
const prepRequests = () => llm.requests.filter((r) => systemOf(r).includes('Your job here is preparation'));

await check('talk preparation: entering the topic has Claude prepare its vocabulary and outline, once, and captions use them', async () => {
  resetMocks();
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'claude-test', model: 'claude-opus-5-5' });
  await page.addInitScript(fakeSkullBaseTalk);
  await page.reload();
  assert.equal(await page.isVisible('#prep'), false);
  await page.click('#open-settings');
  assert.equal(await page.isChecked('#f-prep'), true);
  assert.equal(await page.isVisible('#prep-box'), false);
  await page.fill('#f-context', 'Anterior petrosectomy\nDr. A');
  await page.click('#settings-form button[type=submit]');
  await page.waitForFunction(() => document.querySelector('#prep').textContent === '已預備 5 詞', null, { timeout: 15000 });

  const asked = prepRequests();
  assert.equal(asked.length, 1);
  assert.match(asked[0].body.messages[0].content, /<talk_description>\nAnterior petrosectomy\nDr\. A\n<\/talk_description>/);
  assert.equal(asked[0].body.output_config.effort, 'medium', 'given more thought than a caption');
  assert.equal(asked[0].body.output_config.format.type, 'json_schema');

  // What was prepared can be read in settings.
  await page.click('#open-settings');
  assert.equal(await page.isVisible('#prep-box'), true);
  assert.match(await page.textContent('#prep-summary'), /5 個/);
  assert.match(await page.textContent('#prep-terms'), /Kawase triangle、GSPN、arcuate eminence、Dr\. Prepared/);
  await page.click('#prep-summary');
  assert.match(await page.textContent('#prep-outline'), /Drill the petrous apex/);
  await page.click('#cancel-settings');

  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg .zh:not(.pending)').length === 3, null, { timeout: 15000 });
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  const captions = llm.requests.filter((r) => systemOf(r).includes('live captions'));
  assert.ok(captions.length >= 3);
  for (const request of captions) {
    assert.match(systemOf(request), /Vocabulary prepared for this particular talk[^\n]*\nKawase triangle, GSPN, arcuate eminence, Dr\. Prepared/);
    assert.match(systemOf(request), /How a talk on this subject usually runs[^\n]*\nTalk on Anterior petrosectomy/);
  }
  assert.equal(prepRequests().length, 1, 'listening does not prepare the same talk again');

  // Kept with the session; a changed topic is prepared afresh, a new session too.
  await page.reload();
  assert.equal(await page.textContent('#prep'), '已預備 5 詞');
  await page.click('#open-settings');
  await page.fill('#f-context', 'Retrosigmoid approach');
  await page.click('#settings-form button[type=submit]');
  await page.waitForFunction(() => document.querySelector('#prep').textContent === '已預備 5 詞', null, { timeout: 15000 });
  assert.equal(prepRequests().length, 2);
  assert.match(prepRequests()[1].body.messages[0].content, /Retrosigmoid approach/);
  await page.click('#open-sessions');
  await page.fill('#s-context', 'Far lateral approach');
  await page.click('#s-new');
  await page.waitForFunction(() => document.querySelector('#prep').textContent === '已預備 5 詞', null, { timeout: 15000 });
  assert.equal(prepRequests().length, 3);
  assert.match(prepRequests()[2].body.messages[0].content, /Far lateral approach/);
  assert.match(await page.evaluate(() => {
    const index = JSON.parse(localStorage.getItem('neurolive.sessions.v1'));
    return JSON.parse(localStorage.getItem(`neurolive.session.${index.current}`)).prep.terms.join('|');
  }), /Far lateral approach/);

  // Switched off: nothing is sent, and what was prepared for another topic is not used.
  await page.click('#open-settings');
  await page.uncheck('#f-prep');
  await page.fill('#f-context', 'Something else entirely');
  await page.click('#settings-form button[type=submit]');
  await page.waitForTimeout(500);
  assert.equal(prepRequests().length, 3);
  assert.equal(await page.isVisible('#prep'), false);
  assert.deepEqual(errors, []);
  await context.close();
});

await check('talk preparation: the prepared terms prime the recognizers that take hints, ahead of the built-in list', async () => {
  // On-device recognizer: started straight away, so listening waits for the preparation.
  resetMocks();
  const local = await open({ engine: 'local', sonioxKey: '', anthropicKey: 'claude-test', customTerms: 'Dr. Fukushima', talkContext: 'Kawase approach' });
  await local.page.addInitScript(fakeLocalRecognizer, false);
  await local.page.reload();
  await local.page.click('#toggle');
  await local.page.waitForFunction(() => document.querySelector('#segments').textContent.includes('Kawase triangle'), null, { timeout: 15000 });
  const phrases = (await local.page.evaluate(() => window.__local)).sessions[0].phrases;
  assert.deepEqual(phrases.slice(0, 6), ['Dr. Fukushima:7', 'Kawase triangle:7', 'GSPN:7', 'arcuate eminence:7', 'Dr. Prepared:7', 'Kawase approach:7']);
  assert.ok(!phrases.includes('GSPN:3'), 'a term is not given twice');
  assert.ok(phrases.includes('dura propria:3'));
  assert.ok(phrases.length <= 250);
  assert.equal(prepRequests().length, 1);
  await local.page.click('#toggle');
  await local.page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  assert.deepEqual(local.errors, []);
  await local.context.close();

  // Soniox: after the listener's own terms, before the built-in ones.
  resetMocks();
  const soniox = await open({ sonioxKey: 'soniox-test', anthropicKey: 'claude-test', customTerms: 'Dr. Fukushima', talkContext: 'Kawase approach' });
  await soniox.page.click('#toggle');
  await soniox.page.waitForFunction(() => document.querySelectorAll('.seg .zh:not(.pending)').length >= 1, null, { timeout: 15000 });
  const terms = stt.state.config.context.terms;
  assert.deepEqual(terms.slice(0, 6), ['Dr. Fukushima', 'Kawase triangle', 'GSPN', 'arcuate eminence', 'Dr. Prepared', 'Kawase approach']);
  assert.equal(terms.filter((t) => t === 'GSPN').length, 1);
  assert.ok(terms.join(', ').length + (stt.state.config.context.text ?? '').length <= 8000);
  await soniox.page.click('#toggle');
  await soniox.page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  assert.deepEqual(soniox.errors, []);
  await soniox.context.close();

  // No Claude key: nothing to prepare with, and nothing breaks.
  resetMocks();
  const bare = await open({ engine: 'browser', sonioxKey: '', anthropicKey: '', talkContext: 'Kawase approach' });
  await bare.page.addInitScript(fakeSkullBaseTalk);
  await bare.page.reload();
  await bare.page.click('#toggle');
  await bare.page.waitForFunction(() => document.querySelectorAll('.seg').length === 3, null, { timeout: 15000 });
  assert.equal(llm.requests.length, 0);
  assert.equal(await bare.page.isVisible('#prep'), false);
  await bare.context.close();
});

await check('on-device recognizer: offered whenever the browser can recognize locally, with or without a term list; explained where it cannot', async () => {
  // Local recognition without the newer term-list feature: still offered, runs without the list.
  resetMocks();
  const plain = await open({ engine: 'browser', sonioxKey: '', anthropicKey: '', customTerms: 'Dr. Fukushima' });
  await plain.page.addInitScript(fakeLocalRecognizer, false);
  await plain.page.addInitScript(() => { window.SpeechRecognitionPhrase = undefined; });
  await plain.page.reload();
  await plain.page.click('#open-settings');
  assert.equal(await plain.page.$eval('#f-engine option[value=local]', (o) => o.disabled), false);
  assert.equal(await plain.page.isVisible('#local-missing'), false);
  await plain.page.selectOption('#f-engine', 'local');
  assert.match(await plain.page.textContent('#local-note'), /還不接受名詞表/);
  await plain.page.click('#settings-form button[type=submit]');
  await plain.page.click('#toggle');
  await plain.page.waitForFunction(() => document.querySelector('#segments').textContent.includes('Kawase triangle'), null, { timeout: 15000 });
  const ran = await plain.page.evaluate(() => window.__local);
  assert.deepEqual(ran.sessions[0], { local: true, phrases: [] });
  assert.equal(await plain.page.isVisible('#notice'), false);
  await plain.page.click('#toggle');
  await plain.page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  assert.deepEqual(plain.errors, []);
  await plain.context.close();

  // No local recognition at all: the choice stays in the list, greyed out, with the reason under it.
  const none = await open({ engine: 'browser', sonioxKey: '', anthropicKey: '' });
  await none.page.addInitScript(fakeSpeechRecognition);
  await none.page.reload();
  await none.page.click('#open-settings');
  assert.equal(await none.page.$eval('#f-engine option[value=local]', (o) => o.disabled), true);
  assert.match(await none.page.$eval('#f-engine option[value=local]', (o) => o.textContent), /不支援/);
  assert.match(await none.page.textContent('#local-missing'), /Chrome \d+.*缺少 SpeechRecognition\.available/);
  assert.equal(await none.page.isVisible('#local-missing'), true);
  await none.context.close();
});

// Recognizers disagree on how results are numbered. One reuses slot 0 for every
// utterance; another keeps one slot whose text grows for the whole session.
function fakeSlotReuse(cumulative) {
  const LINES = [
    'The first landmark is the arcuate eminence on the petrous ridge.',
    'Next we identify the middle meningeal artery and coagulate it.',
    'Then drilling starts in the Kawase triangle toward the posterior fossa dura.',
  ];
  let started = false;
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      setTimeout(() => this.onstart?.(), 20);
      if (started) return;
      started = true;
      LINES.forEach((line, i) => setTimeout(() => {
        const transcript = cumulative ? LINES.slice(0, i + 1).join(' ') : line;
        this.onresult?.({ resultIndex: 0, results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript } } } });
      }, 150 * (i + 1)));
    }
    stop() { setTimeout(() => this.onend?.(), 20); }
    abort() { setTimeout(() => this.onend?.(), 20); }
  };
}

for (const cumulative of [false, true]) {
  await check(`built-in recognizer: ${cumulative ? 'one growing result' : 'a reused result slot'} loses and repeats nothing`, async () => {
    resetMocks();
    const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: '' });
    await page.addInitScript(fakeSlotReuse, cumulative);
    await page.reload();
    await page.click('#toggle');
    await page.waitForFunction(() => document.querySelector('#segments').textContent.includes('posterior fossa dura'), null, { timeout: 15000 });
    await page.click('#toggle');
    await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
    const en = (await texts(page, '.seg .en')).join(' ').replace(/\s+/g, ' ').trim();
    assert.equal(en, 'The first landmark is the arcuate eminence on the petrous ridge. Next we identify the middle meningeal artery and coagulate it. Then drilling starts in the Kawase triangle toward the posterior fossa dura.');
    assert.deepEqual(errors, []);
    await context.close();
  });
}

// Other ways recognizers repeat themselves. `style`:
//  - cumulative: every utterance is a new result that starts with everything said before it
//  - window: only the last two results are kept, so each one turns up again under a lower number
//  - rewritten: one long unconfirmed result whose earlier words get revised and shifted as it grows
function fakeRepeater(style) {
  const SAID = [
    'You open the dura and wait until the brain relaxes before you go any deeper.',
    'Then you follow the sphenoid ridge down to the optic nerve and the carotid artery.',
    'Once you have found CSF a big part of the operation is done.',
    'The falciform ligament is cut first when the optic nerve is severely compressed.',
  ];
  window.__said = SAID.join(' ');
  const final = (transcript) => ({ isFinal: true, length: 1, 0: { transcript } });
  const open = (transcript) => ({ isFinal: false, length: 1, 0: { transcript } });
  const list = (items) => Object.assign({ length: items.length }, items);
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      setTimeout(() => this.onstart?.(), 20);
      let at = 100;
      const send = (resultIndex, items) => setTimeout(() => this.onresult?.({ resultIndex, results: list(items) }), (at += 60));
      if (style === 'cumulative') {
        SAID.forEach((_, i) => {
          const before = SAID.slice(0, i).map((_, k) => final(SAID.slice(0, k + 1).join(' ')));
          const now = SAID.slice(0, i + 1).join(' ');
          send(i, [...before, open(now.split(' ').slice(0, -3).join(' '))]);
          send(i, [...before, final(now)]);
        });
      } else if (style === 'window') {
        SAID.forEach((line, i) => {
          const kept = i ? [final(SAID[i - 1])] : [];
          send(0, [...kept, open(line.split(' ').slice(0, 5).join(' '))]);
          send(0, [...kept, final(line)]);
        });
      } else {
        const words = window.__said.split(' ');
        for (let n = 6; n <= words.length; n += 6) {
          const heard = words.slice(0, n);
          // From time to time the recognizer rethinks what it has: a word changes and one is squeezed in.
          if (n % 18 === 0) heard.splice(n - 9, 3, 'erm', heard[n - 9].toUpperCase() + 'x', heard[n - 8], heard[n - 7] + 's');
          send(0, [open(heard.join(' '))]);
        }
        send(0, [final(words.join(' '))]);
      }
    }
    stop() { setTimeout(() => this.onend?.(), 20); }
    abort() { setTimeout(() => this.onend?.(), 20); }
  };
}

for (const style of ['cumulative', 'window', 'rewritten']) {
  await check(`built-in recognizer: results that repeat themselves (${style}) are not shown twice`, async () => {
    resetMocks();
    const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: '', pace: 'fast' });
    await page.addInitScript(fakeRepeater, style);
    await page.reload();
    await page.click('#toggle');
    await page.waitForFunction(() => document.querySelector('#segments').textContent.includes('severely compressed'), null, { timeout: 15000 });
    await page.waitForTimeout(400);
    await page.click('#toggle');
    await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
    const shown = (await texts(page, '.seg .en')).join(' ').replace(/\s+/g, ' ').trim();
    const said = await page.evaluate(() => window.__said);
    const words = shown.toLowerCase().replace(/[^a-z ]/g, '').split(' ');
    // No run of four words may occur twice, and nearly nothing may be missing or extra.
    const runs = new Set();
    for (let k = 0; k + 4 <= words.length; k++) {
      const run = words.slice(k, k + 4).join(' ');
      assert.ok(!runs.has(run), `"${run}" shown twice in: ${shown}`);
      runs.add(run);
    }
    if (style === 'rewritten') {
      assert.ok(Math.abs(words.length - said.split(' ').length) <= 6, `${words.length} words shown for ${said.split(' ').length} said: ${shown}`);
    } else {
      assert.equal(shown, said);
    }

    // The raw events can be copied out for diagnosis.
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.click('#open-settings');
    await page.click('#copy-log');
    await page.waitForFunction(() => document.querySelector('#notice-text').textContent.includes('已複製'));
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /^NeuroLive 辨識紀錄｜引擎 browser｜/);
    assert.match(copied, /result from \d+ of \d+: #\d+[Fi]\(\d+\) /);
    assert.deepEqual(errors, []);
    await context.close();
  });
}

// A speaker who never pauses: one unconfirmed result that keeps growing, with no punctuation.
function fakeNonStopSpeaker() {
  const WORDS = Array.from({ length: 120 }, (_, i) => (i % 17 === 9 ? 'so' : `word${i}`));
  window.__spoken = WORDS.join(' ');
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      setTimeout(() => this.onstart?.(), 20);
      for (let n = 4; n <= WORDS.length; n += 4) {
        setTimeout(() => this.onresult?.({
          resultIndex: 0,
          results: { length: 1, 0: { isFinal: false, length: 1, 0: { transcript: WORDS.slice(0, n).join(' ') } } },
        }), 100 + n * 15);
      }
    }
    stop() { setTimeout(() => this.onend?.(), 20); }
    abort() { setTimeout(() => this.onend?.(), 20); }
  };
}

await check('built-in recognizer: a speaker who never pauses gets long captions by default, for the context', async () => {
  resetMocks();
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'claude-test', autoPrep: false });
  await page.addInitScript(fakeNonStopSpeaker);
  await page.reload();
  await page.click('#open-settings');
  assert.equal(await page.inputValue('#f-pace'), 'full');
  await page.click('#cancel-settings');
  assert.equal(await page.isVisible('#lag'), false);
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg').length >= 2, null, { timeout: 15000 });
  const during = await texts(page, '.seg .en');
  assert.ok(during.every((t) => t.length <= 320) && during[0].length > 240, `caption lengths ${during.map((t) => t.length)}`);
  await page.waitForFunction(() => /^延遲 \d+＋\d+ 秒$/.test(document.querySelector('#lag').textContent), null, { timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  await page.waitForTimeout(500);
  const spoken = await page.evaluate(() => window.__spoken);
  assert.equal((await texts(page, '.seg .en')).join(' ').replace(/\s+/g, ' ').trim(), spoken, 'nothing lost or repeated');
  assert.equal(llm.requests.filter((r) => r.body.messages[0].content.includes('<what_came_next>')).length, 0, 'no second looks');
  assert.deepEqual(errors, []);
  await context.close();
});

await check('built-in recognizer, fast pace: captioned every few sentences, each revised once the next words are in', async () => {
  resetMocks();
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: 'claude-test', autoPrep: false, pace: 'fast' });
  await page.addInitScript(fakeNonStopSpeaker);
  await page.reload();
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg').length >= 4, null, { timeout: 15000 });
  const during = await texts(page, '.seg .en');
  assert.ok(during.every((t) => t.length <= 170), `caption lengths ${during.map((t) => t.length)}`);
  assert.ok(during.some((t) => /^so /.test(t)), 'cut where a clause starts when there is one');
  await page.waitForTimeout(1500);
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  await page.waitForTimeout(800);
  const spoken = await page.evaluate(() => window.__spoken);
  const shown = await texts(page, '.seg .en');
  assert.equal(shown.join(' ').replace(/\s+/g, ' ').trim(), spoken, 'nothing lost or repeated');
  const again = llm.requests.filter((r) => r.body.messages[0].content.includes('<what_came_next>'));
  assert.ok(again.length >= 3 && again.length <= shown.length - 1, `${again.length} second looks for ${shown.length} captions`);
  assert.match(again[0].body.messages[0].content, /<current_segment>\nword0 /);
  assert.deepEqual(errors, []);
  await context.close();
});

// A recognizer that goes deaf: the first session says one sentence, then gives
// no results, no error and no end. The replacement sessions work.
function fakeDeafRecognizer() {
  window.__sessions = 0;
  const result = (transcript) => ({ resultIndex: 0, results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript } } } });
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      const n = (window.__sessions += 1);
      setTimeout(() => this.onstart?.(), 20);
      setTimeout(() => this.onresult?.(result(n === 1
        ? 'The first sentence is heard before the recognizer goes deaf for no reason at all, which it does.'
        : 'After the restart the speaker is heard again and the next landmark is the arcuate eminence here.')), 200);
    }
    stop() { setTimeout(() => this.onend?.(), 20); }
    abort() { if (window.__sessions > 1) setTimeout(() => this.onend?.(), 20); } // the deaf one does not even end
  };
}

await check('built-in recognizer: a session that goes deaf is noticed, said so, and replaced', async () => {
  resetMocks();
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: '', autoPrep: false });
  await page.addInitScript(fakeDeafRecognizer);
  await page.reload();
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelectorAll('.seg').length === 1, null, { timeout: 15000 });
  await page.waitForFunction(() => /^已 1\d 秒沒有辨識到語音$/.test(document.querySelector('#live').textContent), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll('.seg').length === 2, null, { timeout: 20000 });
  assert.match((await texts(page, '.seg .en'))[1], /After the restart/);
  assert.equal(await page.evaluate(() => window.__sessions), 2);
  assert.equal(await page.evaluate(() => document.querySelector('#live').classList.contains('quiet')), false);
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  assert.deepEqual(errors, []);
  await context.close();
});

await check('built-in recognizer, no keys at all: source-language captions only', async () => {
  resetMocks();
  const { context, page, errors } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: '' });
  await page.addInitScript(fakeSpeechRecognition);
  await page.reload();
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#segments').textContent.includes('anastomoses'), null, { timeout: 15000 });
  assert.equal(await page.textContent('#status-text'), '聆聽中（僅原文）');
  assert.equal(await page.isHidden('.seg .zh'), true);
  assert.equal(await page.isVisible('.seg .en'), true);
  assert.equal(llm.requests.length, 0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/browser-plain.png` });
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#status-text').textContent === '待機');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const markdown = await readFile(await download.path(), 'utf8');
  assert.ok(markdown.includes('Recurrence after burr hole') && !markdown.includes('未翻譯'));
  assert.deepEqual(errors, []);
  await context.close();
});

await check('built-in recognizer: dictation switched off is explained; settings hide the Soniox key', async () => {
  const { context, page } = await open({ engine: 'browser', sonioxKey: '', anthropicKey: '' });
  await page.addInitScript(() => {
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() { setTimeout(() => { this.onerror?.({ error: 'service-not-allowed' }); this.onend?.(); }, 20); }
      stop() {} abort() {}
    };
  });
  await page.reload();
  await page.click('#toggle');
  await page.waitForFunction(() => document.querySelector('#toggle').textContent === '開始聆聽' && !document.querySelector('#notice').hidden);
  assert.ok((await page.textContent('#notice-text')).includes('啟用聽寫'));
  await page.click('#open-settings');
  assert.equal(await page.isHidden('#soniox-field'), true);
  await page.selectOption('#f-engine', 'soniox');
  assert.equal(await page.isVisible('#soniox-field'), true);
  await context.close();
});

await check('release build: locked-down policy, ignores service overrides', async () => {
  const html = await readFile('dist/index.html', 'utf8');
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'self' https:\/\/api\.anthropic\.com wss:\/\/\*\.soniox\.com/);

  resetMocks();
  const release = await startStatic('dist');
  const before = stt.state.connections;
  const context = await browser.newContext();
  await context.addInitScript(() => localStorage.setItem('neurolive.settings.v1', JSON.stringify({ sonioxKey: 'soniox-test' })));
  const page = await context.newPage();
  const blocked = [];
  page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text()) && !/soniox\.com/.test(m.text())) blocked.push(m.text()); });
  await page.goto(`${release.url}/?stt=${encodeURIComponent(stt.url)}&llm=${encodeURIComponent(llm.url)}`);
  await page.click('#toggle');
  await page.waitForTimeout(2500);
  assert.equal(stt.state.connections, before, 'the override was ignored: no connection reached the stand-in');
  assert.equal(llm.requests.length, 0);
  assert.deepEqual(blocked, [], 'the page works within its own security policy');
  const widths = await page.evaluate(() => [getComputedStyle(document.querySelector('.side')).display, document.documentElement.style.getPropertyValue('--scale')]);
  assert.deepEqual(widths, ['none', '1'], 'side panel is folded without a Claude key; script-set styles are allowed');
  await context.close();
  release.close();
});

await browser.close();
site.close();
stt.close();
llm.close();

const failed = results.filter(([ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
