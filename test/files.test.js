'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeAtomic, mergeInto } = require('../lib/files');
const { execFileSync } = require('child_process');
const { AgentTracker } = require('../lib/agents');
const { treeIn, norm } = require('../lib/worktrees');
const { updateHistory, mergeDays } = require('../lib/history');

const temp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-files-')));
const put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const read = (f) => fs.readFileSync(f, 'utf8');
const out = () => ({ merged: 0, conflicts: [] });
const NOW = new Date(2026, 11, 30, 12).getTime();
const answer = (id, ts, tokens) => JSON.stringify({ type: 'assistant', timestamp: new Date(ts).toISOString(), requestId: id, message: { id, model: 'claude-opus-5', usage: { input_tokens: tokens, output_tokens: 1 } } }) + '\n';
const day = (n, messages = 1) => ({ 'claude-opus-5': { input: n, output: 1, cacheWrite: 0, cacheRead: 0, messages } });

test('history: a day counted again after its logs were deleted keeps the full number', async () => {
  const d = temp(), logs = path.join(d, 'projects'), file = path.join(d, 'h.json');
  put(path.join(logs, 'p', 'a.jsonl'), answer('a', NOW - 864e5, 500));
  put(path.join(logs, 'p', 'b.jsonl'), answer('b', NOW - 864e5, 20));
  await updateHistory(file, logs, NOW);
  fs.rmSync(path.join(logs, 'p', 'a.jsonl'));
  const { days } = await updateHistory(file, logs, NOW);
  assert.strictEqual(days['2026-12-29']['claude-opus-5'].input, 520);
});

test('history: accounts that share one folder share one history, also with old separate ones', async () => {
  const d = temp(), logs = path.join(d, 'projects'), file = path.join(d, 'h.json');
  const link = path.join(d, 'acc', 'projects'), gone = path.join(d, 'deleted', 'projects'), other = path.join(d, 'other', 'projects');
  fs.mkdirSync(logs); fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(logs, link, 'junction');
  put(file, JSON.stringify({
    [logs]: { '2026-10-01': day(200000), '2026-10-02': day(5) },
    [link]: { '2026-10-02': day(900) },
    [gone]: { '2026-10-01': day(200000), '2026-10-03': day(7) }, // same count on a busy day: same logs
    [other]: { '2026-10-04': day(300000) }, // another account's own logs
  }));
  const { days } = await updateHistory(file, link, NOW);
  assert.deepStrictEqual(Object.entries(days).map(([k, m]) => [k, m['claude-opus-5'].input]).sort(), [['2026-10-01', 200000], ['2026-10-02', 900], ['2026-10-03', 7]]);
  assert.deepStrictEqual(Object.keys(JSON.parse(read(file))).sort(), [logs, other].sort());
});

test('history: days between the last count and now are caught up, a broken file is kept', async () => {
  const d = temp(), logs = path.join(d, 'projects'), file = path.join(d, 'h.json');
  put(path.join(logs, 'p', 'a.jsonl'), answer('a', NOW - 20 * 864e5, 70));
  put(file, JSON.stringify({ [logs]: { '2026-12-01': day(1) } }));
  assert.strictEqual((await updateHistory(file, logs, NOW)).days['2026-12-10']['claude-opus-5'].input, 70);
  put(file, '{"half');
  await updateHistory(file, logs, NOW);
  assert.strictEqual(read(`${file}.broken`), '{"half');
  assert.deepStrictEqual(mergeDays(undefined, undefined), {});
});

