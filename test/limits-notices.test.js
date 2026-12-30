'use strict';
const test = require('node:test');
const assert = require('node:assert');
const n = require('../lib/notices');
const { parseBoundary, failureText, compactEnv, cacheExpired } = require('../lib/compact');

const now = new Date(2026, 11, 29, 15, 0).getTime();
const today = new Date(2026, 11, 29, 16, 10).getTime();
const later = new Date(2027, 0, 2, 16, 0).getTime();

test('times: clock today, full date on another day', () => {
  assert.strictEqual(n.fmtWhen(today, now), '16:10');
  assert.strictEqual(n.fmtWhen(later, now), '02.01.2027, 16:00');
  assert.strictEqual(n.fmtLeft(today, now), '1 h 10 min');
  assert.strictEqual(n.fmtLeft(later, now), '4 d 1 h');
  assert.strictEqual(n.fmtLeft(now - 5000, now), '1 min');
});

test('limitHit names the used-up limit, the later one when both are', () => {
  assert.strictEqual(n.limitHit('Work', { u5: 100, u7: 40, r5: today, r7: later }, now), 'Work: 5-hour limit used up, resets at 16:10 (in 1 h 10 min).');
  assert.match(n.limitHit('Work', { u5: 100, u7: 100, r5: today, r7: later }, now), /weekly limit used up, resets at 02\.01\.2027/);
  assert.strictEqual(n.limitHit('Work', { u5: 98, u7: 40, r5: today, r7: later }, now), 'Work: usage limit reached.');
  assert.strictEqual(n.limitHit('Work', null, now), 'Work: usage limit reached.');
});

test('the other texts', () => {
  assert.strictEqual(n.switchButton('Personal', { u5: 15, u7: 2 }), 'Switch to Personal (15% used)');
  assert.strictEqual(n.switchButton('Personal', null), 'Switch to Personal');
  assert.strictEqual(n.allUsedUp({ name: 'Work', at: today }, true, now), 'All accounts are used up. First one free: Work at 16:10 (in 1 h 10 min). Your conversation continues then.');
  assert.strictEqual(n.allUsedUp(null, false, now), 'All accounts are used up.');
  assert.strictEqual(n.nearLimit('Work', { u5: 92, u7: 40, r5: today }, {}, now), 'Work: 92% of the 5-hour limit used, resets at 16:10 (in 1 h 10 min).');
  assert.strictEqual(n.switched('Personal', { u5: 15, u7: 2 }, { pre: 180400, post: 12100 }), 'Now on Personal · 5 h 15% · 7 d 2% · conversation compacted: 180k → 12k tokens');
  assert.strictEqual(n.switched('Personal', null, null), 'Now on Personal');
});

test('compact: reads the boundary from the CLI output, or why there is none', () => {
  const line = JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 41246, post_tokens: 5043 } });
  assert.deepStrictEqual(parseBoundary(`warning text\n{"type":"system","subtype":"init"}\n${line}\n`), { pre: 41246, post: 5043 });
  assert.strictEqual(parseBoundary('{"type":"result","result":"no compact_boundary here"}'), null);
  assert.strictEqual(failureText('x\n{"type":"result","is_error":true,"result":"Not enough messages"}\n'), 'Not enough messages');
});

test('compact: a conversation left for longer than its cache lives counts as expired', () => {
  const hour = 60 * 60e3;
  assert.strictEqual(cacheExpired({ lastAt: 0, ttlMs: hour }, 24 * hour), true);
  assert.strictEqual(cacheExpired({ lastAt: 0, ttlMs: hour }, hour / 2), false);
  assert.strictEqual(cacheExpired({ lastAt: 0, ttlMs: 5 * 60e3 }, hour / 2), true);
});

test('compact: the CLI gets the account, not the state of a running session', () => {
  const env = compactEnv({ Path: 'p', CLAUDE_CONFIG_DIR: 'old', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's' }, 'C:/acc');
  assert.deepStrictEqual(env, { Path: 'p', CLAUDE_CONFIG_DIR: 'C:/acc', CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' });
});
