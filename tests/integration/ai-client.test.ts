/**
 * One AI client for every feature: Gemini first when AI_PROVIDER=gemini,
 * the same request to Groq when Gemini fails, Groq alone otherwise.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { aiProvider, createAiClient, toGeminiParams, DEFAULT_GEMINI_MODEL } from '../../src/lib/aiClient.ts';
import { GROQ_MODEL } from '../../src/lib/aiModel.ts';

function fakeServer(reply: (body: any) => { status: number; json: any }) {
  const seen: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ url: req.url, body });
      const r = reply(body);
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.json));
    });
  });
  return new Promise<{ url: string; seen: any[]; close: () => void }>((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as any;
      resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => server.close() });
    }));
}
const completion = (text: string) => ({ id: 'x', object: 'chat.completion', created: 0, model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });

test('a Groq request becomes a Gemini one: model swapped, thinking room added, Groq-only fields dropped', () => {
  const g = toGeminiParams({ model: GROQ_MODEL, max_tokens: 300, user: 'u1', messages: [] });
  assert.equal(g.model, DEFAULT_GEMINI_MODEL);
  assert.equal(g.reasoning_effort, 'low', 'thinking defaults to low');
  assert.equal(g.max_tokens, 300 + 1024, 'thinking tokens count against the cap');
  assert.ok(!('user' in g));
  const m = toGeminiParams({ model: GROQ_MODEL, reasoning_effort: 'medium', max_completion_tokens: 500 });
  assert.equal(m.max_completion_tokens, 500 + 4096);
  assert.equal(toGeminiParams({ model: GROQ_MODEL, reasoning_effort: 'minimal' }).reasoning_effort, 'low', 'unsupported level mapped');
  assert.equal(toGeminiParams({ model: GROQ_MODEL }, 'gemini-x').model, 'gemini-x');
});

test('provider: Groq unless AI_PROVIDER=gemini and a Google AI key exists', () => {
  const saved = { ...process.env };
  try {
    delete process.env.AI_PROVIDER; process.env.GEMINI_API_KEY = 'k';
    assert.equal(aiProvider(), 'groq', 'default stays Groq (instant rollback)');
    process.env.AI_PROVIDER = 'gemini';
    assert.equal(aiProvider(), 'gemini');
    delete process.env.GEMINI_API_KEY; process.env.NANOBANANA_API_KEY = 'nb_123';
    assert.equal(aiProvider(), 'groq', 'a NanoBanana-only key is not a Google key');
    process.env.NANOBANANA_API_KEY = 'AQ.google';
    assert.equal(aiProvider(), 'gemini');
  } finally {
    process.env = saved;
  }
});

test('Gemini answers when it can; any Gemini failure retries the same request on Groq', async () => {
  const gemini = await fakeServer((b) => (b.messages?.[0]?.content === 'fail' ? { status: 429, json: { error: { message: 'busy' } } } : { status: 200, json: completion('from gemini') }));
  const groq = await fakeServer(() => ({ status: 200, json: completion('from groq') }));
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', GEMINI_BASE_URL: gemini.url + '/', GROQ_API_KEY: 'g', GROQ_BASE_URL: groq.url });
    const ai = createAiClient({ maxRetries: 0 });
    const ok = await ai.chat.completions.create({ model: GROQ_MODEL, max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(ok.choices[0].message.content, 'from gemini');
    assert.equal(gemini.seen[0].body.model, DEFAULT_GEMINI_MODEL);
    assert.equal(groq.seen.length, 0);

    const fb = await ai.chat.completions.create({ model: GROQ_MODEL, max_tokens: 50, messages: [{ role: 'user', content: 'fail' }] });
    assert.equal(fb.choices[0].message.content, 'from groq');
    assert.equal(groq.seen[0].body.model, GROQ_MODEL, 'Groq gets the original request');
    assert.equal(groq.seen[0].body.max_tokens, 50);

    process.env.AI_PROVIDER = 'groq';
    const before = gemini.seen.length;
    await ai.chat.completions.create({ model: GROQ_MODEL, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(gemini.seen.length, before, 'AI_PROVIDER=groq never calls Gemini');
  } finally {
    process.env = saved;
    gemini.close(); groq.close();
  }
});