test('merge: memory index gets the missing lines, an earlier conflict copy is not overwritten', () => {
  const d = temp(), a = path.join(d, 'a'), b = path.join(d, 'b');
  put(path.join(a, 'memory', 'MEMORY.md'), '- one\n- two\n');
  put(path.join(b, 'memory', 'MEMORY.md'), '- one\r\n- three');
  put(path.join(a, 'memory', 'x.md'), 'mine');
  put(path.join(b, 'memory', 'x.md'), 'shared');
  put(path.join(b, 'memory', 'x.md.conflict-work'), 'earlier');
  put(path.join(a, 'memory', 'only.md'), 'new');
  const o = out();
  mergeInto(a, b, 'work', o);
  assert.strictEqual(read(path.join(b, 'memory', 'MEMORY.md')), '- one\r\n- three\n- two\n');
  assert.strictEqual(read(path.join(b, 'memory', 'x.md')), 'shared');
  assert.strictEqual(read(path.join(b, 'memory', 'x.md.conflict-work')), 'earlier');
  assert.strictEqual(read(path.join(b, 'memory', 'x.md.conflict-work-2')), 'mine');
  assert.strictEqual(read(path.join(b, 'memory', 'only.md')), 'new');
  assert.ok(!fs.existsSync(a));
});

test('writeAtomic: writes through a linked folder and a hard link, leaves no temp file', () => {
  const d = temp();
  put(path.join(d, 'real', 'f.json'), 'old');
  fs.symlinkSync(path.join(d, 'real'), path.join(d, 'link'), 'junction');
  writeAtomic(path.join(d, 'link', 'f.json'), 'new');
  assert.strictEqual(read(path.join(d, 'real', 'f.json')), 'new');
  fs.linkSync(path.join(d, 'real', 'f.json'), path.join(d, 'hard.json'));
  writeAtomic(path.join(d, 'hard.json'), 'both');
  assert.strictEqual(read(path.join(d, 'real', 'f.json')), 'both');
  assert.deepStrictEqual(fs.readdirSync(path.join(d, 'real')), ['f.json']);
});

test('agents: uncommitted work in their own copy, and one file with two owners', async () => {
  const d = temp(), main = path.join(d, 'game'), git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: 'pipe' });
  put(path.join(main, 'a.gd'), '1');
  git(main, 'init', '-q'); git(main, 'add', '.'); git(main, 'commit', '-qm', 'x');
  for (const n of ['one', 'one2']) git(main, 'worktree', 'add', '-q', path.join(d, 'nests', n), '-b', n);
  put(path.join(d, 'nests', 'one', 'new.gd'), '2');
  const t = new AgentTracker(), now = Date.now() + 25 * 60e3; // the commit is 25 minutes old then
  const say = (id, type, content, at) => t.note({ isSidechain: true, sessionId: 's', agentId: id, type, timestamp: new Date(at).toISOString(), message: { content } });
  const edit = (n) => [{ type: 'tool_use', name: 'Edit', input: { file_path: path.join(d, 'nests', n, 'a.gd') } }];
  say('A', 'user', `Work only in ${path.join(d, 'nests', 'one')}.`, now - 24 * 60e3); say('B', 'user', 'go', now - 5 * 60e3);
  say('A', 'assistant', edit('one'), now); say('B', 'assistant', edit('one2'), now);
  await t.refreshTrees(main, now);
  assert.strictEqual(t.treeOf(t.agents.get('A')), norm(path.join(d, 'nests', 'one')));
  assert.strictEqual(t.treeOf(t.agents.get('B')), norm(path.join(d, 'nests', 'one2')));
  assert.strictEqual(t.unsavedText(now), 'Not committed yet: A (1 files).');
  const text = t.digest('s', now);
  assert.match(text, /- A .*nothing committed for 24 min \(1 changed files\)/);
  assert.match(text, /Edited by two agents at once: a\.gd \(A and B\)\./);
  assert.doesNotMatch(t.digest('s', now), /two agents at once/); // once
});

test('worktrees: every spelling of a Windows path', { skip: process.platform !== 'win32' }, () => {
  for (const s of ['cd C:/x/n1 && ls', 'cd /c/x/n1 && ls', 'C:\\x\\n1\\a.gd']) assert.strictEqual(treeIn(s, ['c:/x/n1']), 'c:/x/n1');
  assert.strictEqual(treeIn('cd C:/x/n10', ['c:/x/n1']), '');
});
