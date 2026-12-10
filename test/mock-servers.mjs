// Local stand-ins for the two services, speaking the same wire formats the
// SDKs expect, so the whole app can be exercised without API keys.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer } from 'ws';

const TALK = [
  {
    en: 'Recurrence after burr hole evacuation of chronic subdural hematoma runs between ten and twenty percent in most series.',
    zh: '慢性硬脑膜下血肿钻孔引流后的复发率在多数系列中为百分之十到二十。',
  },
  {
    en: 'In the EMBOLISE trial, adding Onyx embolization to surgery cut reoperation from eleven point three percent to four point one percent.',
    zh: '在 EMBOLISE 试验中，手术加上 Onyx 栓塞使再手术率从百分之十一点三降到百分之四点一。',
  },
  {
    en: 'Before you inject, always look for the dangerous anastomoses with the ophthalmic artery.',
    zh: '注射前务必寻找与眼动脉之间的危险吻合。',
  },
  {
    en: 'Okay.',
    zh: '好的。',
  },
  {
    en: 'We use a dual lumen balloon to get better distal penetration of the liquid embolic agent into the membrane.',
    zh: '我们使用双腔球囊，让液体栓塞剂更好地渗透到包膜远端。',
  },
];

const tokenize = (text) => text.split(/(?= )/);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Mimics the Soniox real-time WebSocket API. */
export function startMockStt() {
  const state = { config: null, audioBytes: 0, ended: false, connections: 0, protocols: [] };
  const wss = new WebSocketServer({
    port: 0,
    handleProtocols: (protocols) => {
      state.protocols = [...protocols];
      return protocols.has('soniox-api-key') ? 'soniox-api-key' : false;
    },
  });

  wss.on('connection', (ws) => {
    state.connections += 1;
    let playing = false;
    let processedMs = 0;
    const send = (tokens, extra = {}) => {
      if (ws.readyState !== ws.OPEN) return;
      processedMs += 200;
      ws.send(JSON.stringify({ tokens, final_audio_proc_ms: processedMs, total_audio_proc_ms: processedMs, ...extra }));
    };

    async function play() {
      const translating = Boolean(state.config.translation);
      const status = translating ? { translation_status: 'original' } : {};
      for (const line of TALK) {
        const words = tokenize(line.en);
        for (let i = 1; i <= words.length; i += 3) {
          send(words.slice(0, i).map((text) => ({ text, is_final: false, confidence: 0.8, ...status })));
          await sleep(40);
        }
        // Leading space on the first word of every sentence but the first, as the real service does.
        const final = words.map((text, i) => ({
          text: i === 0 && line !== TALK[0] ? ` ${text}` : text,
          is_final: true,
          confidence: 0.97,
          ...status,
        }));
        send(final);
        if (translating) {
          await sleep(40);
          send([...line.zh].map((text) => ({ text, is_final: true, confidence: 1, translation_status: 'translation', source_language: 'en' })));
        }
        await sleep(40);
        send([{ text: '<end>', is_final: true, confidence: 1 }]);
        await sleep(120);
      }
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        state.audioBytes += data.length;
        if (!playing && state.audioBytes > 8000) {
          playing = true;
          void play();
        }
        return;
      }
      const text = data.toString();
      if (text === '') {
        state.ended = true;
        send([], { finished: true });
        ws.close(1000);
        return;
      }
      const message = JSON.parse(text);
      if (!state.config && message.model) {
        state.config = message;
        if (state.protocols[1] === 'bad-key') {
          ws.send(JSON.stringify({ error_code: 401, error_message: 'Invalid API key.' }));
          ws.close(1000);
        }
        return;
      }
      if (message.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: message.id }));
      if (message.type === 'finalize') send([{ text: '<fin>', is_final: true, confidence: 1 }]);
    });
  });

  return new Promise((resolve) =>
    wss.on('listening', () => resolve({ url: `ws://localhost:${wss.address().port}`, state, close: () => wss.close() })),
  );
}

/** Mimics the streaming Messages API. Replies are chosen by which task the system prompt describes. */
export function startMockLlm() {
  const requests = [];

  function replyFor(body) {
    const system = body.system.map((b) => b.text).join('\n');
    const user = body.messages.at(-1).content;
    if (system.includes('Your job here is preparation')) {
      const about = user.split('<talk_description>')[1].split('</talk_description>')[0].trim().split('\n')[0];
      return JSON.stringify({
        terms: ['Kawase triangle', 'GSPN', 'arcuate eminence', 'Dr. Prepared', about],
        outline: `Talk on ${about}.\n1. Temporal craniotomy and extradural elevation.\n2. Drill the petrous apex.`,
      });
    }
    if (system.includes('term cards')) {
      const cards = user.includes('EMBOLISE') && !user.split('<terms_with_cards>')[1].includes('EMBOLISE')
        ? [{ term: 'EMBOLISE', zh: '臨床試驗', note: '手術合併 Onyx 栓塞 MMA 的 RCT，降低復發再手術率。' }]
        : [];
      return JSON.stringify({ cards });
    }
    if (system.includes('running notes')) return '• 從 GSPN 由外往內剝離 dura propria。\n• 注意 petrous ICA 的位置。';
    if (system.includes('recap')) return '• 引流後復發率約 10–20%。\n• EMBOLISE trial 顯示加做栓塞可降低再手術率。';
    if (system.includes('explain one passage')) return '講者的意思是，栓塞前要先確認危險吻合，避免誤栓造成失明。';
    const segment = user.split('<current_segment>')[1].split('</current_segment>')[0].trim();
    // A misheard phrase: guessed at on the first look, settled once the next words are given.
    if (segment.includes('funeral home')) {
      return user.includes('<what_came_next>') ? '找到 GSPN 後，由外往內剝離 dura propria' : '找到 GSPN 後，由外往內剝離 dura propria(?)';
    }
    return `【譯】${segment.slice(0, 48)}`;
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ url: req.url, headers: req.headers, body });

    if (req.headers.authorization === 'Bearer bad-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    }

    if (req.headers.authorization === 'Bearer no-credit') {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } }));
    }

    // A key of "refuse-<part of a model name>" makes those models decline everything; "refuse-claude" is all of them.
    const refuses = /^Bearer refuse-(.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const declined = refuses !== undefined && body.model.includes(refuses);
    const text = declined ? '' : replyFor(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', {
      message: {
        id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 3000, output_tokens: 0 },
      },
    });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    for (let i = 0; i < text.length; i += 6) {
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: text.slice(i, i + 6) } });
      await sleep(8);
    }
    event('content_block_stop', { index: 0 });
    event('message_delta', {
      delta: declined
        ? { stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'refusal', category: 'bio', explanation: null } }
        : { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: declined ? 0 : 200 },
    });
    event('message_stop', {});
    res.end();
  });

  return new Promise((resolve) =>
    server.listen(0, () => resolve({ url: `http://localhost:${server.address().port}`, requests, close: () => server.close() })),
  );
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.map': 'application/json' };

/** Serves the built app. */
export function startStatic(dir) {
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    const file = path.join(dir, pathname === '/' ? 'index.html' : pathname);
    try {
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) =>
    server.listen(0, () => resolve({ url: `http://localhost:${server.address().port}`, close: () => server.close() })),
  );
}
