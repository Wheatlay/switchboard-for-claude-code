'use strict';
// What the subagents of this folder are doing, from the lines Claude Code adds to their session logs: no
// agent is asked and no tokens are spent. A planned switch waits for them (the reload would end them), and
// Claude gets a short status of them while it leads several.
const fs = require('fs');
const { costOf } = require('./history');
const os = require('os');
const { listTrees, readTree, treeIn, norm } = require('./worktrees');
const { formatTokens } = require('./usage');

const QUIET_MS = 10 * 60e3; // no line for this long: it was stopped, or hangs
const SILENT_MS = 4 * 60e3; // worth a mention: a long command, or stuck
const RECENT_MS = 10 * 60e3; // the use compared between agents
const KEEP_MS = 60 * 60e3;
const LARGE_CONTEXT = 150e3; // from here every step is expensive
const UNSAVED_MS = 20 * 60e3; // work this old and not committed is worth a mention
const FAILING = 4; // failed tool calls in a row: it is going round in circles

// Claude Code keeps the task's name next to the log: agent-<id>.jsonl, agent-<id>.meta.json.
function readMeta(file) {
  try { return JSON.parse(fs.readFileSync(String(file).replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch { return {}; }
}

class AgentTracker {
  constructor() {
    this.agents = new Map(); // id -> see note()
    this.commands = new Map(); // id of a background command -> its conversation
    this.use = []; // { at, id, cost }: one per answer, the main conversations included
    this.main = '';
    this.roots = []; // copies of the repository, see worktrees.js
    this.trees = new Map(); // copy -> { files, commit }
    this.clashes = new Set(); // already mentioned
    this.lastAnswer = new Map(); // id -> message id: one answer is logged in several lines
  }

  note(o, file = '', now = Date.now()) {
    if (!o || (o.type !== 'user' && o.type !== 'assistant')) return;
    const at = Date.parse(o.timestamp) || now;
    const id = o.isSidechain ? o.agentId : `main ${o.sessionId}`;
    if (!id) return;
    const content = Array.isArray(o.message?.content) ? o.message.content : [];
    this.noteCommands(o, content);
    let a = null;
    if (o.isSidechain) {
      a = this.agents.get(id);
      if (!a) this.agents.set(id, (a = { id, file, session: o.sessionId, start: at, done: false, tokens: 0, context: 0, steps: 0, failing: 0, told: false, order: '', where: [], edits: new Set() }));
      a.at = at;
      if (o.type === 'user') {
        for (const c of content) if (c?.type === 'tool_result') a.failing = c.is_error ? a.failing + 1 : 0;
        if (!content.some((c) => c?.type === 'tool_result') && !o.isMeta) { // started, or sent on
          a.done = false; a.told = false; a.stopped = false;
          const text = typeof o.message?.content === 'string' ? o.message.content : content.map((c) => c?.text || '').join('\n');
          a.order ||= text.slice(0, 3000);
        }
      } else {
        // An agent ends with an answer or by handing its report back; an error (the limit) ends it too.
        a.failed = o.isApiErrorMessage === true;
        a.done = a.failed || ['end_turn', 'stop_sequence'].includes(o.message?.stop_reason)
          || content.some((c) => c?.type === 'tool_use' && c.name === 'SubagentHandback');
        for (const c of content) {
          if (c?.type !== 'tool_use') continue;
          const file = c.input?.file_path || c.input?.notebook_path;
          if (file && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(c.name)) a.edits.add(norm(file));
          const at = file || c.input?.command;
          if (typeof at === 'string') a.where = [at.slice(0, 1000), ...a.where].slice(0, 5);
        }
      }
    }
    const u = o.type === 'assistant' && !o.isApiErrorMessage && o.message?.usage;
    if (!u || (o.message.id && this.lastAnswer.get(id) === o.message.id)) return;
    this.lastAnswer.set(id, o.message.id);
    const t = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0 };
    this.use.push({ at, id, cost: costOf(o.message.model, t) || 0 });
    if (!a) return;
    a.model = o.message.model;
    a.context = t.input + t.cacheWrite + t.cacheRead;
    a.tokens += a.context + t.output;
    a.steps++;
  }

  // Commands left running in the background end with the Claude Code process of their conversation.
  noteCommands(o, content) {
    const id = o.toolUseResult?.backgroundTaskId;
    if (id) this.commands.set(id, o.sessionId);
    if (!this.commands.size) return;
    for (const c of content) if (c?.type === 'tool_use' && c.name === 'TaskStop') this.commands.delete(c.input?.task_id || c.input?.shell_id);
    const text = typeof o.message?.content === 'string' ? o.message.content : content.map((c) => c?.text || '').join('\n');
    if (text.includes('<task-notification>')) for (const m of text.matchAll(/<task-id>([^<]+)<\/task-id>/g)) this.commands.delete(m[1]);
  }

  // What closing a conversation would cut off: its working agents and its commands in the background.
  heldBy(session, now = Date.now()) {
    return [...this.agents.values()].filter((a) => a.session === session && !a.done && now - a.at <= QUIET_MS).length
      + [...this.commands.values()].filter((s) => s === session).length;
  }

  // Conversations with something still at work.
  sessions() {
    return new Set([...this.commands.values(), ...[...this.agents.values()].filter((a) => !a.done).map((a) => a.session)]);
  }

  // The conversation was closed, which ends all of it.
  end(session) {
    for (const a of this.agents.values()) if (a.session === session && !a.done) a.done = a.stopped = true;
    for (const [id, s] of this.commands) if (s === session) this.commands.delete(id);
  }

  // The copy an agent works in: by its latest commands and files, else by its order.
  treeOf(a) {
    for (const text of [...a.where, a.order]) { const r = treeIn(text, this.roots); if (r) return r; }
    return '';
  }

  // Asks git about the copies of the running agents. In the background, so that a status never waits for it.
  async refreshTrees(folder, now = Date.now()) {
    const on = [...this.agents.values()].filter((a) => !a.done && now - a.at <= QUIET_MS);
    if (!on.length) return;
    this.main = norm(folder);
    this.roots = await listTrees(folder);
    const used = [...new Set(on.map((a) => this.treeOf(a)).filter(Boolean))];
    this.trees = new Map(await Promise.all(used.map(async (r) => [r, await readTree(r)])));
  }

  // Changed files an agent has not committed, and for how long: { files, ms }; null when none or unknown.
  // Only in a copy of its own: in the main folder the changes may be anybody's.
  unsaved(a, now) {
    const t = this.trees.get(this.treeOf(a));
    return t?.files ? { files: t.files, ms: Math.max(0, now - Math.max(t.commit, a.start)) } : null;
  }

  // Files that two running agents have both edited: they will clash when merged, or overwrite each other in
  // one folder. Each is mentioned once.
  newClashes(session, now) {
    const owners = new Map(); // file, inside its copy -> names
    for (const a of this.agents.values()) {
      if (a.done || now - a.at > QUIET_MS || a.session !== session) continue;
      a.name ||= readMeta(a.file).description || a.id;
      const files = new Set([...a.edits].map((f) => { const r = treeIn(f, this.roots); return r ? f.slice(r.length + 1) : f.startsWith(this.main + '/') ? f.slice(this.main.length + 1) : f; }));
      for (const f of files) owners.set(f, [...(owners.get(f) || []), a]);
    }
    const out = [];
    for (const [f, who] of owners) {
      const key = `${f} ${who.map((a) => a.id).sort().join()}`;
      if (who.length < 2 || this.clashes.has(key)) continue;
      this.clashes.add(key);
      out.push(`${f} (${who.map((a) => a.name).join(' and ')})`);
    }
    return out;
  }

  prune(now) {
    this.use = this.use.filter((x) => now - x.at < RECENT_MS);
    for (const [id, a] of this.agents) if (now - a.at > KEEP_MS) { this.agents.delete(id); this.lastAnswer.delete(id); }
  }

  running(now = Date.now()) {
    return [...this.agents.values()].filter((a) => !a.done && now - a.at <= QUIET_MS).length;
  }

  // Everything known, the running ones first and among them the most expensive.
  list(now = Date.now(), session = '') {
    this.prune(now);
    const total = this.use.reduce((s, x) => s + x.cost, 0);
    const min = (ms) => Math.max(0, Math.round(ms / 60e3));
    return [...this.agents.values()].filter((a) => !session || a.session === session).map((a) => {
      a.name ||= readMeta(a.file).description || a.id;
      const share = total ? Math.round(100 * this.use.reduce((s, x) => s + (x.id === a.id ? x.cost : 0), 0) / total) : 0;
      const silent = now - a.at;
      return {
        id: a.id, name: String(a.name).replace(/\s+/g, ' ').slice(0, 60), model: String(a.model || '?').replace(/^claude-/, ''),
        state: a.stopped ? 'stopped' : a.failed ? 'failed' : a.done ? 'finished' : silent > QUIET_MS ? 'no sign of life' : 'working',
        minutes: min((a.done ? a.at : now) - a.start), share, tokens: a.tokens, context: a.context, steps: a.steps, silent: a.done ? 0 : silent, failing: a.done ? 0 : a.failing, told: a.told, unsaved: a.done ? null : this.unsaved(a, now),
      };
    }).sort((a, b) => (a.state === 'working' ? 0 : 1) - (b.state === 'working' ? 0 : 1) || b.share - a.share);
  }

  // For a warning that time runs out: who has work that is not committed; '' when nobody.
  unsavedText(now = Date.now()) {
    const list = this.list(now).filter((a) => a.state === 'working' && a.unsaved);
    return list.length ? `Not committed yet: ${list.map((a) => `${a.name} (${a.unsaved.files} files)`).join(', ')}.` : '';
  }

  // For the Claude that leads the agents of `session`: only what a decision hangs on, the rest is in
  // accounts_status. '' with fewer than two at work and none to report.
  digest(session, now = Date.now()) {
    const all = this.list(now, session);
    const on = all.filter((a) => a.state === 'working');
    const off = all.filter((a) => a.state !== 'working' && !a.told);
    if (on.length < 2 && !off.some((a) => a.state !== 'finished')) return '';
    for (const a of off) this.agents.get(a.id).told = true;
    const clashes = this.newClashes(session, now);
    const line = (a) => `- ${a.name} (${a.model}): ${a.minutes} min, ${a.share}% of the use`
      + (a.context >= LARGE_CONTEXT ? `, context ${formatTokens(a.context)}: large` : '')
      + (a.failing >= FAILING ? `, last ${a.failing} tool calls failed` : '')
      + (a.unsaved?.ms >= UNSAVED_MS ? `, nothing committed for ${Math.round(a.unsaved.ms / 60e3)} min (${a.unsaved.files} changed files)` : '')
      + (a.silent > SILENT_MS ? `, silent for ${Math.round(a.silent / 60e3)} min` : '');
    return [
      `${on.length} agent(s) working${on.length ? ':' : '.'}`, ...on.slice(0, 12).map(line),
      ...(on.length > 12 ? [`- and ${on.length - 12} more`] : []),
      ...(off.length ? [`Ended since the last update: ${off.slice(0, 12).map((a) => `${a.name} (${a.state}, ${a.minutes} min)`).join('; ')}.`] : []),
      ...(clashes.length ? [`Edited by two agents at once: ${clashes.slice(0, 5).join('; ')}${clashes.length > 5 ? ` and ${clashes.length - 5} more` : ''}. Give each file one owner, or expect a merge conflict.`] : []),
    ].join('\n');
  }
}

// A machine short of memory slows every agent down and kills programs; '' while there is enough.
function memoryLow(free = os.freemem(), total = os.totalmem()) {
  return free / total < 0.08 ? `The computer is short of memory (${(free / 2 ** 30).toFixed(1)} of ${Math.round(total / 2 ** 30)} GB free): start nothing more, fewer programs at once.` : '';
}

module.exports = { AgentTracker, memoryLow };
