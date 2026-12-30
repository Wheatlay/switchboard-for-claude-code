'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const codex = require('../lib/codex');
const { updateHistory, sumDays } = require('../lib/history');

const temp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-')));
const jwt = (o) => `x.${Buffer.from(JSON.stringify(o)).toString('base64url')}.y`;
const login = (home) => fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'secret', id_token: jwt({ email: 'a@b.c', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }) } }));

test('codex: identity has plan and e-mail, never a token', () => {
  const home = temp();
  assert.deepStrictEqual(codex.readCodexIdentity(home), { loggedIn: false });
  login(home);
  const id = codex.readCodexIdentity(home);
  assert.deepStrictEqual([id.loggedIn, id.email, id.plan], [true, 'a@b.c', 'Plus']);
  assert.ok(!JSON.stringify(id).includes('secret'));
});

test('codex: limits from its app server, errors and a silent program', async () => {
  const home = temp(), fake = path.join(home, 'fake.js');
  await assert.rejects(codex.fetchCodexLimits(process.execPath, { home }), /not logged in/);
  login(home);
  const run = (reply, timeoutMs) => {
    fs.writeFileSync(fake, `require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); const say = (o) => console.log(JSON.stringify(o));
      if (m.id === 1) { console.log('noise'); say({ method: 'x' }); say({ id: 1, result: {} }); } if (m.id === 2) ${reply}; });`);
    return codex.fetchCodexLimits(process.execPath, { home, args: [fake], timeoutMs });
  };
  const u = await run("say({ id: 2, result: { rateLimits: { primary: { usedPercent: 27.4, windowDurationMins: 300, resetsAt: 100 }, secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 200 } } } })");
  assert.deepStrictEqual([u.u5, u.r5, u.u7, u.r7], [27, 100000, 4, 200000]);
  await assert.rejects(run("say({ id: 2, error: { message: 'no plan' } })"), /no plan/);
  await assert.rejects(run('0', 700), /did not answer/);
  assert.deepStrictEqual(codex.toLimits({ primary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 5 } }, 0), { u5: 0, u7: 9, r5: null, r7: 5000, at: 0 }); // weekly only
});

test('codex: tokens by answer, cached input apart, forks and repeats once', async () => {
  const home = temp(), dir = path.join(home, 'sessions'), now = new Date(2026, 11, 30, 12).getTime();
  fs.mkdirSync(dir);
  const line = (type, payload) => JSON.stringify({ timestamp: new Date(now - 60e3).toISOString(), ordinal: 1, type, payload });
  const usage = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 5, total_tokens: 105 };
  const count = line('event_msg', { type: 'token_count', info: { last_token_usage: usage, total_token_usage: { total_tokens: 105 } } });
  const rec = line('token_usage_record', { response_id: 'r1', model: 'gpt-6.2-sol', usage });
  fs.writeFileSync(path.join(dir, 'new.jsonl'), [rec, count, count].join('\n'));
  fs.writeFileSync(path.join(dir, 'fork.jsonl'), rec);
  fs.writeFileSync(path.join(dir, 'old.jsonl'), [line('turn_context', { model: 'gpt-5.6-sol' }), count, count].join('\n'));
  const u = await updateHistory(path.join(home, 'h.json'), dir, now, codex.summarizeCodex);
  const want = { input: 20, output: 5, cacheWrite: 0, cacheRead: 80, messages: 1 };
  assert.deepStrictEqual(u.days, { '2026-12-30': { 'gpt-6.2-sol': want, 'gpt-5.6-sol': want } });
  const s = sumDays(u.days);
  assert.deepStrictEqual([s.cost, s.unpriced], [0, true]); // no price known: none is made up
});
