'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { execFile } = require('child_process');
const { normalizeRemote, matchRule } = require('./lib/rules');
const { readIdentity, identityFiles, mtimeKey } = require('./lib/identity');
const { encodeProjectDir, isRateLimitEntry, formatTokens, totalTokens, TailReader } = require('./lib/usage');
const { updateHistory, sumDays, firstDay, daysAgo } = require('./lib/history');
const { ArtifactScanner, readRegistry, addToRegistry } = require('./lib/artifacts');
const { createPreviewServer } = require('./lib/preview');
const { fetchLimits, limitsText, limitsTable, fmtClock, project, addSample, pace, burn, fullAt, urgent, LoggedOut, TokenExpired } = require('./lib/limits');

const { compactSession, cacheExpired } = require('./lib/compact');
const { writeAtomic, removeLink, moveFs, mergeInto } = require('./lib/files');
const notices = require('./lib/notices');
const codex = require('./lib/codex');
const mcp = require('./lib/mcp');
const wake = require('./lib/wake');
const { AgentTracker, memoryLow } = require('./lib/agents');

const t = (message, ...args) => vscode.l10n.t(message, ...args);

const DEFAULT_ID = '__default__';
const K_ACCOUNTS = 'accounts'; // local: [{ id, dir, mode }]
const K_META = 'accountMeta'; // synced: { [id]: { name, color, icon } }
const K_ENV = 'accountEnv'; // local: { [id]: { NAME: value } } (may hold secrets, never synced)
const K_AVATARS = 'accountAvatars'; // local: { [id]: fileName }
const K_REPO_DEFAULTS = 'repoDefaults'; // synced
const K_LAST_APPLIED = 'lastAppliedRepoDefault';
const K_SELECTED = 'selectedAccount';
const K_PREVIOUS = 'previousAccount';
const K_IMPORT_PROMPTED = 'importPrompted';
const ORIGINAL_ENV = process.env.CLAUDE_CONFIG_DIR; // value VS Code was launched with

const COLORS = ['orange', 'green', 'blue', 'purple', 'pink', 'yellow', 'teal', 'red'];
const ICONS = [
  'account', 'briefcase', 'home', 'organization', 'rocket', 'beaker', 'code', 'terminal',
  'heart', 'star-full', 'flame', 'zap', 'globe', 'coffee', 'mortar-board', 'shield',
];

let ctx;
// Output > Switchboard for Claude Code. Console until activate creates the channel.
let log = { info: console.log, warn: console.warn, error: console.error };
let statusItem;
let currentRepo = null;
const identityCache = new Map(); // id -> { key, data }
let usageCache = null; // { at, accountId, data }
const accountItems = new Map(); // id -> StatusBarItem (one per account, replaces statusItem)
const limitItems = new Map(); // id -> StatusBarItem with the numbers, shown only when they need a background
const sepItems = new Map(); // id -> dim divider left of every account but the first
const limitsCache = new Map(); // id -> { data, error }
let statusLines = [];

// ───────────────────────── utilities ─────────────────────────

const cfg = (k) => vscode.workspace.getConfiguration('claudeAccounts').get(k);
const expandHome = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);
const homeClaudeDir = () => path.join(os.homedir(), '.claude');
const accountsRoot = () => expandHome(cfg('accountsRoot')) || path.join(os.homedir(), '.claude-accounts');
const timestamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const folderPath = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

function samePath(a, b) {
  if (!a || !b) return false;
  const n = (p) => path.resolve(expandHome(p)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
}

function git(args, cwd) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 4000, windowsHide: true }, (err, stdout) => {
      resolve(err ? null : String(stdout).trim());
    });
  });
}

function slugify(name) {
  return (
    name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'account'
  );
}

function initials(name) {
  const words = String(name).replace(/[()~/.]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const letters = words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0];
  return letters.toUpperCase();
}

const isCodicon = (icon) => ICONS.includes(icon) || /^[a-z][a-z0-9-]*$/.test(icon || '');
const themeColor = (c) => (c && COLORS.includes(c) ? new vscode.ThemeColor(`claudeAccounts.${c}`) : undefined);

// ───────────────────────── accounts & metadata ─────────────────────────

const getMeta = () => ctx.globalState.get(K_META, {});
const getEnvMap = () => ctx.globalState.get(K_ENV, {});
const getAvatars = () => ctx.globalState.get(K_AVATARS, {});

async function updateMeta(id, patch) {
  const meta = { ...getMeta() };
  meta[id] = { ...(meta[id] || {}), ...patch };
  for (const k of Object.keys(meta[id])) if (meta[id][k] === undefined) delete meta[id][k];
  await ctx.globalState.update(K_META, meta);
}

function decorate(rec) {
  const m = getMeta()[rec.id] || {};
  return {
    ...rec,
    name: m.name || rec.name || rec.id,
    color: m.color,
    icon: m.icon,
    env: getEnvMap()[rec.id] || {},
    avatar: getAvatars()[rec.id],
  };
}

function defaultAccount() {
  return decorate({ id: DEFAULT_ID, name: t('Default (~/.claude)'), dir: null, mode: 'original' });
}
const getRecords = () => ctx.globalState.get(K_ACCOUNTS, []);
const saveRecords = (list) => ctx.globalState.update(K_ACCOUNTS, list.map(({ id, dir, mode }) => ({ id, dir, mode })));
const getAccounts = () => getRecords().map(decorate);
const allAccounts = () => [defaultAccount(), ...getAccounts()];
// GPT (Codex) is shown next to the Claude accounts: limits, tokens, name and color. It is not in allAccounts(),
// because everything there may be linked to ~/.claude, or be what Claude Code runs on.
const GPT_ID = 'openai_gpt'; // no account folder gets this name: slugs have no underscore
const codexBin = () => codex.findCodex(vscode.extensions.getExtension('openai.chatgpt')?.extensionPath);
function gptAccount() {
  if (!cfg('showGpt') || !fs.existsSync(codex.authFile()) || !codexBin()) return null;
  return decorate({ id: GPT_ID, name: 'GPT', dir: codex.codexHome(), mode: 'gpt' });
}
const isGpt = (a) => a?.id === GPT_ID && a.mode === 'gpt';
const shownAccounts = () => [...allAccounts(), gptAccount()].filter(Boolean);
const findAccount = (id) => allAccounts().find((a) => a.id === id);
const getRepoDefaults = () => ctx.globalState.get(K_REPO_DEFAULTS, {});
const saveRepoDefaults = (m) => ctx.globalState.update(K_REPO_DEFAULTS, m);

// 1.0 kept the name inside the local record; 1.1 keeps it in synced metadata.
async function migrate() {
  const recs = getRecords();
  if (!recs.some((r) => r.name)) return;
  const meta = { ...getMeta() };
  for (const r of recs) if (r.name && !meta[r.id]?.name) meta[r.id] = { ...(meta[r.id] || {}), name: r.name };
  await ctx.globalState.update(K_META, meta);
  await saveRecords(recs);
}

function findAccountByRef(ref) {
  if (!ref) return null;
  const s = String(ref).toLowerCase();
  return allAccounts().find((a) => a.id.toLowerCase() === s) || allAccounts().find((a) => a.name.toLowerCase() === s) || null;
}

function modeLabel(m) {
  if (m === 'shared') return t('shared profile');
  if (m === 'isolated') return t('isolated profile');
  if (m === 'original') return t('original');
  if (m === 'gpt') return t('Codex');
  return '?';
}

const configDirOf = (a) => a.dir || ORIGINAL_ENV || homeClaudeDir();

// Where the selection is remembered: per workspace (each window/repo) or globally.
const store = () => (cfg('scope') === 'user' ? ctx.globalState : ctx.workspaceState);
const selectedAccount = () => findAccount(store().get(K_SELECTED)) || defaultAccount();

// CLAUDE_CONFIG_DIR in claudeCode.environmentVariables (User settings) takes precedence
// over the process environment and would defeat switching.
function overridingSetting() {
  const list = vscode.workspace.getConfiguration('claudeCode').get('environmentVariables');
  if (!Array.isArray(list)) return null;
  const e = list.find((v) => v && v.name === 'CLAUDE_CONFIG_DIR');
  return e && e.value ? e.value : null;
}

// ───────────────────────── applying an account ─────────────────────────

const continuesAcrossAccounts = () => !!(cfg('shareHistory') && cfg('continueAcrossAccounts'));

const touchedEnv = new Map(); // variable -> value before this extension changed it

function setProcessEnv(name, value) {
  if (!touchedEnv.has(name)) touchedEnv.set(name, process.env[name]);
  if (value === undefined) {
    const orig = touchedEnv.get(name);
    if (orig === undefined) delete process.env[name];
    else process.env[name] = orig;
  } else {
    process.env[name] = value;
  }
}

function desiredEnv(account) {
  // Since 2.1.347 Claude Code refuses to continue a conversation on another account than it started on.
  // With shared history that is the point of switching; this is Claude Code's own switch for it.
  const env = { ...(continuesAcrossAccounts() ? { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' } : {}), ...(account.env || {}) };
  delete env.CLAUDE_CONFIG_DIR;
  if (account.dir) env.CLAUDE_CONFIG_DIR = account.dir;
  return env;
}

function applyEnv(account) {
  // The window's extension host: the Claude Code extension inherits this environment
  // when it starts the CLI. Every VS Code window has its own extension host.
  const env = desiredEnv(account);
  if (toolsUrl) env[mcp.ENV] = toolsUrl;
  for (const name of touchedEnv.keys()) if (!(name in env)) setProcessEnv(name, undefined);
  for (const [name, value] of Object.entries(env)) setProcessEnv(name, value);

  // Integrated terminals of this window.
  const coll = ctx.environmentVariableCollection;
  coll.persistent = false;
  coll.clear();
  if (cfg('applyToTerminal')) {
    for (const [name, value] of Object.entries(env)) coll.replace(name, value);
    coll.description = t('Claude Code account: {0}', account.name);
  }
  // Only CLAUDE_CONFIG_DIR's value; other variables may hold secrets.
  const others = Object.keys(env).filter((n) => n !== 'CLAUDE_CONFIG_DIR');
  log.info(`Applied ${account.name}: CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR ?? '(unset, Claude Code uses ~/.claude)'}${!env.CLAUDE_CONFIG_DIR && ORIGINAL_ENV ? ' (inherited from how VS Code was started)' : ''}`
    + (others.length ? `, also ${others.join(', ')}` : '') + (cfg('applyToTerminal') ? ', terminals too' : ', not in terminals'));
}

// `resume`: the conversation a usage limit cut off, which the reloaded window continues with "continue".
let switching = false; // compacting takes a while: a second switch must not start meanwhile
async function selectAccount(account, reason, opts = {}) {
  if (switching) { log.info(`Switch to ${account.name} ignored: another switch is in progress`); return; }
  switching = true;
  if (compacting) { // it would go on writing to a conversation that is being moved
    plannedCompact = null;
    compacting.stop();
    for (let i = 0; compacting && i < 150; i++) await sleep(100);
  }
  try { return await doSelectAccount(account, reason, opts); } finally { switching = false; }
}

// `note`: a message for Claude after the reload, in conversation `noteSession` (its own switch_account).
async function doSelectAccount(account, reason, { reload = true, resume = '', note = '', noteSession = '' } = {}) {
  const prev = selectedAccount();
  if (prev.id !== account.id) {
    // Text typed but not sent goes back into Claude Code after the reload. Kept per workspace: every
    // window restarts on a switch, and only this one knows which conversation it belongs to.
    let draft = await readDraft().catch(() => '');
    if (!draft.trim()) draft = '';
    if (draft) log.info('Switch: carrying over the text typed in Claude Code (not sent)');
    const text = note || draft || (resume ? t('continue') : '');
    // Text typed in a new conversation does not belong in the closed one before it.
    const last = lastSessionId && conversationOpen(lastSessionId) ? lastSessionId : '';
    if (text) {
      await ctx.workspaceState.update(K_PENDING_PROMPT, {
        text, sessionId: noteSession || resume || last, at: Date.now(), from: prev.name,
        limit: !!resume, note: !!note, draft: note ? draft : '',
      });
    }
    const compacted = reload ? await compactBeforeSwitch(prev, account, resume, !!note) : null;
    await store().update(K_PREVIOUS, prev.id);
    if (reload) await ctx.workspaceState.update(K_SWITCHED, { to: account.id, at: Date.now(), compacted });
    // The 10-minute life of the text starts at the reload, not before a long compact.
    const pending = ctx.workspaceState.get(K_PENDING_PROMPT);
    if (text && pending) await ctx.workspaceState.update(K_PENDING_PROMPT, { ...pending, at: Date.now() });
  }
  await store().update(K_SELECTED, account.id);
  applyEnv(account);
  switching = false; // the reload question below may stay open for long
  log.info(`Switched ${prev.name} → ${account.name}` + (reason ? ` (${reason})` : '') + ` · reload: ${reload ? cfg('reloadBehavior') : 'offered'}`);
  updateStatus();
  const msg = reason
    ? t('Claude Code account: {0} ({1}).', account.name, reason)
    : t('Claude Code account: {0}.', account.name);
  if (reload && prev.id !== account.id && cfg('reloadBehavior') === 'always') {
    switching = true;
    const why = await quickSwitch().catch((e) => e?.message || String(e));
    switching = false;
    if (!why) return;
    log.info(`Reloading the window: ${why}`);
  }
  if (reload) return maybeReload(msg);
  const reloadBtn = t('Reload');
  const pick = await vscode.window.showInformationMessage(
    t('{0} If the Claude Code panel was already open, reload the window.', msg), reloadBtn);
  if (pick === reloadBtn) await vscode.commands.executeCommand('workbench.action.reloadWindow');
}

const K_SWITCHED = 'switched';
const NEARLY_FULL = 98; // % used: too little left to compact on that account

// Why the conversation of this window is not compacted before a switch; '' when it is.
// `goesOn`: the conversation continues by itself after the switch, with Claude's own note.
function noCompactReason(resume = '', goesOn = false) {
  if (!cfg('compactBeforeSwitch')) return 'turned off';
  if (!cfg('shareHistory')) return 'history is not shared, so the conversation stays behind';
  // Without a reload Claude Code keeps working on the long version it has in memory.
  if (cfg('reloadBehavior') !== 'always') return 'the window does not reload by itself';
  const id = resume || keepWarm.sessionId;
  if (!id || keepWarm.sessionId !== id) return 'no conversation used in this window since it started';
  if (keepWarm.context < compactMinContext()) return `the conversation is short (${keepWarm.context} tokens)`;
  if (!resume && !keepWarm.endTurn) return 'Claude is not done with its turn';
  // Compacting would read all of it at full price, for a conversation the user may not go on with.
  if (!resume && !goesOn && cacheExpired(keepWarm)) return `its prompt cache has expired (last used ${Math.round((Date.now() - keepWarm.lastAt) / 60e3)} min ago)`;
  return '';
}
// Whether a conversation is still open. Closing its tab leaves no trace in the logs that `sessions`, `keepWarm`,
// `lastSessionId` and `agents` are filled from, so ask here before acting on one of them. True when it cannot be told.
function conversationOpen(sessionId) {
  const live = wake.liveSessions(allAccounts().map((a) => a.dir || ORIGINAL_ENV || homeClaudeDir()));
  return !live || live.has(sessionId) || alive(waiterPids.get(sessionId));
}
// Turns, agents and hooks of closed conversations: they ended, but nothing in the logs says so.
function forgetClosed() {
  waiters.releaseDead();
  for (const id of new Set([...sessions.keys(), ...agents.sessions()])) {
    if (conversationOpen(id)) continue;
    sessions.delete(id);
    agents.end(id);
  }
}
const compactMinContext = () => Math.max(0, Number(cfg('compactBeforeSwitchMinContext') ?? 100000) || 0);

// A shorter conversation makes the first answer on the new account cheap: that account has nothing cached.
// Done by the account being left, or by the new one when the old one has no limit left for it.
async function compactBeforeSwitch(from, to, resume, goesOn) {
  const why = noCompactReason(resume, goesOn);
  if (why) { log.info(`Compact before the switch: skipped, ${why}`); return null; }
  // One the switch continues by itself is opened again for that.
  if (!resume && !goesOn && !conversationOpen(keepWarm.sessionId)) { log.info('Compact before the switch: skipped, the conversation is closed'); return null; }
  const full = (a) => {
    const d = limitsCache.get(a.id)?.data;
    const u = d && project(d);
    return !!u && Math.max(u.u5, u.u7) >= NEARLY_FULL;
  };
  const by = !resume && !full(from) ? from : continuesAcrossAccounts() && !full(to) ? to : null;
  const bin = bundledClaude();
  if (!by || !bin) { log.info(`Compact before the switch: skipped, ${bin ? 'no account has enough limit left' : 'Claude Code CLI not found'}`); return null; }
  const sessionId = resume || keepWarm.sessionId;
  const started = Date.now();
  const res = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, cancellable: true,
    title: t('Compacting the conversation ({0} tokens), then switching to {1}', formatTokens(keepWarm.context), to.name),
  }, (progress, token) => {
    progress.report({ message: t('Cancel switches without compacting.') });
    return compactSession({
      bin, configDir: by.dir || ORIGINAL_ENV, sessionId, cwd: folderPath(),
      onCancel: (stop) => token.onCancellationRequested(stop),
    });
  });
  if (res.error) log.warn(`Compact before the switch failed on ${by.name}, switching without it: ${res.error}`);
  else if (res.cancelled) log.info('Compact before the switch: cancelled, switching without it');
  else log.info(`Compacted on ${by.name} in ${Math.round((Date.now() - started) / 1e3)} s: ${res.pre} → ${res.post} tokens`);
  return res.pre ? res : null;
}

// A switch without reloading the window. Claude Code reads the account whenever it starts a conversation, so it
// is enough to close the open ones and to let it open them again: a new process, on the new account.
// Returns '' when done, or why the window has to reload instead.
const isClaudeTab = (x) => /claudeVSCodePanel$/.test(x.input?.viewType || '');
const claudeTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(isClaudeTab);
const MAX_QUICK_TABS = 8; // Claude Code remembers only so many closed conversations
async function quickSwitch() {
  if (!continuesAcrossAccounts()) return 'conversations stay with their account';
  forgetClosed();
  if ([...sessions.values()].some((s) => !s.done && Date.now() - s.at < 10 * 60e3)) return 'Claude is in the middle of a turn';
  const started = Date.now();
  const tabs = claudeTabs();
  if (tabs.length > MAX_QUICK_TABS) return `${tabs.length} conversations are open`;
  if (tabs.some((x) => x.isDirty)) return 'a conversation tab has unsaved input';
  const before = await wake.ownClaudes();
  if (!before) return 'the running conversations could not be listed';
  if (!tabs.length && before.length) return 'a conversation is open in the side bar';
  // The last one closed is reopened first. The one in front goes first, to be back last and in front again.
  const front = tabs.find((x) => x.isActive && x.group.isActive) || tabs.find((x) => x.isActive);
  const isNew = (x) => /^(Claude Code|New Session|Untitled)$/i.test(x.label); // nothing to come back to
  const back = tabs.filter((x) => !isNew(x)).length;
  waiters.releaseAll(); // Claude Code quits only after its background hooks
  for (const x of [...(front ? [front] : []), ...tabs.filter((y) => y !== front).reverse()]) await vscode.window.tabGroups.close(x, true);
  const listed = Date.now();
  for (const until = Date.now() + 8000; before.some(alive) && Date.now() < until;) await sleep(100);
  const stuck = before.some(alive);
  const closed = Date.now(); // the side bar, or one that does not quit: it keeps the old account
  if (!stuck) await restartWatching();
  // Text for a conversation can only be put in while it opens.
  const pending = ctx.workspaceState.get(K_PENDING_PROMPT);
  const draftFirst = !stuck && pending && !pending.note && !pending.limit;
  if (draftFirst) { await restorePendingPrompt(ctx); await tabCount(1); }
  const want = back + (draftFirst && !pending.sessionId ? 1 : 0); // the text got a new conversation of its own
  while (claudeTabs().length < want) {
    const n = claudeTabs().length;
    await vscode.commands.executeCommand('claude-vscode.reopenClosedSession');
    if (!(await tabCount(n + 1))) return 'a conversation could not be reopened';
  }
  if (stuck) return 'a conversation outside the editor tabs keeps running';
  if (tabs.length && !back && !claudeTabs().length) await vscode.commands.executeCommand('claude-vscode.editor.open');
  log.info(`Switched without a reload in ${((Date.now() - started) / 1e3).toFixed(1)} s (${before.length} process(es) listed ${((listed - started) / 1e3).toFixed(1)}, ended ${((closed - listed) / 1e3).toFixed(1)}), ${back} conversation(s) reopened`);
  if (!draftFirst) restorePendingPrompt(ctx).catch(showError); // not awaited: it may ask something
  return '';
}
async function tabCount(n) {
  for (let i = 0; i < 40 && claudeTabs().length < n; i++) await sleep(150);
  return claudeTabs().length >= n;
}
// What a reload would start afresh: nothing is cached on the new account, and limits hit before do not count.
async function restartWatching() {
  if (keepWarm.timer) clearTimeout(keepWarm.timer);
  Object.assign(keepWarm, { timer: null, pings: 0, sessionId: '', lastAt: 0, context: 0, endTurn: false, pendingSince: 0 });
  sessions.clear();
  reminderSeen = ''; // being reopened, not closed by the user
  agents.commands.clear(); // they ended with their conversations
  plannedCompact = null;
  stopTypingCompact();
  updatePlanItem();
  waiters.releaseAll();
  lastLimitPrompt = 0;
  // The account may have been added, or fallen behind, since this window started.
  for (const a of getAccounts()) if (a.mode === 'shared' && a.dir) syncMcpServers(a.dir);
  registerTools();
  syncFolderTrust();
  checkSharedHealth().catch(showError); // not awaited: it may ask something
  await startLimitWatcher(ctx);
  refreshCurrentUsage();
  refreshLimits({ force: true });
}

async function maybeReload(msg) {
  const b = cfg('reloadBehavior');
  if (b === 'always') return vscode.commands.executeCommand('workbench.action.reloadWindow');
  if (b === 'never') {
    vscode.window.showInformationMessage(t('{0} Takes effect after the window reloads.', msg));
    return;
  }
  const reloadBtn = t('Reload');
  const pick = await vscode.window.showInformationMessage(t('{0} Reload the window now?', msg), reloadBtn, t('Later'));
  if (pick === reloadBtn) await vscode.commands.executeCommand('workbench.action.reloadWindow');
}

async function checkOverridingSetting() {
  const dir = overridingSetting();
  if (!dir) return;
  const removeBtn = t('Remove that entry');
  const pick = await vscode.window.showWarningMessage(
    t('Your user settings set CLAUDE_CONFIG_DIR={0} in claudeCode.environmentVariables. It takes precedence and makes every window use that folder, ignoring account switching.', dir),
    removeBtn,
    t('Ignore')
  );
  if (pick !== removeBtn) return;
  const c = vscode.workspace.getConfiguration('claudeCode');
  const list = (c.inspect('environmentVariables')?.globalValue || []).filter((v) => v && v.name !== 'CLAUDE_CONFIG_DIR');
  await c.update('environmentVariables', list.length ? list : undefined, vscode.ConfigurationTarget.Global);
  updateStatus();
  await maybeReload(t('Entry removed.'));
}

// ───────────────────────── shared items (links) ─────────────────────────

// Never linked: Claude Code refuses to write through a linked folder ("parent-directory symlink
// resolution changed"), whatever the permission rules say, so plan mode could not save plans.
const NEVER_LINK = ['plans'];
const historyItems = () => (cfg('shareHistory') ? cfg('historyItems') || [] : []).filter((i) => !NEVER_LINK.includes(i));
// Config items for shared-profile mode (history is handled separately).
const configItems = () => (cfg('sharedItems') || []).filter((i) => !(cfg('historyItems') || []).includes(i) && !NEVER_LINK.includes(i));

function isLinkedTo(d, s) {
  try {
    const st = fs.lstatSync(d);
    if (st.isSymbolicLink()) return samePath(fs.realpathSync(d), fs.realpathSync(s));
    if (st.isFile()) {
      const a = fs.statSync(d, { bigint: true });
      const b = fs.statSync(s, { bigint: true });
      return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev; // hard link
    }
  } catch {
    /* does not exist */
  }
  return false;
}

function linkItems(dir, items, { replaceLocal = false, mergeDirs = false, merge = false, tag = 'account' } = {}) {
  const src = homeClaudeDir();
  const out = { linked: [], copied: [], skipped: [], backedUp: [], merged: 0, conflicts: [] };
  for (const item of items) {
    const s = path.join(src, item);
    const d = path.join(dir, item);
    if (isLinkedTo(d, s)) { out.linked.push(item); continue; }

    let st = null;
    try { st = fs.lstatSync(d); } catch { /* does not exist */ }
    if (st && st.isSymbolicLink()) { removeLink(d); st = null; }

    if (!fs.existsSync(s)) {
      if (!merge) { out.skipped.push(t('{0} (not present in ~/.claude)', item)); continue; }
      fs.mkdirSync(src, { recursive: true });
      if (st) { moveFs(d, s); st = null; out.merged++; }
      else if (path.extname(item)) fs.writeFileSync(s, '');
      else fs.mkdirSync(s, { recursive: true });
    }

    if (st) {
      if (merge || (mergeDirs && item !== 'plugins' && st.isDirectory())) mergeInto(d, s, tag, out);
      else if (replaceLocal) { const bak = `${d}.bak-${timestamp()}`; fs.renameSync(d, bak); out.backedUp.push(path.basename(bak)); }
      else { out.skipped.push(t('{0} (this account already has its own version)', item)); continue; }
    }

    const isDir = fs.statSync(s).isDirectory();
    try {
      fs.symlinkSync(s, d, isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
      out.linked.push(item);
    } catch (e) {
      if (isDir) { out.skipped.push(`${item} (${e.code || e.message})`); continue; }
      try { fs.linkSync(s, d); out.linked.push(item); } // Windows without symlink permission
      catch {
        if (merge) { out.skipped.push(t('{0} (could not create link)', item)); continue; }
        fs.copyFileSync(s, d); out.copied.push(item);
      }
    }
  }
  return out;
}

const linkSharedItems = (dir, opts) => linkItems(dir, configItems(), opts);
const linkHistory = (dir, tag) => linkItems(dir, historyItems(), { merge: true, tag });

// User-scope MCP servers live in .claude.json, which stays per account (it also holds the login).
// Copies servers the default profile has and the account lacks; never overwrites or removes.
function syncMcpServers(dir) {
  const src = ORIGINAL_ENV ? path.join(ORIGINAL_ENV, '.claude.json') : path.join(os.homedir(), '.claude.json');
  const dst = path.join(dir, '.claude.json');
  if (samePath(src, dst)) return [];
  try {
    const from = JSON.parse(fs.readFileSync(src, 'utf8')).mcpServers || {};
    let to = {};
    try { to = JSON.parse(fs.readFileSync(dst, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const servers = to.mcpServers || {};
    const added = Object.keys(from).filter((k) => !(k in servers));
    if (!added.length) return [];
    for (const k of added) servers[k] = from[k];
    to.mcpServers = servers;
    writeAtomic(dst, JSON.stringify(to, null, 2));
    log.info(`MCP servers copied to ${dir}: ${added.join(', ')}`);
    return added;
  } catch (e) {
    log.warn(`MCP servers not synced to ${dir}: ${e.message}`);
    return [];
  }
}

// Folder trust (hasTrustDialogAccepted) is stored per account in .claude.json, so after a
// switch Claude Code asks again for folders already trusted elsewhere. Trusting a folder in
// one account trusts it in all of them; only adds trust, never removes it.
function syncFolderTrust() {
  const files = [...new Set(allAccounts().map((a) => {
    const { dir, legacy } = identityArgs(a);
    return path.resolve(legacy || path.join(dir, '.claude.json'));
  }))];
  // The CLI looks keys up exactly as "C:/path", but VS Code sometimes saves "c:/path"; a
  // lowercase-drive key then never counts. Canonical form: forward slashes, uppercase drive.
  const canon = (k) => {
    const s = k.replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:/i.test(s) ? s[0].toUpperCase() + s.slice(1) : s;
  };
  const data = new Map();
  const trusted = new Set();
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      data.set(f, j);
      for (const [k, v] of Object.entries(j.projects || {})) if (v && v.hasTrustDialogAccepted === true) trusted.add(canon(k));
    } catch (e) { if (e.code !== 'ENOENT') log.warn(`Folder trust not read from ${f}: ${e.message}`); }
  }
  for (const [f, j] of data) {
    const projects = j.projects || {};
    const added = [...trusted].filter((k) => !(projects[k] && projects[k].hasTrustDialogAccepted === true));
    if (!added.length) continue;
    try {
      // Re-read right before writing so a concurrent CLI write is not lost.
      const fresh = JSON.parse(fs.readFileSync(f, 'utf8'));
      fresh.projects = fresh.projects || {};
      for (const k of added) fresh.projects[k] = { ...(fresh.projects[k] || {}), hasTrustDialogAccepted: true };
      writeAtomic(f, JSON.stringify(fresh, null, 2));
      log.info(`Folder trust copied to ${f}: ${added.length} folder(s)`);
    } catch (e) { log.warn(`Folder trust not synced to ${f}: ${e.message}`); }
  }
}

// Undoes links. copy=true creates independent copies; copy=false leaves the account empty.
function unlinkItems(dir, items, { copy = true } = {}) {
  const src = homeClaudeDir();
  const done = [];
  for (const item of items) {
    const s = path.join(src, item);
    const d = path.join(dir, item);
    if (!isLinkedTo(d, s)) continue;
    if (fs.lstatSync(d).isSymbolicLink()) removeLink(d); else fs.unlinkSync(d);
    if (copy) fs.cpSync(s, d, { recursive: true });
    done.push(item);
  }
  return done;
}
const unlinkSharedItems = (dir) => unlinkItems(dir, configItems());

function brokenShares(account) {
  if (!account || !account.dir) return [];
  const src = homeClaudeDir();
  const cfgBroken = account.mode === 'shared'
    ? configItems().filter((i) => fs.existsSync(path.join(src, i)) && !isLinkedTo(path.join(account.dir, i), path.join(src, i)))
    : [];
  // A link to an item Claude Code has since removed from ~/.claude (e.g. todos) is not broken; nothing is left to share.
  const danglingLink = (d, s) => { if (fs.existsSync(s)) return false; try { return fs.lstatSync(d).isSymbolicLink(); } catch { return true; } };
  const histBroken = historyItems().filter((i) => !isLinkedTo(path.join(account.dir, i), path.join(src, i)) && !danglingLink(path.join(account.dir, i), path.join(src, i)));
  return [...cfgBroken, ...histBroken];
}

function removeAccountDir(dir) {
  // Remove links before deleting so ~/.claude is never followed into.
  if (!fs.existsSync(dir) || samePath(dir, homeClaudeDir()) || samePath(dir, os.homedir()) || path.dirname(path.resolve(dir)) === path.resolve(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    const p = path.join(dir, entry);
    try { if (fs.lstatSync(p).isSymbolicLink()) removeLink(p); } catch { /* ignore */ }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function describe(r) {
  const parts = [];
  if (r.linked.length) parts.push(t('Shared: {0}.', r.linked.join(', ')));
  if (r.copied.length) parts.push(t('Copied (no link possible, will not sync): {0}.', r.copied.join(', ')));
  if (r.backedUp.length) parts.push(t('Backups: {0}.', r.backedUp.join(', ')));
  if (r.merged) parts.push(t('History items merged: {0}.', r.merged));
  if (r.conflicts.length) parts.push(t('Conflicts kept next to the original: {0}.', r.conflicts.join(', ')));
  if (r.skipped.length) parts.push(t('Skipped: {0}.', r.skipped.join('; ')));
  return parts.length ? ' ' + parts.join(' ') : '';
}

// ───────────────────────── repository & rules ─────────────────────────

async function detectRepo() {
  const folder = folderPath();
  if (!folder) return null;
  const [remote, root] = await Promise.all([
    git(['config', '--get', 'remote.origin.url'], folder),
    git(['rev-parse', '--show-toplevel'], folder),
  ]);
  const rootPath = root ? path.resolve(root) : null;
  const base = { folder, remote: remote || null, root: rootPath };
  if (remote) return { ...base, key: 'remote:' + normalizeRemote(remote), label: remote };
  const p = rootPath || folder;
  return { ...base, key: 'path:' + (process.platform === 'win32' ? p.toLowerCase() : p), label: p };
}

// Explicit repository default wins; otherwise the first matching rule.
function resolveDefault() {
  if (!currentRepo) return null;
  const id = getRepoDefaults()[currentRepo.key];
  const repoAcc = id && findAccount(id);
  if (repoAcc) return { account: repoAcc, source: 'repo' };
  const rule = matchRule(cfg('rules'), {
    folder: currentRepo.folder,
    remote: currentRepo.remote,
    home: os.homedir(),
    platform: process.platform,
  });
  const ruleAcc = rule && findAccountByRef(rule.account);
  return ruleAcc ? { account: ruleAcc, source: 'rule', pattern: rule.pattern } : null;
}

// One block in the log with everything that decides which account Claude Code ends up using.
function logDiagnostics(claudeWasActive) {
  const cur = selectedAccount();
  const id = identityOf(cur);
  const cc = vscode.extensions.getExtension('anthropic.claude-code');
  const lines = [
    `VS Code ${vscode.version}, ${process.platform}; Claude Code extension ${cc ? cc.packageJSON.version : 'NOT INSTALLED'}`
      + (claudeWasActive ? ' (was running before Switchboard: it keeps the previous account until a reload)' : ''),
    `Settings: scope=${cfg('scope')}, reloadBehavior=${cfg('reloadBehavior')}, applyToTerminal=${cfg('applyToTerminal')}, shareHistory=${cfg('shareHistory')}, autoApplyRepoDefault=${cfg('autoApplyRepoDefault')}`,
    `CLAUDE_CONFIG_DIR when VS Code started: ${ORIGINAL_ENV || '(unset)'}`,
    'Accounts: ' + allAccounts().map((a) => `${a.name} [${a.mode || 'original'}] ${configDirOf(a)}${fs.existsSync(configDirOf(a)) ? '' : ' (FOLDER MISSING)'}`).join('; '),
    `Selected in this window: ${cur.name}, ${configDirOf(cur)}, ${id ? (id.loggedIn ? 'logged in' + (id.email ? ' as ' + id.email : '') : 'NOT LOGGED IN') : 'login unknown'}`,
  ];
  const over = overridingSetting();
  if (over) lines.push(`PROBLEM: claudeCode.environmentVariables sets CLAUDE_CONFIG_DIR=${over}, which overrides switching`);
  const d = resolveDefault();
  if (d) lines.push(`Default for this folder: ${d.account.name} (${d.source === 'rule' ? 'rule ' + d.pattern : 'repository'})`);
  log.info('Diagnostics:\n  ' + lines.join('\n  '));
}

async function autoApply() {
  if (!cfg('autoApplyRepoDefault')) return;
  const d = resolveDefault();
  if (!d) return;
  // Only applies when the resolved default changes; manual switches in this window are respected.
  if (ctx.workspaceState.get(K_LAST_APPLIED) === d.account.id) {
    log.info(`Default ${d.account.name} (${d.source === 'rule' ? 'rule ' + d.pattern : 'repository'}) was already applied here once; keeping ${selectedAccount().name}`);
    return;
  }
  await ctx.workspaceState.update(K_LAST_APPLIED, d.account.id);
  if (selectedAccount().id === d.account.id) return;
  if (isDrained(d.account)) {
    log.info(`Default ${d.account.name} has its usage limit used up; keeping ${selectedAccount().name}`);
    return;
  }
  const reason = d.source === 'rule' ? t('rule {0}', d.pattern) : t('repository default');
  await selectAccount(d.account, reason, { reload: false });
}

// ───────────────────────── identity (plan, e-mail) ─────────────────────────

function identityArgs(a) {
  const dir = configDirOf(a);
  const legacy = a.id === DEFAULT_ID && !ORIGINAL_ENV ? path.join(os.homedir(), '.claude.json') : undefined;
  return { dir, legacy };
}

async function refreshIdentity(a) {
  if (isGpt(a)) {
    const data = codex.readCodexIdentity(a.dir);
    identityCache.set(a.id, { key: '', data });
    return data;
  }
  const { dir, legacy } = identityArgs(a);
  const key = await mtimeKey(identityFiles(dir, legacy));
  const cached = identityCache.get(a.id);
  if (cached && cached.key === key) return cached.data;
  const data = await readIdentity(dir, { legacyJsonPath: legacy });
  identityCache.set(a.id, { key, data });
  return data;
}

async function refreshAllIdentities() {
  await Promise.all(shownAccounts().map((a) => refreshIdentity(a).catch(() => null)));
  if (cfg('gravatar')) await Promise.all(shownAccounts().map((a) => ensureGravatar(a).catch(() => null)));
  updateStatus();
}

const identityOf = (a) => identityCache.get(a.id)?.data || null;

function identityLine(a) {
  const id = identityOf(a);
  if (!id) return '';
  if (!id.loggedIn) return t('not logged in');
  // A personal plan's organization is just "<email>'s Organization": noise.
  const org = id.organization && id.organization !== `${id.email}'s Organization` ? id.organization : null;
  return [id.email, cfg('showPlan') ? id.plan : null, org].filter(Boolean).join(' · ');
}

// ───────────────────────── avatars ─────────────────────────

const storageDir = (...p) => path.join(ctx.globalStorageUri.fsPath, ...p);

function avatarUri(a) {
  if (a.avatar) {
    const p = storageDir('avatars', a.avatar);
    if (fs.existsSync(p)) return vscode.Uri.file(p);
  }
  if (cfg('gravatar')) {
    const email = identityOf(a)?.email;
    if (email) {
      const p = storageDir('gravatar', gravatarHash(email) + '.png');
      if (fs.existsSync(p) && fs.statSync(p).size > 0) return vscode.Uri.file(p);
    }
  }
  return undefined;
}

const gravatarHash = (email) => crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

// Opt-in only: the single network request this extension can make.
async function ensureGravatar(a) {
  const email = identityOf(a)?.email;
  if (!email) return;
  const file = storageDir('gravatar', gravatarHash(email) + '.png');
  try {
    const st = fs.statSync(file);
    const maxAge = st.size > 0 ? 7 * 864e5 : 864e5; // empty file = "no gravatar", retry daily
    if (Date.now() - st.mtimeMs < maxAge) return;
  } catch { /* not cached */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const url = `https://www.gravatar.com/avatar/${gravatarHash(email)}?s=64&d=404`;
  const buf = await new Promise((resolve) => {
    const req = https.get(url, { timeout: 5000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return resolve(Buffer.alloc(0)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
  if (buf) fs.writeFileSync(file, buf);
}

// ───────────────────────── usage & limits ─────────────────────────

const projectsDirOf = (a) => path.join(configDirOf(a), 'projects');

const historyFile = () => path.join(ctx.globalStorageUri.fsPath, 'usage-history.json');

async function computeUsage(a) {
  if (isGpt(a)) return updateHistory(historyFile(), path.join(a.dir, 'sessions'), Date.now(), codex.summarizeCodex);
  return updateHistory(historyFile(), projectsDirOf(a));
}

async function refreshCurrentUsage() {
  const a = selectedAccount();
  try {
    usageCache = { at: Date.now(), accountId: a.id, data: await computeUsage(a) };
    updateStatus();
  } catch { /* best effort */ }
}

// ───────────────────────── local artifact preview ─────────────────────────
// A claude.ai artifact opens only in a browser logged into the account that published it.
// The window that gets the port serves every account's artifacts on 127.0.0.1, found in the logs.

let preview = null; // { srv, scanner, startedAt, owner, ready, polling, timer, portBlocked }
const artifactsFile = () => path.join(ctx.globalStorageUri.fsPath, 'artifacts.json');
const previewPort = () => cfg('artifactPreviewPort') || 4999;
const previewUrl = (id) => `http://127.0.0.1:${previewPort()}/` + (id ? `a/${encodeURIComponent(id)}/` : '');

function artifactSources() {
  const seen = new Set();
  const out = [];
  for (const a of allAccounts()) {
    let dir;
    try { dir = fs.realpathSync(projectsDirOf(a)); } catch { continue; }
    if (seen.has(dir)) continue; // shared history: one folder for all accounts
    seen.add(dir);
    out.push({ dir, account: cfg('shareHistory') ? '' : a.name });
  }
  return out;
}

async function openArtifact(id) {
  const uri = await vscode.env.asExternalUri(vscode.Uri.parse(previewUrl(id)));
  return vscode.env.openExternal(uri);
}

function recordArtifacts(records, notify) {
  if (!records.length) return;
  const before = new Set(readRegistry(artifactsFile()).map((i) => i.id));
  try { addToRegistry(artifactsFile(), records); } catch (e) { log.error('Artifact registry:', e); return; }
  for (const r of new Map(records.map((x) => [x.id, x])).values()) {
    if (before.has(r.id)) continue; // republishes update the preview live, no new toast
    log.info(`Artifact found: ${r.title || r.id} (${r.account || 'shared history'}) → ${previewUrl(r.id)}, folder ${r.root}`);
    // Toast only for what is published now, not for old sessions read for the first time.
    if (!notify || !(Date.parse(r.updatedAt) >= (preview?.startedAt ?? Infinity))) continue;
    if (cfg('artifactPreviewAutoOpen')) {
      openArtifact(r.id);
      continue;
    }
    const open = t('Open locally');
    vscode.window.showInformationMessage(t('Artifact published: {0}', r.title || r.id), open)
      .then((b) => b === open && openArtifact(r.id));
  }
}

// One poll at a time: the timer and a request for an unknown id would read the same lines twice.
function pollArtifacts() {
  const p = preview;
  if (!p?.ready) return Promise.resolve();
  if (!p.polling) {
    p.polling = p.scanner.poll()
      .then((found) => recordArtifacts(found, true))
      .catch((e) => log.error('Artifact preview:', e))
      .finally(() => { p.polling = null; });
  }
  return p.polling;
}

async function findArtifact(id) {
  const hit = () => readRegistry(artifactsFile()).find((i) => i.id === id);
  if (hit()) return hit();
  await preview?.initDone; // first scan still running
  if (hit()) return hit();
  await pollArtifacts(); // published a moment ago
  return hit();
}

async function startPreview() {
  if (preview || !cfg('artifactPreview')) return;
  const health = `switchboard ${ctx.extension.packageJSON.version}`;
  const srv = createPreviewServer({ port: previewPort(), health, listItems: () => readRegistry(artifactsFile()), findItem: findArtifact });
  const p = (preview = {
    srv, scanner: new ArtifactScanner(artifactSources), startedAt: Date.now(),
    owner: false, ready: false, polling: null, timer: null, portBlocked: false,
  });
  const tryOwn = async () => {
    const r = await srv.listen().catch(() => 'error');
    if (r === 'listening') {
      p.owner = true;
      // First run: look further back so links shared before the install work too.
      const days = fs.existsSync(artifactsFile()) ? 7 : 30;
      p.initDone = p.scanner.init(days);
      const found = await p.initDone;
      recordArtifacts(found, false);
      p.ready = true;
      log.info(`Artifact preview serving on ${previewUrl()} (${found.length} publishes in the last ${days} days of logs)`);
      return;
    }
    if (p.portBlocked) return;
    // Another window serving is fine; anything else holds the port. Logged here, shown when the list is opened.
    const h = await fetch(`http://127.0.0.1:${previewPort()}/health`).then((x) => x.text()).catch(() => '');
    if (!h.startsWith('switchboard')) {
      p.portBlocked = true;
      log.warn(`Artifact preview: port ${previewPort()} is held by another program (health: ${JSON.stringify(h.slice(0, 40))})`);
    }
  };
  let busy = false;
  p.timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { p.owner ? await pollArtifacts() : await tryOwn(); } catch (e) { log.error('Artifact preview:', e); } finally { busy = false; }
  }, 5000);
  busy = true;
  await tryOwn().catch((e) => log.error('Artifact preview:', e)).finally(() => { busy = false; });
}

async function stopPreview() {
  const p = preview;
  preview = null;
  if (!p) return;
  clearInterval(p.timer);
  if (p.owner) await p.srv.close();
}

async function cmdShowArtifacts() {
  if (!cfg('artifactPreview')) {
    const on = t('Turn on');
    const b = await vscode.window.showInformationMessage(t('Local artifact preview is turned off.'), on);
    if (b === on) await vscode.workspace.getConfiguration('claudeAccounts').update('artifactPreview', true, vscode.ConfigurationTarget.Global);
    return;
  }
  if (preview?.portBlocked) {
    vscode.window.showWarningMessage(t('Artifact preview: port {0} is used by another program. Change claudeAccounts.artifactPreviewPort.', previewPort()));
  }
  const items = readRegistry(artifactsFile()).map((i) => ({
    label: i.title || i.id,
    description: [i.account, i.updatedAt && new Date(i.updatedAt).toLocaleString()].filter(Boolean).join(' · '),
    detail: i.root,
    id: i.id,
  }));
  const r = await vscode.window.showQuickPick(
    [{ label: '$(globe) ' + t('All artifacts in the browser'), id: '' }, ...items],
    { placeHolder: t('Artifacts published by Claude Code, previewed locally (no claude.ai login needed)'), matchOnDetail: true });
  if (r) await openArtifact(r.id);
}

let lastLimitPrompt = 0;

let limitWatch = null;
async function startLimitWatcher(context) {
  limitWatch?.dispose();
  limitWatch = null;
  const folder = folderPath();
  if (!folder) return;
  const account = selectedAccount();
  const configDir = configDirOf(account);
  const encoded = encodeProjectDir(folder);
  const projects = path.join(configDir, 'projects');

  // The file watcher does not follow symlinks, so watch the real projects folder when it exists.
  let base;
  let pattern;
  try {
    base = fs.realpathSync(projects);
    pattern = `${encoded}/**/*.jsonl`;
  } catch {
    if (!fs.existsSync(configDir)) return;
    base = configDir;
    pattern = `projects/${encoded}/**/*.jsonl`;
  }

  const watchingSince = Date.now();
  const promptedHere = new Set(); // conversations the user sent a prompt in since this window started
  const tail = new TailReader();
  const sessionDir = path.join(base, pattern.startsWith('projects/') ? 'projects' : '', encoded);
  try {
    for (const f of fs.readdirSync(sessionDir)) if (f.endsWith('.jsonl')) await tail.prime(path.join(sessionDir, f));
  } catch { /* no sessions yet */ }

  watchingSessions = true;
  const onFile = async (uri) => {
    const entries = await tail.readNew(uri.fsPath);
    for (const o of entries) {
      const p = promptText(o);
      if (o.subtype === 'compact_boundary') onCompacted(o.sessionId);
      // A message sent while Claude works is queued first.
      if (delivery && o.sessionId && (!delivery.sessionId || o.sessionId === delivery.sessionId)
        && (p === delivery.text || o.type === 'queue-operation')) delivered();
      if (isAccountRefusal(o) && (Date.parse(o.timestamp) || Date.now()) > watchingSince) onAccountRefusal(o.sessionId);
      noteWakeArrival(o);
      if (p) {
        if (p.includes(KEEP_WARM_MARK)) { keepWarm.pendingSince = 0; continue; } // our own ping arrived: not the user's prompt
        lastSessionId = o.sessionId || lastSessionId;
        if ((Date.parse(o.timestamp) || Date.now()) > watchingSince) promptedHere.add(o.sessionId);
        keepWarm.pings = 0; // the user is back
        if (o.entrypoint !== 'sdk-cli' && !o.isMeta && !p.includes('[Switchboard]') && !p.includes('<task-notification>')) noteUserPrompt(o.sessionId);
      }
      noteCacheActivity(o, uri.fsPath);
    }
    if (entries.length) { scheduleKeepWarm(); runPlannedSwitch(); }
    // Only entries written since this window runs on this account: with shared history the session
    // files are shared, and the limit hit of the account switched away from must not count again.
    const hit = entries.find((o) => isRateLimitEntry(o) && (Date.parse(o.timestamp) || Date.now()) > watchingSince);
    if (!hit) return;
    // "continue" only makes sense when the limit cut off a prompt sent in this window since it started.
    // A hit right at startup (Claude Code reopening a conversation on a used-up account) interrupted nothing.
    const interrupted = promptedHere.has(hit.sessionId) ? hit.sessionId : '';
    if (!interrupted) log.info('Limit hit, but no prompt sent here was cut off: nothing to continue');
    if (cfg('remindOnLimitReset')) scheduleResetReminder(account, interrupted).catch(() => null);
    if (cfg('suggestSwitchOnLimit') || cfg('autoSwitchOnLimit')) onLimitReached(account, interrupted).catch(() => null);
  };
  armResetReminder();
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(base), pattern));
  const parts = [watcher, watcher.onDidChange(onFile), watcher.onDidCreate(onFile)];
  limitWatch = { dispose: () => parts.forEach((x) => x.dispose()) };
  context.subscriptions.push(limitWatch);
}

// Claude Code did not send the message: the conversation was started on another account.
const isAccountRefusal = (o) => o?.isApiErrorMessage === true && o.apiErrorParams?.refusal === 'session_owner_profile';

let lastRefusal = 0;
async function onAccountRefusal(sessionId) {
  log.warn(`Claude Code sent nothing: session ${sessionId} was started on another account (continuing across accounts: ${continuesAcrossAccounts() ? 'on' : 'off'})`);
  if (Date.now() - lastRefusal < 60e3) return; // the copies Claude Code makes repeat it
  lastRefusal = Date.now();
  if (continuesAcrossAccounts()) {
    // The variable reaches Claude Code only when it starts.
    const reload = t('Reload window');
    const pick = await vscode.window.showWarningMessage(t('Message not sent: this conversation started on another account. A reload lets Claude Code continue it here.'), reload);
    if (pick === reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
    return;
  }
  if (!cfg('shareHistory')) return;
  const allow = t('Allow and reload');
  const pick = await vscode.window.showWarningMessage(t('Message not sent: this conversation started on another account. Continue conversations on any of your accounts?'), allow);
  if (pick !== allow) return;
  await vscode.workspace.getConfiguration('claudeAccounts').update('continueAcrossAccounts', true, vscode.ConfigurationTarget.Global);
  applyEnv(selectedAccount());
  await vscode.commands.executeCommand('workbench.action.reloadWindow');
}

// Typed keys can miss Claude Code, so "continue" counts as sent only once it shows up in the conversation.
let watchingSessions = false;
let delivery = null; // { sessionId, text, timer }
function expectDelivery(sessionId, text = t('continue')) {
  if (!watchingSessions) return;
  if (delivery) clearTimeout(delivery.timer);
  delivery = {
    sessionId, text,
    timer: setTimeout(async () => {
      delivery = null;
      log.warn('The message was typed but did not show up in the conversation');
      const open = t('Open conversation');
      const pick = await vscode.window.showWarningMessage(t('The message to continue did not reach Claude Code.'), open);
      if (pick === open) await openInClaudeCode(sessionId, text);
    }, 45e3),
  };
}
function delivered() {
  clearTimeout(delivery.timer);
  delivery = null;
  log.info('The message arrived in the conversation');
}

// The conversation the user last sent a prompt in.
let lastSessionId = '';
const K_PENDING_PROMPT = 'pendingPrompt';
const K_RESET_REMINDER = 'resetReminder';
let resetTimer = null;

// Opens a Claude Code conversation with text typed into its input box (not sent). Claude Code
// skips the text when that session is already open in a tab, so it also goes to the clipboard.
async function openInClaudeCode(sessionId, text) {
  await vscode.env.clipboard.writeText(text);
  try {
    await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId || undefined, text);
    return true;
  } catch (e) {
    log.warn('Could not open Claude Code:', e?.message || e);
    return false;
  }
}

// When the limit resets, offer to continue the interrupted conversation. Stored per workspace,
// so a window reload keeps it.
// When an exhausted account is usable again: the later of its full windows' resets.
function usableAgainAt(d) {
  const ts = [];
  if (d.u5 >= 100 && d.r5) ts.push(d.r5);
  if (d.u7 >= 100 && d.r7) ts.push(d.r7);
  return ts.length ? Math.max(...ts) : null;
}

// With auto-switch on, waits for whichever account frees up first (often another one, used up
// earlier); otherwise for the current account.
async function scheduleResetReminder(account, sessionId) {
  let d = null;
  try { d = await fetchLimits(configDirOf(account)); } catch { d = limitsCache.get(account.id)?.data || null; }
  if (!d) return;
  let best = { account, at: usableAgainAt(d) || (d.u7 >= 100 && d.r7 ? d.r7 : d.r5) };
  if (cfg('autoSwitchOnLimit')) {
    for (const a of allAccounts()) {
      if (a.id === account.id || identityOf(a)?.loggedIn === false) continue;
      const e = limitsCache.get(a.id);
      if (!e?.data || e.loggedOut) continue;
      const at = usableAgainAt(e.data);
      if (at && at > Date.now() && (!best.at || at < best.at)) best = { account: a, at };
    }
  }
  if (!best.at || best.at <= Date.now()) return;
  // A note Claude left for this conversation stays with it.
  const old = ctx.workspaceState.get(K_RESET_REMINDER);
  const kept = old?.note && (!sessionId || old.sessionId === sessionId) ? { note: old.note, sessionId: old.sessionId } : {};
  await ctx.workspaceState.update(K_RESET_REMINDER, { accountId: best.account.id, sessionId, resetAt: best.at, ...kept });
  updatePlanItem();
  log.info(`Waiting for the reset of "${best.account.name}" at ${new Date(best.at).toISOString()}`);
  armResetReminder();
}

// The current account is still used up (by the last limits read).
function currentExhausted() {
  const d = limitsCache.get(selectedAccount().id)?.data;
  if (!d) return true;
  const u = project(d);
  return u.u5 >= 100 || u.u7 >= 100;
}

function armResetReminder() {
  if (resetTimer) clearTimeout(resetTimer);
  const r = ctx.workspaceState.get(K_RESET_REMINDER);
  if (!r) return;
  dropClosedReminder().catch(showError); // notes that the conversation is open now
  const delay = Math.max(0, r.resetAt + 60e3 - Date.now()); // a minute of slack after the reset
  resetTimer = setTimeout(() => fireResetReminder().catch(() => null), Math.min(delay, 2 ** 31 - 1));
}

// Experimental (Windows): Claude Code has no command that sends a message, so this types
// "continue" + Enter as keystrokes into its focused input. Keystrokes go to whatever window is in
// front, so it waits until keyboard and mouse have been idle for a few minutes (anywhere on the
// screen), brings this VS Code window to the front if another window is there, and checks both
// again right before typing.
// Idle times are set in seconds; the older ...Minutes settings (2.5.8) still count when the new one is unset.
function idleSetting(name, defSec) {
  const c = vscode.workspace.getConfiguration('claudeAccounts.experimental');
  const sec = c.inspect(`${name}Seconds`);
  const userSec = sec?.globalValue ?? sec?.workspaceValue;
  const oldMin = c.get(`${name}Minutes`);
  const s = Number(userSec ?? (oldMin != null ? oldMin * 60 : undefined) ?? defSec);
  return Math.max(10, Number.isFinite(s) ? s : defSec) * 1e3;
}
const autoContinueIdleMs = () => idleSetting('autoContinueIdle', 60);
const idleText = (ms) => (ms % 60e3 ? t('{0} s', Math.round(ms / 1e3)) : t('{0} min', ms / 60e3));
const RETRY_MS = 60e3;
const RETRY_FOR_MS = 6 * 3600e3; // after a reset: the user may be away for hours
const SWITCH_CONTINUE_FOR_MS = 15 * 60e3; // after a switch: the user was just working
let autoContinueTimer = null;
let autoContinueRun = null; // { cancelled, sent, pending }: the current wait, also while a check runs

function keys(action, arg = '') {
  return new Promise((resolve, reject) => {
    require('child_process').execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'lib', 'keys.ps1'), action, arg],
      { windowsHide: true, timeout: 15000 }, (err, out) => (err ? reject(err) : resolve(String(out).trim())));
  });
}
const userIdleMs = async () => Number(await keys('idle')) || 0;
const sendKeysEscape = (s) => s.replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Puts this window in front. The title part is the folder name VS Code shows in the title bar.
// Raising presses Alt, which Windows counts as input: raisedAt lets the last check ignore it.
let raisedAt = 0;
async function raiseThisWindow() {
  raisedAt = 0;
  if (vscode.window.state.focused) return true;
  const part = vscode.workspace.name || '';
  if (!part) { log.info('Auto-continue: no folder open, so this window cannot be found by its title'); return false; }
  const res = await keys('raise', part).catch((e) => `error ${e?.message || e}`);
  raisedAt = Date.now();
  await sleep(800);
  if (!vscode.window.state.focused) log.info(`Auto-continue: bringing "${part}" to the front: ${res}`);
  return vscode.window.state.focused;
}

// Several windows waiting for the same reset take turns: one at a time holds this lock (shared by
// all windows), and since the typed keys count as input, the next one waits for a new idle stretch.
function takeTypingLock() {
  const file = path.join(ctx.globalStorageUri.fsPath, 'auto-continue.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > 60e3) fs.rmSync(file, { force: true }); // left by a crashed window
  } catch { /* no lock */ }
  try { fs.closeSync(fs.openSync(file, 'wx')); } catch { return null; }
  return () => fs.rmSync(file, { force: true });
}

// Returns 'sent', or 'busy' when the user is active or another window is typing (try again later).
// Hands a message to an idle conversation through its waiting hook (lib/wake.js): no keyboard, no idle time, no
// window in front, and it works behind a screen saver or lock screen. False = not possible, or it did not
// show up in the conversation: then the old way, typing, is left.
const waiters = new wake.Waiters();
let wakeArrival = null; // { sessionId, done }
let lastWake = ''; // the conversation the last message went to this way; '' after typing
async function wakeSession(sessionId, text, { waitMs = 0 } = {}) {
  if (!sessionId || !watchingSessions || !text || text.startsWith('/')) return false;
  for (const until = Date.now() + waitMs; !waiters.has(sessionId) && Date.now() < until;) await sleep(500);
  const message = text === t('continue') ? '[Switchboard] The usage limit is no longer in the way. Go on with the work the user asked for, from where it stopped.'
    : text.startsWith('[Switchboard]') ? text : `[Switchboard] ${text}`;
  const arrived = new Promise((resolve) => { wakeArrival = { sessionId, done: resolve }; });
  if (!waiters.send(sessionId, message)) { wakeArrival = null; return false; }
  const ok = await Promise.race([arrived, sleep(20e3).then(() => false)]);
  wakeArrival = null;
  if (ok) lastWake = sessionId;
  log.info(ok ? `Sent to session ${sessionId} without typing` : `Session ${sessionId} was waiting, but the message did not show up in it`);
  return ok;
}
function noteWakeArrival(o) {
  if (!wakeArrival || (o.sessionId && o.sessionId !== wakeArrival.sessionId)) return;
  const c = o.message?.content ?? o.content;
  if ((o.type === 'user' || o.type === 'queue-operation') && c && JSON.stringify(c).includes('[Switchboard]')) wakeArrival.done(true);
}

async function autoContinue(sessionId, opts = {}) {
  if (await wakeSession(sessionId, opts.text ?? t('continue'), { waitMs: opts.waitMs })) return 'sent';
  if (opts.cancelled?.()) return 'busy';
  lastWake = '';
  if ((await userIdleMs()) < (opts.idleMs ?? autoContinueIdleMs())) return 'busy';
  const release = takeTypingLock();
  if (!release) { log.info('Auto-continue: another window is typing, waiting'); return 'busy'; }
  // Keys don't reach windows behind a screen saver: end it (without input, so the idle time
  // stays), type, then start it again, so the screen is lit only for a few seconds.
  let woke = false;
  try {
    const screen = await keys('screen').catch(() => 'ok');
    if (screen === 'locked') { log.info('Auto-continue: the screen is locked, keys cannot be typed'); return 'busy'; }
    if (screen === 'saver') {
      const w = await keys('wake').catch((e) => `error ${e?.message || e}`);
      if (w !== 'ok') { log.info(`Auto-continue: a screen saver is running and could not be ended (${w})`); return 'busy'; }
      woke = true;
      log.info('Auto-continue: ended the screen saver for a moment');
      await sleep(1500);
    }
    return await typeContinue(sessionId, opts);
  } finally {
    if (woke) { await sleep(1000); await keys(cfg('experimental.afterTyping') === 'screenOff' ? 'monitoroff' : 'saver').catch(() => null); }
    release();
  }
}

// Experimental option: while a keep-alive ping or auto-continue is waiting, a small PowerShell
// process holds off sleep (the screen and screen saver still turn off as usual).
let awakeProc = null;
function updateAwake() {
  const need = process.platform === 'win32' && cfg('experimental.preventSleep')
    && !!(autoContinueRun || keepWarm.timer || (cfg('experimental.autoContinue') && ctx.workspaceState.get(K_RESET_REMINDER)));
  if (need && !awakeProc) {
    awakeProc = require('child_process').spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'lib', 'keys.ps1'), 'awake', String(process.pid)],
      { windowsHide: true, stdio: 'ignore' });
    awakeProc.on('exit', () => { awakeProc = null; });
    log.info('Prevent sleep: on while a ping or auto-continue is waiting');
  } else if (!need && awakeProc) {
    awakeProc.kill();
    awakeProc = null;
    log.info('Prevent sleep: off');
  }
}

// Test of the screen saver path: starts the screen saver, then types like auto-continue does.
async function cmdTestScreenSaver() {
  if (process.platform !== 'win32') return vscode.window.showWarningMessage(t('Windows only.'));
  const ok = await vscode.window.showWarningMessage(
    t('Test: the screen saver starts in 5 seconds; 5 seconds later it is ended, "continue" + Enter is typed into the Claude Code panel of this window, and the screen saver (or screen off) comes back. Do not touch keyboard or mouse; move the mouse afterwards to end it.'),
    { modal: true }, t('Start'));
  if (!ok) return;
  await sleep(5000);
  const s = await keys('saver').catch(() => 'error');
  if (s !== 'ok') return vscode.window.showWarningMessage(t('No screen saver is set in Windows (Personalization → Lock screen → Screen saver).'));
  await sleep(5000);
  const res = await autoContinue(undefined, { idleMs: 5000, open: false }).catch((e) => { log.warn('Screen saver test:', e?.message || e); return 'busy'; });
  if (res !== 'sent') withLogs(vscode.window.showWarningMessage, t('Not sent: keyboard or mouse was used, or this window could not come to the front.'));
}

// Types text + Enter without losing what the user has typed in Claude Code's input: the draft is
// cut first (Ctrl+A, Ctrl+X), the text is sent, then the draft is pasted back. The clipboard is
// put back as it was. If pasting back can't be confirmed, the draft stays in the clipboard and a
// notification says so. Attached images are not text and can't be moved aside: they go with it.
async function typeKeepingDraft(text) {
  const saved = await vscode.env.clipboard.readText().catch(() => '');
  const marker = `switchboard-empty-check-${Date.now()}`;
  let draft = '';
  try {
    await vscode.env.clipboard.writeText(marker);
    await keys('type', '^a^x');
    await sleep(300);
    const got = await vscode.env.clipboard.readText();
    if (got !== marker) draft = got;
    if (/^[a-z]+$/i.test(text) || text.startsWith(KEEP_WARM_MARK)) await keys('type', sendKeysEscape(text) + '{ENTER}');
    else {
      // Longer texts are pasted: typed one by one, an @ or / would open a suggestion list that takes the Enter.
      await vscode.env.clipboard.writeText(text + ' ');
      await keys('type', '^v');
      await sleep(500);
      await keys('type', '{ENTER}');
    }
    if (!draft) return;
    await sleep(800);
    await vscode.env.clipboard.writeText(draft);
    await keys('type', '^v');
    await sleep(300);
    // Check: the input now holds the draft again.
    await vscode.env.clipboard.writeText(marker);
    await keys('type', '^a^c{END}');
    await sleep(300);
    if ((await vscode.env.clipboard.readText()) === draft) { log.info('Auto-continue: your draft was moved aside and put back'); return; }
    await vscode.env.clipboard.writeText(draft);
    draft = null; // keep it in the clipboard
    vscode.window.showWarningMessage(t('Switchboard sent a message to Claude Code while you had text typed. It could not be put back into the input box; it is in the clipboard.'));
  } finally {
    if (draft !== null) await vscode.env.clipboard.writeText(saved).catch(() => null);
  }
}

// What is typed (not sent) in Claude Code's input box of this window: focus it, Ctrl+A, Ctrl+C.
// Nothing is changed in the input; the clipboard is put back. Windows only, and only when this
// window is in front (keys go to the foreground window).
async function readDraft() {
  if (process.platform !== 'win32' || !vscode.window.state.focused) return '';
  const saved = await vscode.env.clipboard.readText().catch(() => '');
  const marker = `switchboard-draft-check-${Date.now()}`;
  try {
    await vscode.env.clipboard.writeText(marker);
    await vscode.commands.executeCommand('claude-vscode.focus');
    await sleep(500);
    if (!vscode.window.state.focused) return '';
    await keys('type', '^a^c{END}');
    await sleep(300);
    const got = await vscode.env.clipboard.readText();
    return got === marker ? '' : got;
  } finally {
    await vscode.env.clipboard.writeText(saved).catch(() => null);
  }
}

// `then`: a second message for right after the first; Claude Code queues it.
async function typeContinue(sessionId, { idleMs = autoContinueIdleMs(), open = true, text = t('continue'), then = '' } = {}) {
  if (!(await raiseThisWindow())) { log.info('Auto-continue: could not bring this VS Code window to the front'); return 'busy'; }
  if (open) {
    await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId || undefined);
    await sleep(2000);
  }
  await vscode.commands.executeCommand('claude-vscode.focus');
  await sleep(700);
  // Only input after the raise counts (its own Alt press is not the user).
  const needIdle = raisedAt ? Math.min(idleMs, Date.now() - raisedAt - 500) : idleMs;
  if (!vscode.window.state.focused) { log.info('Auto-continue: this window lost focus at the last check'); return 'busy'; }
  if ((await userIdleMs()) < needIdle) { log.info('Auto-continue: keyboard or mouse input at the last check'); return 'busy'; }
  // Pings have a check of their own; a /command is not logged as a prompt.
  if (!text.startsWith(KEEP_WARM_MARK) && !text.startsWith('/')) expectDelivery(sessionId, text);
  await typeKeepingDraft(text);
  if (then) {
    await sleep(1500);
    if (vscode.window.state.focused) {
      expectDelivery(sessionId, then);
      await typeKeepingDraft(then);
    } else {
      log.info('Auto-continue: this window lost focus before the second message');
      openInClaudeCode(sessionId, then);
    }
  }
  log.info(`Auto-continue: typed "${text}" into session ${sessionId || '(open panel)'}`);
  return 'sent';
}

// Experimental: keeps the prompt cache of a large conversation warm while the user is away, by
// sending a short ping shortly before the cache expires. At most a few pings after the user's
// last prompt, since each one reads the whole context (it counts toward the plan limits).
const KEEP_WARM_MARK = '[keep-alive]';
const keepWarmMinContext = () => Math.max(0, Number(cfg('experimental.keepCacheWarmMinContext') ?? 100000) || 0);
const keepWarm = { pings: 0, sessionId: '', lastAt: 0, ttlMs: 60 * 60e3, context: 0, endTurn: false, timer: null, pendingSince: 0 };

const agents = new AgentTracker(); // subagents of this folder's conversations

function noteCacheActivity(o, file) {
  agents.note(o, file);
  // An error, such as a used-up limit, ends the turn.
  if (o?.isApiErrorMessage && !o.isSidechain && o.sessionId) sessions.set(o.sessionId, { at: Date.now(), done: true });
  // Subagents have contexts and turns of their own; error entries carry zeros.
  if (o?.isSidechain || o?.isApiErrorMessage) return;
  if (o?.subtype === 'compact_boundary') {
    keepWarm.context = o.compactMetadata?.postTokens ?? keepWarm.context;
    return;
  }
  // Lines of the CLI, such as our own compact, are no turn of the conversation open here.
  if (o?.entrypoint === 'sdk-cli') return;
  if (o?.type === 'user' && !o.isMeta) keepWarm.endTurn = false;
  if (o?.sessionId && (o.type === 'user' || o.type === 'assistant')) {
    sessions.set(o.sessionId, { at: Date.now(), done: o.type === 'assistant' && o.message?.stop_reason === 'end_turn' });
    // The tool call in the log tells which conversation asked for the switch.
    if (o.type === 'assistant' && (o.message?.content || []).some?.((c) => c?.type === 'tool_use' && ['switch_account', 'continue_after_reset', 'compact_conversation'].some((n) => c.name === `mcp__${mcp.NAME}__${n}`))) toolCaller = o.sessionId;
  }
  const u = o?.type === 'assistant' && o.message?.usage;
  if (!u) return;
  keepWarm.lastAt = Date.parse(o.timestamp) || Date.now();
  keepWarm.sessionId = o.sessionId || keepWarm.sessionId;
  keepWarm.context = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  if (u.cache_creation?.ephemeral_1h_input_tokens > 0) keepWarm.ttlMs = 60 * 60e3;
  else if (u.cache_creation?.ephemeral_5m_input_tokens > 0) keepWarm.ttlMs = 5 * 60e3;
  keepWarm.endTurn = o.message?.stop_reason === 'end_turn';
}

function scheduleKeepWarm() {
  if (keepWarm.timer) clearTimeout(keepWarm.timer);
  keepWarm.timer = null;
  if (!cfg('experimental.keepCacheWarm') || process.platform !== 'win32' || !keepWarm.lastAt) return;
  // 5 min before a 1 h cache expires (room for retries), 90 s before a 5 min one.
  const due = keepWarm.lastAt + keepWarm.ttlMs - (keepWarm.ttlMs > 10 * 60e3 ? 5 * 60e3 : 90e3);
  if (due <= Date.now()) return; // already expired, e.g. old entries read at startup
  keepWarm.timer = setTimeout(() => keepWarmTick().catch((e) => log.warn('Keep cache warm:', e?.message || e)), Math.max(0, due - Date.now()));
}

async function keepWarmTick() {
  const max = cfg('experimental.keepCacheWarmPings') ?? 2;
  const why =
    switching ? 'switching accounts'
    : keepWarm.pings >= max ? `already ${keepWarm.pings} ping(s) since your last prompt`
    : keepWarm.context < keepWarmMinContext() ? `context is small (${keepWarm.context} tokens)`
    : !keepWarm.endTurn ? 'Claude is not done with its turn'
    : Date.now() > keepWarm.lastAt + keepWarm.ttlMs ? 'cache already expired'
    : ctx.workspaceState.get(K_RESET_REMINDER) || currentExhausted() ? 'waiting for a usage limit'
    : '';
  if (why) { log.info(`Keep cache warm: skipped, ${why}`); return; }
  if (!conversationOpen(keepWarm.sessionId)) { log.info('Keep cache warm: skipped, the conversation is closed'); return; }
  // The user must be away: no input for the set idle time. Then the same typing path as auto-continue.
  // Armed before sending: the ping often lands in the conversation before autoContinue returns.
  keepWarm.pendingSince = Date.now();
  const res = await autoContinue(keepWarm.sessionId, { idleMs: idleSetting('keepCacheWarmIdle', 60), text: `${KEEP_WARM_MARK} ${t('Reply only with OK and do nothing else.')}` });
  if (res === 'sent') {
    keepWarm.pings++;
    if (lastWake === keepWarm.sessionId) keepWarm.pendingSince = 0; // already seen in the conversation
    log.info(`Keep cache warm: ping ${keepWarm.pings}/${max}, context ${keepWarm.context} tokens`);
    // "sent" only means the keys went out: check that the ping shows up in the conversation.
    setTimeout(() => {
      if (!keepWarm.pendingSince) return;
      keepWarm.pendingSince = 0;
      keepWarm.pings--;
      log.info('Keep cache warm: the ping did not arrive in the conversation, trying again');
      retryKeepWarm();
    }, 45e3);
  } else {
    keepWarm.pendingSince = 0;
    log.info('Keep cache warm: skipped, you are active or the window could not be brought forward');
    retryKeepWarm();
  }
}

// Another try a minute later while the cache is still warm (pings start 5 min before expiry).
function retryKeepWarm() {
  if (keepWarm.timer) clearTimeout(keepWarm.timer);
  keepWarm.timer = null;
  if (Date.now() + 60e3 > keepWarm.lastAt + keepWarm.ttlMs - 15e3) return;
  keepWarm.timer = setTimeout(() => keepWarmTick().catch((e) => log.warn('Keep cache warm:', e?.message || e)), 60e3);
}

// Tries now and then every minute until the user is idle, for up to a few hours.
function startAutoContinue(sessionId, { forMs = RETRY_FOR_MS, text = t('continue'), then = '', waitMs = 0 } = {}, onSent) {
  stopAutoContinue();
  const run = { cancelled: false, sent: false, pending: null };
  autoContinueRun = run;
  const until = Date.now() + forMs;
  let logged = false, seen = false;
  const tick = async () => {
    autoContinueTimer = null;
    if (run.cancelled) return;
    // Typing would open it again. Not open yet is fine: a switch or a reset may come before it is.
    if (sessionId && !switching) {
      const open = conversationOpen(sessionId);
      if (seen && !open) { log.info('Auto-continue: stopped, the conversation was closed'); if (autoContinueRun === run) autoContinueRun = null; return; }
      seen ||= open;
    }
    if (!logged) { logged = true; log.info(`Auto-continue: sending as soon as the conversation takes it, else typing once keyboard and mouse are idle for ${Math.round(autoContinueIdleMs() / 1e3)} s, checking every minute`); }
    run.pending = autoContinue(sessionId, { text, then, waitMs, cancelled: () => run.cancelled }).catch((e) => { log.warn('Auto-continue:', e?.message || e); return 'busy'; });
    const res = await run.pending;
    run.pending = null;
    if (res === 'sent') { run.sent = true; if (autoContinueRun === run) autoContinueRun = null; return onSent(); }
    if (run.cancelled) return;
    if (Date.now() < until) autoContinueTimer = setTimeout(tick, RETRY_MS);
    else { log.info('Auto-continue: gave up, the user was never idle long enough'); if (autoContinueRun === run) autoContinueRun = null; }
  };
  tick();
  return run;
}
function stopAutoContinue() {
  if (autoContinueTimer) clearTimeout(autoContinueTimer);
  autoContinueTimer = null;
  if (autoContinueRun) autoContinueRun.cancelled = true;
  autoContinueRun = null;
}

// The notification's Continue button: the user is at the keyboard, so "continue" is sent now
// (no idle wait). Waits for a check that may be typing already, so it is never sent twice.
async function continueClicked(run, sessionId, text = t('continue')) {
  stopAutoContinue();
  if (run.pending) await run.pending;
  if (run.sent) return;
  if (process.platform === 'win32') {
    const release = takeTypingLock();
    if (release) {
      try {
        await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId || undefined);
        await sleep(2000);
        await vscode.commands.executeCommand('claude-vscode.focus');
        await sleep(700);
        if (vscode.window.state.focused) {
          expectDelivery(sessionId, text);
          await typeKeepingDraft(text);
          log.info(`Continue clicked: typed the message into session ${sessionId || '(open panel)'}`);
          return;
        }
        log.info('Continue clicked: this window is not in front, putting "continue" in the input box instead');
      } catch (e) {
        log.warn('Continue clicked:', e?.message || e);
      } finally { release(); }
    }
  }
  await openInClaudeCode(sessionId, text);
}

// Test of the keystroke path: after a countdown, types "continue" + Enter into the Claude Code
// panel open in this window (needs 5 s without keyboard or mouse; other windows may be in front).
async function cmdTestAutoContinue() {
  if (process.platform !== 'win32') return vscode.window.showWarningMessage(t('Windows only.'));
  const ok = await vscode.window.showWarningMessage(
    t('Test: in 10 seconds "continue" + Enter is typed into the Claude Code panel of this window, which is brought to the front if needed. Do not touch keyboard or mouse.'),
    { modal: true }, t('Start'));
  if (!ok) return;
  await sleep(10000);
  const res = await autoContinue(undefined, { idleMs: 5000, open: false }).catch((e) => { log.warn('Auto-continue test:', e?.message || e); return 'busy'; });
  if (res !== 'sent') withLogs(vscode.window.showWarningMessage, t('Not sent: keyboard or mouse was used, or this window could not come to the front.'));
}

// Long waits (a weekly reset is days away) can drift across sleep, so the minute timer checks too.
function checkResetReminderDue() {
  const r = ctx.workspaceState.get(K_RESET_REMINDER);
  if (r && Date.now() >= r.resetAt + 60e3) fireResetReminder().catch(() => null);
}

// Closing the tab of the conversation that waits for a reset means it should not go on. Only one seen open here
// counts, and only after a tab was closed: after a restart of VS Code its process may just not run yet.
let reminderSeen = ''; // the waiting conversation, once it was seen open
let claudeTabClosedAt = 0;
async function dropClosedReminder() {
  const r = ctx.workspaceState.get(K_RESET_REMINDER);
  if (!r?.sessionId || switching || compacting) return;
  if (conversationOpen(r.sessionId)) { reminderSeen = r.sessionId; return; }
  if (reminderSeen !== r.sessionId || Date.now() - claudeTabClosedAt > 5 * 60e3) return;
  log.info('Limit reset: the waiting conversation was closed, it will not be continued');
  // The rest stays: with autoSwitchOnLimit the window still moves to the account that is free first.
  await ctx.workspaceState.update(K_RESET_REMINDER, { ...r, sessionId: '', note: '' });
  updatePlanItem();
}
function onTabsChanged(e) {
  if (switching || compacting || !e.closed.some(isClaudeTab)) return; // our own closing and reopening
  claudeTabClosedAt = Date.now();
  setTimeout(() => dropClosedReminder().catch(showError), 5e3); // its process needs a moment to end
}

let reminderFiring = false;
async function fireResetReminder() {
  if (reminderFiring) return;
  reminderFiring = true;
  await dropClosedReminder().catch((e) => log.warn('Limit reset:', e?.message || e));
  if (resetTimer) clearTimeout(resetTimer);
  const r = ctx.workspaceState.get(K_RESET_REMINDER);
  await ctx.workspaceState.update(K_RESET_REMINDER, undefined);
  reminderFiring = false;
  updatePlanItem();
  if (!r) return;
  if (Date.now() - r.resetAt > 6 * 3600e3) return; // stale after a long time closed
  const text = r.note || t('continue');
  if (r.note && r.accountId !== selectedAccount().id) {
    // Agreed when Claude planned it. With room on the current account there is no need to move.
    const target = allAccounts().find((a) => a.id === r.accountId);
    const u = usedBy(selectedAccount());
    if (target && (!u || Math.max(u.u5, u.u7) >= 85)) {
      return selectAccount(target, t('its usage limit reset first'), { note: r.note, noteSession: r.sessionId });
    }
  } else if (r.accountId !== selectedAccount().id) {
    // Another account freed up first: switch to it if the current one is still used up; the new
    // window then continues the conversation (see restorePendingPrompt).
    const target = allAccounts().find((a) => a.id === r.accountId);
    if (!target || !cfg('autoSwitchOnLimit') || !currentExhausted()) return;
    return selectAccount(target, t('its usage limit reset first, switched automatically'), { resume: r.sessionId });
  }
  if (!r.sessionId) return; // the limit cut off no prompt: nothing to continue
  if (!r.note && keepWarm.sessionId === r.sessionId && keepWarm.lastAt > r.resetAt) {
    log.info('Limit reset: the conversation already goes on (Claude Code continues by itself), nothing to send');
    return;
  }
  const name = selectedAccount().name;
  const go = t('Continue now');
  if (cfg('experimental.autoContinue') && process.platform === 'win32') {
    const run = startAutoContinue(r.sessionId, { text }, () =>
      vscode.window.setStatusBarMessage(t('$(play) {0}: limit reset, conversation continued', name), 15e3));
    if (run.pending) await Promise.race([run.pending, sleep(25e3)]);
    if (run.sent) return;
    const pick = await vscode.window.showInformationMessage(
      t('{0}: limit reset. The conversation continues once you are idle for {1}.', name, idleText(autoContinueIdleMs())), go, t('Don\'t continue'));
    if (run.sent || (!run.pending && autoContinueRun !== run)) return; // already sent, given up or replaced
    if (pick === go) return continueClicked(run, r.sessionId, text);
    stopAutoContinue();
    return;
  }
  const pick = await vscode.window.showInformationMessage(
    t('{0}: limit reset. Your interrupted conversation can go on.', name), go);
  if (pick === go) await openInClaudeCode(r.sessionId, text);
}
function promptText(o) {
  if (o?.type !== 'user' || o.isMeta || o.isCompactSummary || o.isSidechain || o.message?.role !== 'user') return '';
  const c = o.message.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p.type === 'text').map((p) => p.text).join('\n') : '';
  return text.trim().startsWith('<') ? '' : text.trim(); // skips command and system wrappers
}

// Account with the most headroom whose limits are not used up; accounts without numbers come last.
function autoSwitchTarget(others) {
  const worst = (a) => {
    const e = limitsCache.get(a.id);
    if (!e?.data || e.loggedOut) return 99.5;
    const u = project(e.data);
    return Math.max(u.u5, u.u7);
  };
  return others.map((a) => ({ a, w: worst(a) })).filter((x) => x.w < 100).sort((x, y) => x.w - y.w)[0]?.a;
}

// Once per limit window: while there is still limit left to compact with, offer the switch.
const K_NEAR_LIMIT = 'nearLimitShown';
async function checkNearLimit() {
  const from = Number(cfg('warnAtPercent') ?? 90);
  if (!cfg('suggestSwitchOnLimit') || !from || switching) return;
  if (toolsMode() === 'auto') return; // Claude is told about the limit and switches by itself
  // Only in a window where Claude Code was used in the last half hour and is not in the middle of a turn.
  if (Date.now() - keepWarm.lastAt > 30 * 60e3 || !keepWarm.endTurn) return;
  const cur = selectedAccount();
  const e = limitsCache.get(cur.id);
  if (!e?.data || e.stale || e.error) return;
  const u = project(e.data);
  const w = notices.tightest(u);
  if (w.pct < from || w.pct >= 100 || (w.reset && w.reset - Date.now() < 10 * 60e3)) return;
  const key = `${cur.id} ${w.label} ${Math.round((w.reset || 0) / 600e3)}`; // the reset time jitters a little
  if (ctx.workspaceState.get(K_NEAR_LIMIT) === key) return;
  const known = allAccounts().filter((a) => a.id !== cur.id && identityOf(a)?.loggedIn !== false && limitsCache.get(a.id)?.data);
  const target = autoSwitchTarget(known);
  const tu = target && project(limitsCache.get(target.id).data);
  if (!target || Math.max(tu.u5, tu.u7) > w.pct - 20) return; // no better account
  await ctx.workspaceState.update(K_NEAR_LIMIT, key);
  log.info(`Near the limit: ${cur.name} at ${w.pct}% (${w.label}), offering ${target.name}`);
  const go = notices.switchButton(target.name, tu);
  const compacts = !noCompactReason() && w.pct < NEARLY_FULL && conversationOpen(keepWarm.sessionId);
  const pick = await vscode.window.showInformationMessage(notices.nearLimit(cur.name, u, { compacts }), go);
  if (pick === go) await selectAccount(target, t('close to the usage limit'));
}

// Known numbers only (cached from any window): an account without them is not called drained.
function isDrained(a) {
  const e = limitsCache.get(a.id);
  if (!e?.data || e.loggedOut) return false;
  const u = project(e.data);
  return Math.max(u.u5, u.u7) >= 100;
}

// Before Claude Code starts: a window must not open on an account whose limit is used up.
// Uses the limits other windows saved; moves to the account with the most known headroom.
function avoidDrainedAtStartup() {
  if (!cfg('planLimits')) return null;
  const shared = readSharedLimits();
  for (const a of allAccounts()) {
    const s = shared[configDirOf(a)];
    if (s?.entry && !limitsCache.has(a.id)) limitsCache.set(a.id, s.entry);
  }
  const cur = selectedAccount();
  if (!isDrained(cur)) return null;
  const known = allAccounts().filter((a) => a.id !== cur.id && limitsCache.get(a.id)?.data && !limitsCache.get(a.id).loggedOut);
  const target = autoSwitchTarget(known);
  if (!target) return null;
  // Synchronous on purpose (the CLI may start any moment); the store write finishes on its own.
  store().update(K_PREVIOUS, cur.id);
  store().update(K_SELECTED, target.id);
  return { from: cur, to: target };
}

async function onLimitReached(account, interrupted) {
  if (Date.now() - lastLimitPrompt < 20 * 60e3) return; // at most once every 20 minutes
  lastLimitPrompt = Date.now();
  const others = allAccounts().filter((a) => a.id !== account.id && identityOf(a)?.loggedIn !== false);
  if (!others.length) return;
  await refreshLimits({ force: true }); // the numbers can be a minute old, from before the hit
  const usage = (a) => { const d = limitsCache.get(a.id)?.data; return d ? project(d) : null; };
  // Asked when the switch happens: a notification can be answered long after the tab was closed.
  const resume = () => (interrupted && conversationOpen(interrupted) ? interrupted : '');
  const target = cfg('autoSwitchOnLimit') && autoSwitchTarget(others);
  if (target) {
    // Back in a few minutes: the reset reminder continues the conversation here, cheaper than a switch.
    const back = usableAgainAt(usage(account) || {});
    if (interrupted && notices.resetSoon(back) && cfg('remindOnLimitReset') && cfg('experimental.autoContinue') && process.platform === 'win32') {
      log.info(`Limit of ${account.name} used up, but it resets in ${notices.fmtLeft(back)}: waiting instead of switching to ${target.name}`);
      vscode.window.showInformationMessage(t('{0} is used up until {1}. The conversation continues then.', account.name, notices.fmtWhen(back)), notices.switchButton(target.name, usage(target)))
        .then((b) => b && selectAccount(target, t('usage limit reached'), { resume: resume() }));
      return;
    }
    return selectAccount(target, t('usage limit reached, switched automatically'), { resume: resume() });
  }
  // Every other account is used up too (an account without numbers would have been a target):
  // offering a switch would only move to another used-up account. Say when the first one frees up;
  // the reset reminder then switches to it or continues here.
  if (others.every(isDrained)) {
    const free = [account, ...others]
      .map((a) => ({ a, at: usableAgainAt(limitsCache.get(a.id)?.data || {}) }))
      .filter((x) => x.at > Date.now()).sort((x, y) => x.at - y.at)[0];
    log.info(`All accounts have their usage limit used up${free ? `; first free: ${free.a.name} at ${new Date(free.at).toISOString()}` : ''}`);
    vscode.window.showWarningMessage(notices.allUsedUp(free && { name: free.a.name, at: free.at },
      !!(interrupted && cfg('remindOnLimitReset') && cfg('experimental.autoContinue') && process.platform === 'win32')));
    return;
  }
  if (!cfg('suggestSwitchOnLimit')) return;
  // The account with the most headroom first; used-up ones are not offered.
  const best = autoSwitchTarget(others);
  const usable = others.filter((a) => !isDrained(a)).sort((a, b) => (b === best) - (a === best));
  const buttons = usable.slice(0, 2).map((a) => ({ title: notices.switchButton(a.name, usage(a)), account: a }));
  if (usable.length > 2) buttons.push({ title: t('Other account...') });
  const tip = cfg('shareHistory') ? '' : ' ' + t('Shared history would let the other account continue this conversation.');
  const pick = await vscode.window.showWarningMessage(notices.limitHit(account.name, usage(account)) + tip, ...buttons);
  if (!pick) return;
  if (pick.account) return selectAccount(pick.account, t('usage limit reached'), { resume: resume() });
  return cmdSwitch();
}

// ───────────────────────── tools for Claude ─────────────────────────

let toolsUrl = '';
let toolsServer = null;
const sessions = new Map(); // conversations of this window: id -> { at, done }
let toolCaller = ''; // the conversation that last called switch_account
let plannedSwitch = null; // { account, reason, note, at }: runs when Claude ends its turn
let lastToolSwitch = 0;
const K_TOOL_SWITCH = 'lastToolSwitch';
const TOOL_SWITCH_PAUSE = 10 * 60e3; // no going back and forth
const toolsMode = () => cfg('claudeTools') || 'off';
const toolAccounts = () => {
  const only = (cfg('claudeToolsAccounts') || []).map((s) => String(s).toLowerCase());
  return allAccounts().filter((a) => !only.length || only.includes(a.name.toLowerCase()) || only.includes(a.id.toLowerCase()));
};

// The conversations' waiting line also serves continuing and keep-alive without the tools.
const wakeOn = () => !!(cfg('experimental.autoContinue') || cfg('experimental.keepCacheWarm')) && wake.canWait(onPath);

function startTools() {
  if (toolsServer || (toolsMode() === 'off' && !wakeOn())) return;
  toolsServer = mcp.startMcpServer({
    version: ctx.extension.packageJSON.version,
    handlers: { accounts_status: toolStatus, switch_account: toolSwitch, continue_after_reset: toolContinueLater, compact_conversation: toolCompact, limit_notice: toolNotice },
    onAddress: (url) => { const again = !!toolsUrl; toolsUrl = url; if (again) applyEnv(selectedAccount()); },
    onWait: async (session, res, pid) => {
      if (wakeOn() && await wake.startedHere(pid) && !res.destroyed) { waiters.add(session, res, pid); waiterPids.set(session, pid); log.debug(`Session ${session} takes messages without typing`); } else res.end();
    },
    log: (m) => log.warn(m),
  });
}
function stopTools() {
  waiters.releaseAll();
  if (toolsServer) toolsServer.stop();
  toolsServer = null;
  toolsUrl = '';
  plannedSwitch = null;
  plannedCompact = null;
  pendingAsk = null;
  updatePlanItem();
}
// Claude Code reads its MCP servers from each account's .claude.json.
function registerTools() {
  const on = toolsMode() !== 'off';
  const proxy = storageDir('mcp-proxy.js');
  if (on) {
    fs.mkdirSync(path.dirname(proxy), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'lib', 'mcp-proxy.js'), proxy);
  }
  const entry = on ? mcp.serverEntry(process.execPath, proxy) : null;
  for (const a of allAccounts()) {
    const settings = path.join(configDirOf(a), 'settings.json');
    try {
      if (mcp.registerHook(settings, on)) log.info(`Limit notices for Claude ${on ? 'added to' : 'removed from'} ${settings}`);
      if (mcp.registerWake(settings, wakeOn())) log.info(`Sending without typing ${wakeOn() ? 'set up in' : 'removed from'} ${settings}`);
    } catch (e) { log.warn(`Hooks for Claude: ${settings} not changed: ${e.message}`); }
    const { dir, legacy } = identityArgs(a);
    const file = legacy || path.join(dir, '.claude.json');
    try {
      if (mcp.registerIn(file, entry)) log.info(`Tools for Claude ${on ? 'added to' : 'removed from'} ${file}`);
    } catch (e) { log.warn(`Tools for Claude: ${file} not changed: ${e.message}`); }
  }
}
async function onToolsSetting() {
  if (toolsMode() === 'off' && !wakeOn()) stopTools(); else startTools();
  registerTools();
  applyEnv(selectedAccount());
  if (toolsMode() === 'off' || settingFullAuto) return;
  const reload = t('Reload window');
  if (await vscode.window.showInformationMessage(t('Claude can use the account tools after a reload. Reload your other VS Code windows too.'), reload) === reload) {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

// For accounts_status: the agents of the last hour.
function agentsStatus() {
  const list = agents.list();
  if (!list.length) return {};
  for (const a of list) if (a.state !== 'working') agents.agents.get(a.id).told = true;
  lastDigest.clear(); // just seen: the next update comes a full interval later
  digestPause = Date.now();
  return { subagents: list.slice(0, 20).map((a) => ({
    name: a.name, model: a.model, state: a.state, minutes: a.minutes, steps: a.steps, tokens: formatTokens(a.tokens), context: formatTokens(a.context),
    ...(a.state === 'working' ? { share_of_recent_use_percent: a.share, last_sign_of_life_seconds_ago: Math.round(a.silent / 1e3), ...(a.failing ? { failed_tool_calls_in_a_row: a.failing } : {}), ...(a.unsaved ? { uncommitted_files: a.unsaved.files, minutes_since_commit: Math.round(a.unsaved.ms / 60e3) } : {}) } : {}),
  })) };
}

async function toolStatus() {
  await refreshLimits();
  forgetClosed();
  const cur = selectedAccount();
  const now = Date.now();
  const win = (a, u, k) => {
    const pct = u['u' + k], reset = u['r' + k], p = pace(samples.get(a.id), u, k);
    const b = a.id === cur.id && burn(samples.get(a.id), u, k);
    return { used_percent: pct, ...(b ? { rise: `+${b.rise}% in ${b.minutes} min` } : {}), ...(p.at > now ? { used_up_at_this_pace_in: notices.fmtLeft(p.at) } : p.known && !p.at && pct < 100 ? { lasts_until_reset_at_this_pace: true } : {}), ...(reset ? { resets_at: notices.fmtWhen(reset), resets_in: notices.fmtLeft(reset) } : {}) };
  };
  const allowed = new Set(toolAccounts().map((a) => a.id));
  const accounts = allAccounts().filter((a) => a.id === cur.id || allowed.has(a.id)).map((a) => {
    const e = limitsCache.get(a.id) || {};
    const out = { name: a.name, current: a.id === cur.id };
    if (identityOf(a)?.plan) out.plan = identityOf(a).plan;
    if (identityOf(a)?.loggedIn === false || e.loggedOut) return { ...out, logged_in: false };
    if (!e.data) return { ...out, limits: 'unknown' };
    const u = project(e.data);
    return {
      ...out, five_hour: win(a, u, 5), week: win(a, u, 7),
      checked_minutes_ago: Math.round((now - e.data.at) / 60e3), ...(e.stale || e.error ? { may_be_outdated: true } : {}),
    };
  });
  const best = autoSwitchTarget(toolAccounts().filter((a) => a.id !== cur.id && identityOf(a)?.loggedIn !== false && limitsCache.get(a.id)?.data));
  const gpt = gptForTools(), g = gpt && usedBy(gpt);
  return {
    accounts, ...(gpt ? { gpt: {
      name: gpt.name, ...(identityOf(gpt)?.plan ? { plan: identityOf(gpt).plan } : {}),
      ...(g ? { five_hour: win(gpt, g, 5), week: win(gpt, g, 7) } : { limits: 'unknown' }), use: 'separate limits, for work given to the Codex CLI; switch_account cannot move to it',
    } } : {}), most_left_elsewhere: best?.name || null,
    switching: toolsMode() === 'auto' ? 'allowed without asking the user' : 'the user is asked first',
    ...(keepWarm.context ? { conversation_tokens: keepWarm.context } : {}),
    ...agentsStatus(),
    ...(plannedSwitch ? { switch_planned_to: plannedSwitch.account.name } : {}),
  };
}

// GPT, when Claude may know about it (claudeToolsAccounts names the accounts it sees).
function gptForTools() {
  const only = (cfg('claudeToolsAccounts') || []).map((s) => String(s).toLowerCase());
  const a = gptAccount();
  return a && (!only.length || only.includes(a.name.toLowerCase()) || only.includes('gpt')) ? a : null;
}

const roomiest = () => {
  const cur = selectedAccount();
  return autoSwitchTarget(toolAccounts().filter((a) => a.id !== cur.id && identityOf(a)?.loggedIn !== false && limitsCache.get(a.id)?.data));
};
const usedBy = (a) => { const d = limitsCache.get(a.id)?.data; return d ? project(d) : null; };

// The limits of the current account that need attention, by fresh numbers only.
function urgentNow() {
  const cur = selectedAccount();
  const e = limitsCache.get(cur.id);
  return e?.data && !e.stale ? urgent(samples.get(cur.id), project(e.data)) : [];
}
const limitEnds = () => {
  const u = usedBy(selectedAccount());
  return !!u && (Math.max(u.u5, u.u7) >= NEARLY_FULL || urgentNow().some((w) => w.at && w.at - Date.now() < 5 * 60e3));
};

// Runs after every tool call of Claude (a hook), so it only looks at numbers already read. Speaks up
// once per level, conversation and limit window; {} means nothing to say.
const noticed = new Map(); // conversation and limit window -> level
// While Claude leads several agents it gets a short status of them with a tool call, at most this often.
const DIGEST_EVERY = 5 * 60e3;
const lastDigest = new Map(); // conversation -> time
let digestPause = 0;
function agentsDigest(session) {
  if (Date.now() - Math.max(lastDigest.get(session) || 0, digestPause) < DIGEST_EVERY) return '';
  const text = agents.digest(session);
  if (!text) return '';
  lastDigest.set(session, Date.now());
  const cur = selectedAccount(), u = usedBy(cur);
  const line = (a, x) => (x ? notices.burnLine(a.name, x, burn(samples.get(a.id), x), paceFullAt(a, 5), paceFullAt(a, 7)) + '\n' : '');
  const gpt = gptForTools();
  return line(cur, u) + (gpt ? line(gpt, usedBy(gpt)) : '') + [text, memoryLow()].filter(Boolean).join('\n');
}
async function toolNotice({ session, agent }) {
  if (agent || !session || plannedSwitch) return {}; // a subagent cannot act on it
  const cur = selectedAccount();
  const keyOf = (w) => `${session} ${cur.id} ${w.label} ${Math.round((w.reset || 0) / 600e3)}`;
  const w = urgentNow().find((x) => (noticed.get(keyOf(x)) || 0) < x.level);
  const digest = agentsDigest(session);
  const say = (...parts) => ({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `[Switchboard] ${parts.filter(Boolean).join('\n')}` } });
  if (!w) return digest ? say(digest) : {};
  noticed.set(keyOf(w), w.level);
  const best = roomiest();
  const bu = best && usedBy(best);
  const pct = bu && Math.max(bu.u5, bu.u7);
  const other = bu && (pct <= w.pct - 20 || (pct <= 80 && pct < w.pct)) ? { name: best.name, pct } : null;
  log.info(`Told Claude about the limit: ${cur.name} at ${w.pct}% (${w.label})${w.at ? `, ${notices.fmtLeft(w.at)} left` : ''}`);
  return say(notices.forClaude(cur.name, w, other, agents.running()), agents.unsavedText(), digest);
}

// When an account has room again: now, or after the resets of its (nearly) full windows. null = unknown.
function roomAt(a) {
  const u = usedBy(a);
  if (!u) return null;
  const full = [u.u5 >= 85 && u.r5, u.u7 >= 85 && u.r7].filter((x) => x !== false);
  if (full.some((x) => !x)) return null;
  return full.length ? Math.max(...full) : Date.now();
}

async function toolContinueLater({ continue_with: next }) {
  if (!cfg('shareHistory')) return { error: 'History is not shared between accounts, so the conversation cannot be continued later.' };
  await refreshLimits();
  const cur = selectedAccount();
  const list = [cur, ...toolAccounts().filter((a) => a.id !== cur.id && identityOf(a)?.loggedIn !== false)]
    .map((a) => ({ a, at: roomAt(a) })).filter((x) => x.at).sort((x, y) => x.at - y.at);
  const first = list[0];
  if (!first) return { error: 'The reset times are not known right now.' };
  if (first.at <= Date.now() + 60e3) {
    return { error: first.a.id === cur.id ? `${cur.name} still has room. Go on working.` : `${first.a.name} has room now: use switch_account.` };
  }
  if (first.a.id !== cur.id && toolsMode() !== 'auto') {
    if (pendingAsk) return { error: 'The user has not answered the previous question yet.' };
    const asked = askUser(t('Claude asks to go on with {0} at {1}, when its limit resets.', first.a.name, notices.fmtWhen(first.at)), t('Claude: go on with {0} later?', first.a.name), t('Allow'));
    const answer = await Promise.race([asked, sleep(120e3)]);
    if (!answer && pendingAsk) pendingAsk.done('no'); // too late to matter: the plan below is made without it
    if (answer !== 'yes') {
      const own = list.find((x) => x.a.id === cur.id);
      if (!own) return { status: 'declined', what_now: 'Save your progress and end your turn.' };
      first.a = cur;
      first.at = own.at;
    }
  }
  const note = mcp.plain(`[Switchboard] The limit of ${first.a.name} has reset. Your note for going on: ${next}`, 3000);
  await ctx.workspaceState.update(K_RESET_REMINDER, { accountId: first.a.id, sessionId: toolCaller || lastSessionId, resetAt: first.at, note });
  armResetReminder();
  updatePlanItem();
  log.info(`Claude goes on after the reset of "${first.a.name}" at ${new Date(first.at).toISOString()}`);
  const types = cfg('experimental.autoContinue') && process.platform === 'win32';
  return {
    status: 'planned', continues_at: notices.fmtWhen(first.at), on_account: first.a.name,
    what_now: 'Save your progress and end your turn.',
    after: types ? 'Your note is sent to you once the user is idle.' : 'The user gets a notification and sends your note.',
  };
}

// Claude compacts its own conversation.
let plannedCompact = null; // { sessionId, keep, text, note, at }: runs when Claude ends its turn
let compactRun = null; // the wait for an idle moment to type it
let lastToolCompact = 0;
const COMPACT_MIN = 40000; // below this a summary frees next to nothing
async function toolCompact({ keep, continue_with: next }) {
  if (plannedSwitch) return { error: 'A switch is planned, which compacts a long conversation by itself. End your turn.' };
  if (plannedCompact || compacting) return { error: 'Compacting is already planned. End your turn.' };
  if (keepWarm.context && keepWarm.context < COMPACT_MIN) return { error: `The conversation is short (${keepWarm.context} tokens): nothing to gain.` };
  if (Date.now() - lastToolCompact < TOOL_SWITCH_PAUSE) return { error: 'You compacted a few minutes ago.' };
  plannedCompact = {
    text: `/compact ${mcp.plain(keep, 1500)}`, keep: mcp.plain(keep, 1500),
    note: typeof next === 'string' && next.trim() ? mcp.plain(`[Switchboard] You compacted this conversation. Your note for going on: ${next}`, 3000) : '',
    at: Date.now(),
  };
  updatePlanItem();
  log.info(`Claude plans to compact its conversation (${keepWarm.context || '?'} tokens)`);
  const held = agents.heldBy(toolCaller || lastSessionId);
  return {
    status: 'planned', what_now: 'Save findings that must not be lost to files, then end your turn.',
    after: 'The conversation is compacted in the background, about a minute' + (plannedCompact.note ? ', then your note is sent to you.' : '.') + ' If the user writes first, it waits for the end of that turn.',
    ...(held ? { still_running: `${held} agent(s) or background command(s) of this conversation. Compacting waits until they end or the user is away.` } : {}),
  };
}

function runPlannedCompact() {
  const p = plannedCompact;
  if (!p || switching || compacting) return;
  p.sessionId ||= toolCaller || lastSessionId;
  // Compacting would open a conversation again that the user has closed.
  if (p.sessionId && !conversationOpen(p.sessionId)) {
    stopTypingCompact();
    plannedCompact = null;
    log.info('Compact: dropped, the conversation is closed');
    return updatePlanItem();
  }
  if (!sessions.get(p.sessionId)?.done) return stopTypingCompact(); // the user went on: after this turn then
  // In the background it means a new process for the conversation, which would end what it still runs.
  const held = agents.heldBy(p.sessionId);
  if (!held && claudeTabs().length && bundledClaude()) { stopTypingCompact(); compactInBackground(p).catch(showError); return; }
  if (p.held !== held) { p.held = held; log.info(`Compact: cannot run in the background now (${held ? `${held} agent(s) or command(s) still running` : 'the conversation is not in an editor tab'})`); }
  if (cfg('experimental.autoContinue') && process.platform === 'win32') { if (!compactRun) typeCompact(p); }
  else if (!held) { plannedCompact = null; compactNote = p.note ? { sessionId: p.sessionId, note: p.note, at: Date.now() } : null; openInClaudeCode(p.sessionId, p.text); }
  updatePlanItem();
}

// Claude Code's own CLI compacts the conversation, then its tab is reopened: the running process would go on
// with the long version. A message from the user stops it, and it is tried again after that turn.
let compacting = null; // { sessionId, stop, spoke }
async function compactInBackground(p) {
  const run = compacting = { sessionId: p.sessionId, stop: () => {}, spoke: false };
  const started = Date.now();
  updatePlanItem();
  let res, why = '';
  try {
    res = await compactSession({
      bin: bundledClaude(), configDir: selectedAccount().dir || ORIGINAL_ENV, sessionId: p.sessionId, cwd: folderPath(), keep: p.keep,
      onCancel: (stop) => { run.stop = stop; },
    });
    if (plannedCompact !== p) { log.info('Compact: cancelled'); return; }
    if (run.spoke) { log.info('Compact: the user wrote meanwhile, trying again after this turn'); return; }
    plannedCompact = null;
    lastToolCompact = Date.now();
    if (res.pre) {
      log.info(`Compacted in the background in ${Math.round((Date.now() - started) / 1e3)} s: ${res.pre} → ${res.post} tokens`);
      why = await reopenSession(p.sessionId);
      sessions.set(p.sessionId, { at: Date.now(), done: true }); // the CLI's lines are no turn
      if (why) log.warn(`Compact: the conversation was not reopened: ${why}`);
    } else log.warn(`Compact failed: ${res.error || 'stopped'}`);
  } finally { compacting = null; updatePlanItem(); }
  if (res.pre && !why) vscode.window.setStatusBarMessage(t('$(fold) Conversation compacted: {0} → {1} tokens', formatTokens(res.pre), formatTokens(res.post)), 15e3);
  else if (res.pre) maybeAskReload();
  else withLogs(vscode.window.showWarningMessage, t('Claude wanted to compact the conversation, but it failed: {0}', res.error || '?'));
  if (p.note && !(res.pre && why) && !(await wakeSession(p.sessionId, p.note, { waitMs: 30e3 }))) await openInClaudeCode(p.sessionId, p.note);
}
async function maybeAskReload() {
  const b = t('Reload');
  if (await vscode.window.showInformationMessage(t('The conversation was compacted. Reload the window to go on with the short version.'), b) === b) vscode.commands.executeCommand('workbench.action.reloadWindow');
}

// Closes the tab of one conversation and opens it again, which starts a new Claude Code process for it.
// Returns '' when done, or what was in the way.
async function reopenSession(sessionId) {
  await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId); // brings its tab to the front
  await sleep(400);
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (!claudeTabs().includes(tab)) return 'it is not in an editor tab';
  const draft = await readDraft().catch(() => '');
  const pid = waiterPids.get(sessionId);
  waiters.release(sessionId); // Claude Code quits only after its background hooks
  const before = pid ? [pid] : [];
  await vscode.window.tabGroups.close(tab, true);
  for (const until = Date.now() + 8000; before.some(alive) && Date.now() < until;) await sleep(100);
  if (!pid) await sleep(2500);
  await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId, draft.trim() ? draft : undefined);
  return before.some(alive) ? 'its old process keeps running' : '';
}
const waiterPids = new Map(); // conversation -> its Claude Code process
const { alive } = wake;

// The way that is left while the conversation still runs something: typed once the user is idle.
function typeCompact(p) {
  const run = compactRun = startAutoContinue(p.sessionId, { forMs: SWITCH_CONTINUE_FOR_MS, text: p.text, then: p.note }, () => {
    compactRun = null;
    plannedCompact = null;
    lastToolCompact = Date.now();
    updatePlanItem();
    vscode.window.setStatusBarMessage(t('$(fold) Claude compacts the conversation'), 15e3);
  });
  // Given up: the plan stays, so it is tried again.
  setTimeout(() => { if (compactRun === run) { compactRun = null; updatePlanItem(); } }, SWITCH_CONTINUE_FOR_MS + 2 * RETRY_MS);
}
function stopTypingCompact() {
  if (compactRun && autoContinueRun === compactRun) stopAutoContinue();
  compactRun = null;
}
// The user wrote in the conversation: the note for going on is out of date, and compacting has to wait.
function noteUserPrompt(sessionId) {
  if (compacting?.sessionId === sessionId) { compacting.spoke = true; compacting.stop(); }
  if (plannedCompact && (plannedCompact.sessionId || toolCaller) === sessionId) plannedCompact.note = '';
}

// Without typing: the note goes into the input box once the user has sent the /compact.
let compactNote = null;
function onCompacted(sessionId) {
  // Compacted by itself, or by the user, before the plan ran: nothing left to do.
  if (plannedCompact?.sessionId === sessionId && !compacting && !compactRun) { plannedCompact = null; updatePlanItem(); }
  const n = compactNote;
  if (!n || n.sessionId !== sessionId) return;
  compactNote = null;
  if (Date.now() - n.at < 60 * 60e3) openInClaudeCode(sessionId, n.note);
}

// What is planned, in the status bar; a click cancels it.
let planItem = null;
function updatePlanItem() {
  if (!planItem) return;
  const r = ctx.workspaceState.get(K_RESET_REMINDER);
  const later = r && (r.note || r.sessionId) && allAccounts().find((a) => a.id === r.accountId);
  planItem.backgroundColor = pendingAsk ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  if (pendingAsk) {
    planItem.text = `$(question) ${pendingAsk.short}`;
    planItem.tooltip = pendingAsk.text;
  } else if (plannedSwitch) {
    planItem.text = `$(arrow-swap) ${plannedSwitch.waitsFor ? t('{0} after {1} agent(s)', plannedSwitch.account.name, plannedSwitch.waitsFor) : t('{0} after this turn', plannedSwitch.account.name)}`;
    planItem.tooltip = t('Claude switches to {0} when it finishes: {1}. Click to cancel.', plannedSwitch.account.name, plannedSwitch.reason);
  } else if (plannedCompact || compacting) {
    planItem.text = compacting ? `$(sync~spin) ${t('compacting…')}` : `$(fold) ${compactRun ? t('compact once you are idle') : t('compact after this turn')}`;
    planItem.tooltip = t('Claude asked to compact this conversation. Click to cancel.');
  } else if (later) {
    planItem.text = `$(clock) ${t('continues {0} on {1}', notices.fmtWhen(r.resetAt), later.name)}`;
    planItem.tooltip = t('The conversation continues when the limit of {0} resets. Click to cancel.', later.name);
  } else return planItem.hide();
  planItem.show();
}
async function cmdCancelPlan() {
  if (pendingAsk) {
    const ask = pendingAsk;
    const b = await vscode.window.showInformationMessage(ask.text, { modal: true }, ask.yes, ask.no);
    if (b) ask.done(b === ask.yes ? 'yes' : 'no'); // closed without an answer: the question stays
    return;
  }
  if (plannedSwitch) plannedSwitch = null;
  else if (plannedCompact || compacting) {
    plannedCompact = null;
    compacting?.stop();
    stopTypingCompact();
  } else {
    await ctx.workspaceState.update(K_RESET_REMINDER, undefined);
    if (resetTimer) clearTimeout(resetTimer);
    stopAutoContinue();
  }
  log.info('Plan cancelled by the user');
  updatePlanItem();
  vscode.window.setStatusBarMessage(t('$(check) Cancelled'), 5e3);
}

// A question from Claude. VS Code hides a notification after some seconds, so the question also stays in
// the status bar until it is answered. Resolves to 'yes' or 'no'.
let pendingAsk = null;
function askUser(text, short, yes, no = t('Not now')) {
  return new Promise((resolve) => {
    const ask = { text, short, yes, no };
    ask.done = (v) => {
      if (pendingAsk !== ask) return; // already answered in the other place
      pendingAsk = null;
      updatePlanItem();
      resolve(v);
    };
    pendingAsk = ask;
    updatePlanItem();
    vscode.window.showInformationMessage(text, yes, no).then((b) => ask.done(b === yes ? 'yes' : 'no'));
  });
}

async function toolSwitch({ account, reason, continue_with: next }) {
  const cur = selectedAccount();
  const want = account.trim().toLowerCase();
  const target = toolAccounts().find((a) => a.name.toLowerCase() === want || a.id.toLowerCase() === want);
  if (!target) return { error: `No account "${mcp.plain(account, 60)}" that you may switch to. Available: ${toolAccounts().map((a) => a.name).join(', ')}` };
  if (target.id === cur.id) return { error: `Already on ${cur.name}.` };
  if (pendingAsk) return { error: 'The user has not answered the previous question yet. Go on with your work.' };
  if (plannedSwitch) return { error: `A switch to ${plannedSwitch.account.name} is already planned. End your turn.` };
  if (identityOf(target)?.loggedIn === false) return { error: `${target.name} is logged out; only the user can log in.` };
  await refreshLimits();
  const u = limitsCache.get(target.id)?.data && project(limitsCache.get(target.id).data);
  if (u && Math.max(u.u5, u.u7) >= 95) return { error: `${target.name} is nearly used up too (${Math.max(u.u5, u.u7)}%).` };
  const since = Date.now() - Math.max(lastToolSwitch, ctx.workspaceState.get(K_TOOL_SWITCH) || 0);
  if (toolsMode() === 'auto' && since < TOOL_SWITCH_PAUSE && !currentExhausted() && !urgentNow().length) return { error: `You switched ${Math.round(since / 60e3)} min ago. Stay on ${cur.name} for now.` };

  const plan = { account: target, reason: mcp.forNotice(reason), note: mcp.plain(`[Switchboard] You switched from ${cur.name} to ${target.name}. Your note for going on: ${next}`, 3000), at: Date.now(), byUser: toolsMode() !== 'auto' };
  const accept = () => {
    plan.at = Date.now();
    plannedSwitch = plan;
    updatePlanItem();
    log.info(`Claude plans a switch to ${target.name}: ${plan.reason}`);
  };
  const types = cfg('shareHistory') && cfg('experimental.autoContinue') && process.platform === 'win32';
  const accepted = {
    status: 'planned', what_now: 'End your turn now, without starting anything new. The window then reloads on the new account.',
    after: types ? 'Your note is sent to you once the user is idle.'
      : cfg('shareHistory') ? 'Your note waits in the input box until the user presses Enter.'
        : 'History is not shared between accounts: a new conversation opens with only your note, so put everything important in it.',
  };
  if (toolsMode() === 'auto') {
    accept();
    vscode.window.showInformationMessage(t('Claude switches to {0} when it finishes: {1}.', target.name, plan.reason), t('Cancel'))
      .then((b) => { if (b && plannedSwitch === plan) { plannedSwitch = null; updatePlanItem(); log.info('Planned switch cancelled by the user'); } });
    return accepted;
  }
  const yes = notices.switchButton(target.name, u);
  let late = false;
  const asked = askUser(t('Claude asks to switch to {0}: {1}.', target.name, plan.reason), t('Claude: switch to {0}?', target.name), yes)
    .then((b) => {
      if (b === 'yes' && !plannedSwitch) { accept(); if (late) runPlannedSwitch(); }
      return b;
    });
  const answer = await Promise.race([asked, sleep(120e3).then(() => 'none')]);
  if (answer === 'yes') return accepted;
  if (answer === 'no') return { status: 'declined', what_now: 'The user wants to stay on this account. Do not ask again for this task.' };
  late = true;
  return { status: 'no answer yet', what_now: 'Go on with your work. If the user accepts later, the switch happens when you end a turn.' };
}

// Waits until no conversation of this window is in the middle of a turn: the reload would cut it off.
function runPlannedSwitch() {
  runPlannedCompact();
  const p = plannedSwitch;
  if (!p || switching || compacting) return;
  if (Date.now() - p.at > 60 * 60e3) { plannedSwitch = null; updatePlanItem(); log.info('Planned switch dropped after an hour'); return; }
  forgetClosed();
  const caller = toolCaller || lastSessionId;
  if (caller && p.note && !conversationOpen(caller)) {
    // The note would open it again and let it go on. A switch the user agreed to still happens, without it.
    log.info(`Planned switch${p.byUser ? ': its note is dropped' : ' dropped'}, the conversation is closed`);
    if (!p.byUser) { plannedSwitch = null; return updatePlanItem(); }
    p.note = '';
  }
  const busy = [...sessions.values()].some((s) => !s.done && Date.now() - s.at < 10 * 60e3);
  if (busy) return;
  // The reload ends subagents. Not worth waiting for once the limit is about to stop them anyway.
  const working = agents.running();
  if (working && !limitEnds()) {
    if (p.waitsFor !== working) {
      if (!p.waitsFor) log.info(`Planned switch waits for ${working} running agent(s)`);
      p.waitsFor = working;
      updatePlanItem();
    }
    return;
  }
  if (working) log.info(`Planned switch goes ahead with ${working} agent(s) running: the limit is about to run out`);
  plannedSwitch = null;
  updatePlanItem();
  lastToolSwitch = Date.now();
  ctx.workspaceState.update(K_TOOL_SWITCH, lastToolSwitch);
  // A moment for Claude Code to finish writing the turn.
  setTimeout(() => selectAccount(p.account, t('asked by Claude: {0}', p.reason), { note: p.note, noteSession: toolCaller || lastSessionId }).catch(showError), 1500);
}

// ───────────────────────── UI ─────────────────────────

function iconText(a) {
  if (a.icon && !isCodicon(a.icon)) return a.icon; // emoji
  return `$(${a.icon || 'account'})`;
}

function updateStatus() {
  if (!statusItem) return;
  const cur = selectedAccount();
  const override = overridingSetting();
  const id = identityOf(cur);
  const name = cur.id === DEFAULT_ID && !getMeta()[DEFAULT_ID]?.name ? t('default') : cur.name;
  const style = cfg('statusBarStyle');
  let text = style === 'icon' ? iconText(cur) : style === 'initials' ? `${iconText(cur)} ${initials(name)}` : `${iconText(cur)} Claude: ${name}`;
  if (cfg('showPlan') && id?.plan && style !== 'icon') text += ` · ${id.plan}`;
  statusItem.text = (override ? '$(warning) ' : '') + text;
  statusItem.color = themeColor(cur.color);

  const lines = [identityLine(cur)].filter(Boolean);
  const d = resolveDefault();
  if (d?.source === 'repo') lines.push(t('Repository default: {0}', d.account.name));
  if (d?.source === 'rule') lines.push(t('Default by rule {0}: {1}', d.pattern, d.account.name));
  if (usageCache && usageCache.accountId === cur.id) {
    const scope = cfg('shareHistory') ? t('all accounts') : cur.name;
    lines.push(t('Tokens today ({0}): {1}', scope, formatTokens(totalTokens(usageCache.data.today))));
  }
  if (override) lines.push('', t('Warning: claudeCode.environmentVariables in user settings forces {0}', override));
  statusLines = lines;
  statusItem.hide();
  renderAccountItems();
}

// ───────────────────────── per-account items with plan limits ─────────────────────────

function renderAccountItems() {
  const cur = selectedAccount();
  const accounts = shownAccounts();
  for (const items of [accountItems, limitItems, sepItems]) {
    for (const [id, item] of items) {
      if (!accounts.some((a) => a.id === id)) { item.dispose(); items.delete(id); }
    }
  }
  let prevWarn = false;
  accounts.forEach((a, idx) => {
    let item = accountItems.get(a.id);
    if (!item) {
      item = vscode.window.createStatusBarItem(`claudeAccounts.account.${a.id}`, vscode.StatusBarAlignment.Left, 100 - idx / 100);
      accountItems.set(a.id, item);
    }
    let sep = sepItems.get(a.id);
    if (!sep) {
      // Just left of the account item.
      sep = vscode.window.createStatusBarItem(`claudeAccounts.separator.${a.id}`, vscode.StatusBarAlignment.Left, 100 - idx / 100 + 1e-4);
      sep.name = 'Claude: separator';
      sep.color = new vscode.ThemeColor('disabledForeground');
      sepItems.set(a.id, sep);
    }
    // A colored box paints its own padding, so after one the gap needs that width back.
    sep.text = (prevWarn ? '\u00a0\u00a0' : '') + '│';
    if (idx > 0) sep.show(); else sep.hide();
    let limitItem = limitItems.get(a.id);
    if (!limitItem) {
      // Just right of the account item.
      limitItem = vscode.window.createStatusBarItem(`claudeAccounts.limits.${a.id}`, vscode.StatusBarAlignment.Left, 100 - idx / 100 - 1e-4);
      limitItems.set(a.id, limitItem);
    }
    const isCur = a.id === cur.id;
    const name = a.id === DEFAULT_ID && !getMeta()[DEFAULT_ID]?.name ? t('default') : a.name;
    const loggedOut = identityOf(a)?.loggedIn === false || limitsCache.get(a.id)?.loggedOut;
    const entry = loggedOut ? {} : limitsCache.get(a.id) || {};
    const { error, stale } = entry;
    const data = cfg('planLimits') && entry.data && project(entry.data);
    item.name = `Claude: ${name}`;
    const icon = isCur ? '$(pass-filled)' : iconText(a);
    const worst = data && !stale ? Math.max(data.u5, data.u7) : 0;
    // A background color overrides the text color, so a warning goes on a separate item
    // with the numbers and the account keeps its own color.
    const warn = worst >= 90 ? 'statusBarItem.errorBackground' : worst >= 75 ? 'statusBarItem.warningBackground' : null;
    prevWarn = !!warn;
    item.text = `${icon} ${name}${!loggedOut && loginEnds(a)?.soon ? ' $(key)' : ''}` + (loggedOut ? ` $(sign-in) ${t('log in')}` : warn ? '' : data ? ` ${limitsText(data)}` : !cfg('planLimits') ? '' : error ? ' $(warning)' : ' …');
    // Last known numbers of an unused account: account color dimmed out, no warning.
    item.color = stale && data ? new vscode.ThemeColor('disabledForeground') : themeColor(a.color);
    const md = new vscode.MarkdownString(`**${name}**${isCur ? ' — ' + t('active') : ''}\n\n`, true);
    if (loggedOut) md.appendMarkdown(`$(sign-in) ${t('Logged out. Click to log in.')}\n\n`);
    if (data) md.appendMarkdown(limitsTable(data) + `\n\n${t('checked')} ${fmtClock(data.at)}\n\n`);
    const f5 = data && !stale && paceFullAt(a, 5), f7 = data && !stale && paceFullAt(a, 7);
    if (f5 && !(f7 < f5 && f7)) md.appendMarkdown(`$(flame) ${t('At this pace the 5-hour limit is used up in {0}.', notices.fmtLeft(f5))}\n\n`);
    else if (f7) md.appendMarkdown(`$(flame) ${t('At this pace the weekly limit is used up in {0}.', notices.fmtLeft(f7))}\n\n`);
    const ends = !loggedOut && loginEnds(a);
    if (ends) md.appendMarkdown(`$(key) ${ends.soon ? t('The login ends soon: log in again by {0} (gear next to the account in the menu).', notices.fmtDay(ends.by)) : t('Log in again by {0}.', notices.fmtDay(ends.by))}\n\n`);
    if (stale) {
      md.appendMarkdown(`$(history) ${data
        ? t('Last known numbers: the login renews only while this account is in use. Windows whose reset time passed are shown as 0%.')
        : t('No numbers yet: the login renews only while this account is in use.')}\n\n`);
    } else if (error) {
      md.appendMarkdown(`$(warning) ${error}${data ? ' (' + t('numbers may be stale') + ')' : ''}\n\n`);
    }
    if (isCur) md.appendMarkdown(statusLines.map((l) => l.replace(/([\\`*_[\]<>|])/g, '\\$1')).join('  \n') + '\n\n');
    if (!loggedOut) md.appendMarkdown(isCur ? t('Click for account menu') : isGpt(a) ? t('Click to open Codex') : t('Click to switch and reload'));
    item.tooltip = md;
    item.command = { command: 'claudeAccounts.clickAccount', title: '', arguments: [a.id] };
    item.show();
    if (warn) {
      limitItem.name = `Claude: ${name} limits`;
      limitItem.text = limitsText(data);
      limitItem.backgroundColor = new vscode.ThemeColor(warn);
      limitItem.tooltip = md;
      limitItem.command = item.command;
      limitItem.show();
    } else {
      limitItem.hide();
    }
  });
}

// Every window polls, so results go through a file shared by all windows: a window that
// finds fresh numbers there uses them instead of sending its own requests.
const LIMITS_TTL = 50e3; // a bit under the 1-minute interval
const GPT_LIMITS_TTL = 170e3;
const limitsFile = () => path.join(ctx.globalStorageUri.fsPath, 'limits.json');

// Claude Code ends a login up to 3 days before the date it stores, so the day to go by is earlier.
const DAY = 24 * 3600e3;
function loginEnds(a) {
  const at = identityOf(a)?.loginEnds;
  if (!at || at < Date.now()) return null;
  const by = at - 3 * DAY;
  return { by, soon: by - Date.now() < 3 * DAY };
}
// Once a day per account, in one window: Claude Code itself only warns about the account in use.
const K_LOGIN_WARNED = 'loginWarned';
async function checkLogins() {
  if (!vscode.window.state.focused) return;
  for (const a of allAccounts()) {
    if (identityOf(a)?.loggedIn === false) continue;
    const ends = loginEnds(a);
    const today = notices.fmtDay(Date.now());
    const warned = ctx.globalState.get(K_LOGIN_WARNED) || {};
    if (!ends?.soon || warned[a.id] === today) continue;
    await ctx.globalState.update(K_LOGIN_WARNED, { ...warned, [a.id]: today });
    const go = t('Log in again');
    const overdue = ends.by <= Date.now();
    vscode.window.showInformationMessage(overdue ? t('{0}: the login ends any day now.', a.name) : t('{0}: the login ends soon. Log in again by {1}.', a.name, notices.fmtDay(ends.by)), go)
      .then((b) => b === go && loginTerminal(a));
  }
}

function readSharedLimits() {
  try { return JSON.parse(fs.readFileSync(limitsFile(), 'utf8')); } catch { return {}; }
}

const samples = new Map(); // id -> numbers of the last hour
// When a limit (5 = 5-hour, 7 = weekly) runs out at the current pace; null when it does not before the reset.
const paceFullAt = (a, k) => {
  const d = limitsCache.get(a.id)?.data;
  const at = d && fullAt(samples.get(a.id), project(d), k);
  return at && at > Date.now() ? at : null;
};
let limitsRunning = false;
async function refreshLimits({ force = false } = {}) {
  if (limitsRunning || !cfg('planLimits')) return;
  limitsRunning = true;
  try {
    const shared = readSharedLimits();
    await Promise.all(shownAccounts().map(async (a) => {
      const dir = configDirOf(a);
      const s = shared[dir];
      // A stale entry is not reused: the token may have been renewed since (e.g. right after a switch),
      // and checking an expired one is local, without a request.
      // Asking Codex starts a program for a second, so less often, and never twice in a row.
      const fresh = isGpt(a) ? (force ? 20e3 : GPT_LIMITS_TTL) : force ? 0 : LIMITS_TTL;
      if (s && !s.entry?.stale && Date.now() - s.at < fresh) {
        limitsCache.set(a.id, s.entry);
        samples.set(a.id, s.samples);
        return;
      }
      let entry;
      try {
        entry = { data: isGpt(a) ? await codex.fetchCodexLimits(codexBin(), { home: dir }) : await fetchLimits(dir) };
      } catch (e) {
        // Logged out: drop the numbers. Expired token (account not in use): keep the last
        // numbers as a quiet "stale". Anything else: keep them, with a warning.
        const prev = limitsCache.get(a.id)?.data || s?.entry?.data;
        entry = e instanceof LoggedOut ? { loggedOut: true }
          : e instanceof TokenExpired ? { data: prev, stale: true }
          : { data: prev, error: e.message || String(e) };
        // Logged once per new error, not every minute while it lasts (e.g. offline).
        if (entry.error && entry.error !== limitsCache.get(a.id)?.error) log.warn(`Limits for ${a.name}: ${entry.error}`);
      }
      limitsCache.set(a.id, entry);
      const list = entry.data && !entry.stale && !entry.error ? addSample(s?.samples, entry.data) : s?.samples;
      samples.set(a.id, list);
      shared[dir] = { at: Date.now(), entry, samples: list };
    }));
    fs.mkdirSync(path.dirname(limitsFile()), { recursive: true });
    fs.writeFileSync(limitsFile(), JSON.stringify(shared));
  } catch (e) {
    log.error('Limits refresh failed:', e);
  } finally {
    limitsRunning = false;
  }
  renderAccountItems();
  checkNearLimit().catch((e) => log.warn('Near-limit check:', e?.message || e)); // not awaited: it waits for a click
}

// Claude Code rewrites .credentials.json when it renews the token (e.g. right after a switch),
// so a change there refreshes the limits at once instead of on the next minute tick.
const watchedCreds = new Set();
let credsTimer = null;
function onCredsChange(cur, prev) {
  if (cur.mtimeMs === prev.mtimeMs) return;
  clearTimeout(credsTimer);
  credsTimer = setTimeout(() => refreshLimits({ force: true }), 2000); // a burst of writes, one refresh
}
function watchCredentials() {
  for (const a of shownAccounts()) {
    const f = isGpt(a) ? codex.authFile(a.dir) : path.join(configDirOf(a), '.credentials.json');
    if (watchedCreds.has(f)) continue;
    watchedCreds.add(f);
    fs.watchFile(f, { interval: 5000, persistent: false }, onCredsChange);
  }
}
function unwatchCredentials() {
  for (const f of watchedCreds) fs.unwatchFile(f, onCredsChange);
  watchedCreds.clear();
  clearTimeout(credsTimer);
}

async function openCodex() {
  if (vscode.extensions.getExtension('openai.chatgpt')) return vscode.commands.executeCommand('chatgpt.openSidebar');
  const term = vscode.window.createTerminal({ name: 'Codex' });
  term.show();
  term.sendText(codexCommand(''));
}
const codexCommand = (args) => {
  const powershell = /^(pwsh|powershell)/.test(path.basename(vscode.env.shell || '').toLowerCase());
  return `${powershell ? '& ' : ''}"${codexBin()}" ${args}`.trim();
};
// `login` or `logout` with Codex's own CLI; closing the terminal refreshes the numbers.
function codexLogin(args = 'login') {
  const term = vscode.window.createTerminal({ name: `Codex ${args}` });
  loginTerminals.add(term);
  term.show();
  term.sendText(codexCommand(args));
}

async function cmdClickAccount(id) {
  if (id === GPT_ID && gptAccount()) return identityOf(gptAccount())?.loggedIn === false ? codexLogin() : openCodex();
  const a = findAccount(id);
  if (!a) return cmdSwitch();
  if (identityOf(a)?.loggedIn === false) return loginTerminal(a);
  if (a.id === selectedAccount().id) return cmdSwitch();
  await selectAccount(a);
}

function accountButtons(a) {
  const manage = { iconPath: new vscode.ThemeIcon('gear'), tooltip: t('Manage: name, color, login, folder...'), action: 'manage' };
  if (identityOf(a)?.loggedIn === false) {
    return [{ iconPath: new vscode.ThemeIcon('sign-in'), tooltip: t('Log in'), action: 'login' }, manage];
  }
  return [manage];
}

function limitsLine(a) {
  if (identityOf(a)?.loggedIn === false) return t('logged out');
  const e = limitsCache.get(a.id);
  if (!e?.data) return '';
  const u = project(e.data);
  return `5h ${u.u5}% · 7d ${u.u7}%` + (e.stale ? ` (${t('last known')})` : '');
}

function accountItem(a, { markCurrent = true, buttons = true } = {}) {
  const cur = selectedAccount();
  const d = resolveDefault();
  const emoji = a.icon && !isCodicon(a.icon) ? a.icon + ' ' : '';
  const desc = [limitsLine(a)];
  if (d && d.account.id === a.id) desc.push(d.source === 'rule' ? t('default by rule') : t('repository default'));
  return {
    label: `${markCurrent && a.id === cur.id ? '$(check) ' : ''}${emoji}${a.name}`,
    description: desc.filter(Boolean).join(' · '),
    detail: identityLine(a) || configDirOf(a),
    iconPath: avatarUri(a) || (emoji ? undefined : new vscode.ThemeIcon(a.icon || 'account', themeColor(a.color))),
    buttons: buttons ? accountButtons(a) : undefined,
    account: a,
  };
}

// Quick pick with per-item buttons. Resolves to { item, button } or undefined.
function pick(items, placeHolder) {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick();
    qp.items = items;
    qp.placeholder = placeHolder;
    qp.matchOnDetail = true;
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); qp.hide(); } };
    qp.onDidAccept(() => finish(qp.selectedItems[0] ? { item: qp.selectedItems[0] } : undefined));
    qp.onDidTriggerItemButton((e) => finish({ item: e.item, button: e.button }));
    qp.onDidHide(() => { finish(undefined); qp.dispose(); });
    qp.show();
  });
}

async function runAccountAction(action, a) {
  if (action === 'login') return isGpt(a) ? codexLogin() : loginTerminal(a);
  if (action === 'manage') return manageAccount(a);
}

async function pickMode() {
  const p = await vscode.window.showQuickPick(
    [
      {
        label: '$(link) ' + t('Shared profile'),
        detail: t('Your settings, CLAUDE.md, skills and agents from ~/.claude, with its own login.'),
        mode: 'shared',
      },
      {
        label: '$(lock) ' + t('Isolated profile'),
        detail: t('Starts empty: nothing from ~/.claude applies, except history if you share it.'),
        mode: 'isolated',
      },
    ],
    { placeHolder: t('How should this account handle configuration?') }
  );
  return p?.mode;
}

const loginTerminals = new Set();

function onPath(name) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  return (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .some((d) => exts.some((e) => fs.existsSync(path.join(d, name + e))));
}

// The CLI bundled with the Claude Code extension, for machines without `claude` on PATH.
function bundledClaude() {
  const cc = vscode.extensions.getExtension('anthropic.claude-code');
  if (!cc) return null;
  const p = path.join(cc.extensionPath, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return fs.existsSync(p) ? p : null;
}

// A command starting with a bare `claude` runs the extension's binary when `claude` is not on PATH.
// Returns null when no CLI can be found.
function resolveClaudeCommand(command) {
  if (!/^claude(\s|$)/.test(command) || onPath('claude')) return command;
  const bin = bundledClaude();
  if (!bin) return null;
  const shell = path.basename(vscode.env.shell || '').toLowerCase();
  const exe = /^(pwsh|powershell)/.test(shell) ? `& '${bin.replace(/'/g, "''")}'`
    : /^cmd/.test(shell) ? `"${bin}"`
    : `'${bin.replace(/'/g, `'\\''`)}'`;
  log.info(`claude is not on PATH, using the Claude Code extension's CLI: ${bin}`);
  return exe + command.slice('claude'.length);
}

function loginTerminal(account, command = cfg('loginCommand'), title = t('Claude login: {0}', account.name)) {
  const resolved = resolveClaudeCommand(command);
  if (!resolved) {
    vscode.window.showErrorMessage(t('Claude CLI not found: `claude` is not on PATH and the Claude Code extension is not installed. Install the extension or set claudeAccounts.loginCommand to the full path of the CLI.'));
    return;
  }
  command = resolved;
  const env = desiredEnv(account);
  if (!account.dir) env.CLAUDE_CONFIG_DIR = ORIGINAL_ENV ?? null;
  const term = vscode.window.createTerminal({ name: title, env });
  loginTerminals.add(term); // closing it refreshes identity and limits
  term.show();
  // The window's environmentVariableCollection (applyToTerminal) overrides `env` with the
  // selected account's values, so set them again in the command itself.
  term.sendText(withEnv(env, command));
  // The terminal stays open after the CLI finishes, so also poll until the login state flips.
  // A renewed login of a logged-in account shows only as a new end date.
  const state = () => { const i = identityOf(account); return `${!!i?.loggedIn} ${Math.round((i?.loginEnds || 0) / DAY)}`; };
  const was = state();
  let n = 0;
  const poll = setInterval(async () => {
    await refreshIdentity(account).catch(() => null);
    const now = state();
    if (now !== was || ++n >= 36) {
      clearInterval(poll);
      updateStatus();
      refreshLimits({ force: true });
      // The Claude Code panel keeps the old login until the window reloads.
      if (now !== was && selectedAccount().id === account.id) {
        maybeReload(identityOf(account)?.loggedIn ? t('Logged in to "{0}".', account.name) : t('Logged out of "{0}".', account.name));
      }
    }
  }, 5000);
}

// Prefixes `command` with variable assignments in the syntax of the default terminal shell.
// A null value unsets the variable.
function withEnv(env, command) {
  const shell = path.basename(vscode.env.shell || '').toLowerCase();
  const entries = Object.entries(env);
  if (!entries.length) return command;
  if (/^(pwsh|powershell)/.test(shell)) {
    const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
    return entries.map(([k, v]) => v == null ? `Remove-Item Env:${k} -ErrorAction Ignore; ` : `$env:${k}=${q(v)}; `).join('') + command;
  }
  if (/^cmd/.test(shell)) {
    return entries.map(([k, v]) => `set "${k}=${v ?? ''}" && `).join('') + command;
  }
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  entries.sort(([, a], [, b]) => (a == null ? 0 : 1) - (b == null ? 0 : 1)); // env wants -u first
  return 'env ' + entries.map(([k, v]) => v == null ? `-u ${k} ` : `${k}=${q(v)} `).join('') + command;
}

async function logout(a) {
  const ok = t('Log out');
  if (await vscode.window.showWarningMessage(t('Log out of "{0}"?', a.name), { modal: true }, ok) !== ok) return;
  // Same CLI as loginCommand, so it works with whatever path the user configured.
  loginTerminal(a, cfg('loginCommand').replace(/auth\s+login\b/, 'auth logout'), t('Claude logout: {0}', a.name));
}

// ───────────────────────── commands ─────────────────────────

async function cmdSwitch() {
  const cur = selectedAccount();
  refreshAllIdentities().catch(() => null);
  const items = shownAccounts().map((a) => accountItem(a));
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
  items.push({
    label: `${isFullAuto() ? '$(pass-filled)' : '$(circle-large-outline)'} ${t('Full auto')}`,
    description: isFullAuto() ? t('on · Claude switches accounts and goes on by itself') : t('off · let Claude switch accounts and go on by itself'),
    action: 'claudeAccounts.fullAuto',
  });
  items.push({ label: '$(graph) ' + t('Token usage'), action: 'claudeAccounts.showUsage' });
  items.push({ label: '$(add) ' + t('Add account...'), action: 'claudeAccounts.add' });
  items.push({ label: '$(ellipsis) ' + t('More...'), description: t('shared history, repository default, artifacts, settings'), more: true });

  const r = await pick(items, t('Current account: {0}', cur.name));
  if (!r) return;
  if (r.button) return runAccountAction(r.button.action, r.item.account);
  if (r.item.more) return cmdMore();
  if (r.item.action) return vscode.commands.executeCommand(r.item.action);
  if (isGpt(r.item.account)) return cmdClickAccount(GPT_ID);
  if (identityOf(r.item.account)?.loggedIn === false) return loginTerminal(r.item.account);
  if (r.item.account.id === cur.id) return;
  await selectAccount(r.item.account);
}

async function cmdMore() {
  // "..." = opens another list or dialog; a toggle shows its state; the rest acts right away.
  const sep = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator });
  const shared = !!cfg('shareHistory');
  const items = [
    sep(t('Accounts')),
    { label: '$(gear) ' + t('Manage accounts...'), action: 'claudeAccounts.manage' },
    {
      label: (shared ? '$(pass-filled) ' : '$(circle-large-outline) ') + t('Shared history'),
      description: shared ? t('on · click to turn off') : t('off · click to turn on'),
      action: 'claudeAccounts.toggleHistorySharing',
    },
  ];
  if (currentRepo) {
    const d = resolveDefault();
    items.push(sep(t('This repository')), {
      label: '$(pin) ' + t('Default account...'),
      description: !d ? t('none') : d.source === 'rule' ? t('{0}, by rule {1}', d.account.name, d.pattern) : d.account.name,
      action: 'claudeAccounts.setRepoDefault',
    });
  }
  items.push(
    sep(t('Tools')),
    { label: '$(preview) ' + t('Artifacts (local preview)'), action: 'claudeAccounts.showArtifacts' },
    { label: '$(settings) ' + t('Settings'), settings: true },
    { label: '$(output) ' + t('Show logs'), action: 'claudeAccounts.showLogs' },
  );
  const r = await vscode.window.showQuickPick(items, { placeHolder: t('More') });
  if (!r) return;
  if (r.settings) return vscode.commands.executeCommand('workbench.action.openSettings', '@ext:wheatlay.switchboard-for-claude-code');
  return vscode.commands.executeCommand(r.action);
}

async function cmdSwitchToPrevious() {
  const prev = findAccount(store().get(K_PREVIOUS));
  if (!prev || prev.id === selectedAccount().id) {
    return vscode.window.showInformationMessage(t('There is no previous account in this window yet.'));
  }
  await selectAccount(prev);
}

async function cmdAdd() {
  const name = await vscode.window.showInputBox({
    prompt: t('Account name (e.g. Work, Personal)'),
    validateInput: (v) => (v.trim() ? null : t('Enter a name')),
  });
  if (!name) return;
  const mode = await pickMode();
  if (!mode) return;

  const recs = getRecords();
  const base = slugify(name);
  let id = base;
  for (let i = 2; recs.some((a) => a.id === id); i++) id = `${base}-${i}`;
  const dir = path.join(accountsRoot(), id);
  fs.mkdirSync(dir, { recursive: true });

  let summary = mode === 'shared' ? describe(linkSharedItems(dir)) : '';
  if (mode === 'shared') syncMcpServers(dir);
  allowConfigDirWrites(dir);
  if (historyItems().length) { linkHistory(dir, id); summary += ' ' + t('History shared with the other accounts.'); }
  await saveRecords([...recs, { id, dir, mode }]);
  const used = new Set(allAccounts().map((a) => a.color).filter(Boolean));
  await updateMeta(id, { name: name.trim(), color: COLORS.find((c) => !used.has(c)) });
  updateStatus();

  const account = findAccount(id);
  const loginBtn = t('Log in');
  const sharedBtn = t('Switch to shared profile');
  if (mode === 'isolated') summary += ' ' + t('It does not use CLAUDE.md, agents, skills or settings from ~/.claude.');
  const res = await vscode.window.showInformationMessage(
    t('Account "{0}" created at {1}.{2} Log in now?', account.name, dir, summary),
    loginBtn,
    ...(mode === 'isolated' ? [sharedBtn] : []),
    t('Later')
  );
  if (res === sharedBtn) { await toShared(account); return; }
  if (res === loginBtn) loginTerminal(account);
}

async function cmdManage() {
  const r = await pick(shownAccounts().map((a) => accountItem(a, { buttons: false })), t('Which account?'));
  if (r) await manageAccount(r.item.account);
}

async function manageAccount(a) {
  const loggedOut = identityOf(a)?.loggedIn === false;
  const sep = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator });
  if (isGpt(a)) {
    const act = await vscode.window.showQuickPick([
      { label: '$(edit) ' + t('Rename'), run: () => rename(a) },
      { label: '$(symbol-color) ' + t('Color, icon or image'), run: () => cmdAppearance(a) },
      sep(t('Login')),
      { label: '$(sign-in) ' + (loggedOut ? t('Log in') : t('Log in again')), run: () => codexLogin() },
      ...(loggedOut ? [] : [{ label: '$(sign-out) ' + t('Log out'), run: () => codexLogin('logout') }]),
      sep(t('Configuration')),
      { label: '$(folder-opened) ' + t('Open account folder'), run: () => vscode.env.openExternal(vscode.Uri.file(a.dir)) },
      { label: '$(eye-closed) ' + t('Hide GPT'), description: t('turn it back on in Settings'), run: () => vscode.workspace.getConfiguration('claudeAccounts').update('showGpt', false, vscode.ConfigurationTarget.Global) },
    ], { placeHolder: `${a.name} · ${modeLabel(a.mode)}` });
    if (act) await act.run();
    return;
  }
  const own = a.id !== DEFAULT_ID;
  const actions = [
    { label: '$(edit) ' + t('Rename'), run: () => rename(a) },
    { label: '$(symbol-color) ' + t('Color, icon or image'), run: () => cmdAppearance(a) },
    sep(t('Login')),
    { label: '$(sign-in) ' + (loggedOut ? t('Log in') : t('Log in again')), description: !loggedOut && loginEnds(a) ? t('by {0}', notices.fmtDay(loginEnds(a).by)) : '', run: () => loginTerminal(a) },
    ...(loggedOut ? [] : [{ label: '$(sign-out) ' + t('Log out'), run: () => logout(a) }]),
    sep(t('Configuration')),
    { label: '$(symbol-variable) ' + t('Environment variables'), run: () => cmdEditEnv(a) },
    { label: '$(folder-opened) ' + t('Open account folder'), run: () => vscode.env.openExternal(vscode.Uri.file(configDirOf(a))) },
  ];
  if (own) {
    actions.push(a.mode === 'shared'
      ? { label: '$(lock) ' + t('Switch to isolated profile'), description: t('own copy of settings, skills...'), run: () => toIsolated(a) }
      : { label: '$(link) ' + t('Switch to shared profile'), description: t('use settings, skills... from ~/.claude'), run: () => toShared(a) });
    if (a.mode === 'shared' || historyItems().length) {
      actions.push({ label: '$(sync) ' + t('Repair links'), description: t('when something shared is missing on this account'), run: () => relink(a) });
    }
    actions.push(sep(''), { label: '$(trash) ' + t('Remove account'), run: () => remove(a) });
  }
  const act = await vscode.window.showQuickPick(actions, { placeHolder: `${a.name} · ${modeLabel(a.mode)}` });
  if (act) await act.run();
}

// Full auto: everything needed for Claude to watch the limits, change accounts and go on without the user.
const FULL_AUTO = { claudeTools: 'auto', autoSwitchOnLimit: true, 'experimental.autoContinue': true };
const FULL_AUTO_NEEDS = { planLimits: true, continueAcrossAccounts: true, remindOnLimitReset: true, reloadBehavior: 'always' };
const isFullAuto = () => !!cfg('shareHistory') && Object.entries({ ...FULL_AUTO, ...FULL_AUTO_NEEDS }).every(([k, v]) => cfg(k) === v);
let settingFullAuto = false; // this window reloads anyway: no separate question about the tools

async function cmdFullAuto() {
  const set = async (values) => {
    const c = vscode.workspace.getConfiguration('claudeAccounts');
    for (const [k, v] of Object.entries(values)) if (cfg(k) !== v) await c.update(k, v, vscode.ConfigurationTarget.Global);
  };
  if (isFullAuto()) {
    const off = t('Turn off');
    const ok = await vscode.window.showWarningMessage(t('Turn off full auto?'), {
      modal: true, detail: t('Claude no longer switches accounts, and nothing is typed for you. Notices about limits stay on. History stays shared.'),
    }, off);
    if (ok !== off) return;
    await set({ claudeTools: 'off', autoSwitchOnLimit: false, 'experimental.autoContinue': false });
    vscode.window.setStatusBarMessage(t('$(check) Full auto is off'), 5e3);
    return;
  }
  const on = t('Turn on and reload');
  const share = !cfg('shareHistory');
  const ok = await vscode.window.showWarningMessage(t('Turn on full auto?'), {
    modal: true,
    detail: [
      t('Claude sees the limits of all your accounts, switches between them without asking, and goes on where it stopped.'),
      process.platform === 'win32'
        ? t('Messages go to Claude Code in the background. Only when that does not work, and you are idle, this window comes to the front and they are typed; a window that pops up at that moment could receive the keys.')
        : t('Going on by itself works on Windows only; here the message waits in the input box.'),
      t('Conversations are sent with whichever account is in use.'),
      share ? t('History is not shared yet: the history of all accounts is merged into ~/.claude. Nothing is deleted. Close the Claude Code panel in other windows first.') : '',
    ].filter(Boolean).join('\n\n'),
  }, on);
  if (ok !== on) return;
  settingFullAuto = true;
  try {
    await set({ ...FULL_AUTO_NEEDS, ...FULL_AUTO });
    const extra = share ? await shareHistoryNow() : '';
    await maybeReload(t('Full auto is on.') + (extra ? ' ' + extra : ''));
  } finally { setTimeout(() => { settingFullAuto = false; }, 2000); }
}

async function saveRecordPatch(id, patch) {
  await saveRecords(getRecords().map((x) => (x.id === id ? { ...x, ...patch } : x)));
  updateStatus();
}

async function toIsolated(a) {
  const copied = unlinkSharedItems(a.dir);
  await saveRecordPatch(a.id, { mode: 'isolated' });
  const extra = copied.length ? ' ' + t('Independent copies created: {0}.', copied.join(', ')) : '';
  vscode.window.showInformationMessage(t('"{0}" now uses an isolated profile.', a.name) + extra);
}

async function toShared(a) {
  const switchBtn = t('Switch');
  const ok = await vscode.window.showWarningMessage(
    t('Switch "{0}" to a shared profile?', a.name),
    { modal: true, detail: t('Items this account has its own version of that are in the shared list will be renamed to .bak and replaced by links to ~/.claude.') },
    switchBtn
  );
  if (ok !== switchBtn) return;
  const r = linkSharedItems(a.dir, { replaceLocal: true });
  syncMcpServers(a.dir);
  await saveRecordPatch(a.id, { mode: 'shared' });
  vscode.window.showInformationMessage(t('"{0}" now uses a shared profile.', a.name) + describe(r));
}

async function relink(a) {
  let msg = '';
  if (a.mode === 'shared') { msg += describe(linkSharedItems(a.dir, { replaceLocal: true, mergeDirs: true, tag: a.id })); syncMcpServers(a.dir); }
  if (historyItems().length) msg += describe(linkHistory(a.dir, a.id));
  vscode.window.showInformationMessage(t('Items relinked in "{0}".', a.name) + msg);
}

async function rename(a) {
  const name = await vscode.window.showInputBox({
    prompt: t('New name'),
    value: a.name,
    validateInput: (v) => (v.trim() ? null : t('Enter a name')),
  });
  if (!name) return;
  await updateMeta(a.id, { name: name.trim() });
  updateStatus();
}

async function cmdAppearance(a) {
  const choice = await vscode.window.showQuickPick(
    [
      { label: '$(symbol-color) ' + t('Color...'), id: 'color' },
      { label: '$(smiley) ' + t('Icon or emoji...'), id: 'icon' },
      { label: '$(file-media) ' + t('Image...'), id: 'image', detail: t('Shown in the account picker. The status bar only supports icons.') },
      ...(a.avatar ? [{ label: '$(close) ' + t('Remove image'), id: 'noimage' }] : []),
    ],
    { placeHolder: t('Appearance of "{0}"', a.name) }
  );
  if (!choice) return;

  if (choice.id === 'color') {
    const names = {
      orange: t('Orange'), green: t('Green'), blue: t('Blue'), purple: t('Purple'),
      pink: t('Pink'), yellow: t('Yellow'), teal: t('Teal'), red: t('Red'),
    };
    const c = await vscode.window.showQuickPick(
      [
        ...COLORS.map((col) => ({ label: names[col], color: col, iconPath: new vscode.ThemeIcon('circle-filled', themeColor(col)) })),
        { label: t('No color'), color: undefined, iconPath: new vscode.ThemeIcon('circle-outline') },
      ],
      { placeHolder: t('Color of "{0}"', a.name) }
    );
    if (c) await updateMeta(a.id, { color: c.color });
  } else if (choice.id === 'icon') {
    const i = await vscode.window.showQuickPick(
      [
        ...ICONS.map((ic) => ({ label: `$(${ic}) ${ic}`, icon: ic })),
        { label: '$(smiley) ' + t('Emoji...'), icon: '__emoji__' },
      ],
      { placeHolder: t('Icon of "{0}"', a.name) }
    );
    if (!i) return;
    let icon = i.icon;
    if (icon === '__emoji__') {
      icon = await vscode.window.showInputBox({
        prompt: t('Type or paste one emoji'),
        validateInput: (v) => (v.trim() && [...v.trim()].length <= 4 && !/[a-z0-9]/i.test(v) ? null : t('Enter a single emoji')),
      });
      if (!icon) return;
      icon = icon.trim();
    }
    await updateMeta(a.id, { icon });
  } else if (choice.id === 'image') {
    const files = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { [t('Images')]: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] },
    });
    if (!files?.length) return;
    const src = files[0].fsPath;
    if (fs.statSync(src).size > 2 * 1024 * 1024) return vscode.window.showWarningMessage(t('Choose an image smaller than 2 MB.'));
    const fileName = `${a.id}-${Date.now()}${path.extname(src).toLowerCase()}`;
    fs.mkdirSync(storageDir('avatars'), { recursive: true });
    fs.copyFileSync(src, storageDir('avatars', fileName));
    if (a.avatar) fs.rmSync(storageDir('avatars', a.avatar), { force: true });
    await ctx.globalState.update(K_AVATARS, { ...getAvatars(), [a.id]: fileName });
  } else if (choice.id === 'noimage') {
    fs.rmSync(storageDir('avatars', a.avatar), { force: true });
    const m = { ...getAvatars() };
    delete m[a.id];
    await ctx.globalState.update(K_AVATARS, m);
  }
  updateStatus();
}

async function cmdEditEnv(a) {
  for (;;) {
    const env = { ...(getEnvMap()[a.id] || {}) };
    const items = Object.entries(env).map(([k, v]) => ({ label: k, description: /KEY|TOKEN|SECRET|PASSWORD|AUTH/i.test(k) ? '••••••••' : v, key: k }));
    items.push({ label: '$(add) ' + t('Add variable...'), key: null });
    const p = await vscode.window.showQuickPick(items, {
      placeHolder: t('Environment variables of "{0}" (kept on this machine only)', a.name),
    });
    if (!p) break;
    const input = await vscode.window.showInputBox({
      prompt: p.key ? t('Edit as NAME=value. Leave empty to remove {0}.', p.key) : t('Enter NAME=value'),
      value: p.key ? `${p.key}=${env[p.key]}` : '',
      validateInput: (v) => {
        if (!v.trim()) return p.key ? null : t('Enter NAME=value');
        const m = v.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
        if (!m) return t('Enter NAME=value');
        if (m[1] === 'CLAUDE_CONFIG_DIR') return t('CLAUDE_CONFIG_DIR is managed by the account itself.');
        return null;
      },
    });
    if (input === undefined) continue;
    if (p.key) delete env[p.key];
    const m = input.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
    if (m) env[m[1]] = m[2];
    await ctx.globalState.update(K_ENV, { ...getEnvMap(), [a.id]: env });
    if (selectedAccount().id === a.id) {
      applyEnv(findAccount(a.id));
      await maybeReload(t('Environment variables of "{0}" updated.', a.name));
      break;
    }
  }
}

async function remove(a) {
  const keepBtn = t('Remove (keep folder)');
  const deleteBtn = t('Remove and delete folder');
  const choice = await vscode.window.showWarningMessage(
    t('Remove account "{0}"?', a.name),
    { modal: true, detail: t('Folder: {0}\n~/.claude is never deleted; shared links are undone before anything is deleted.', a.dir) },
    keepBtn,
    deleteBtn
  );
  if (!choice) return;
  const wasCurrent = selectedAccount().id === a.id;
  await forgetAccount(a);
  if (choice === deleteBtn) removeAccountDir(a.dir);
  updateStatus();
  if (wasCurrent) await selectAccount(defaultAccount(), t('previous account removed'));
}

// An account whose folder was deleted outside Switchboard is dropped at start. Only when the
// parent folder still exists, so an unplugged drive or unmounted share does not lose accounts.
async function forgetDeletedAccounts() {
  const gone = getAccounts().filter((a) => a.dir && !fs.existsSync(a.dir) && fs.existsSync(path.dirname(a.dir)));
  if (!gone.length) return;
  // Records first, in one synchronous call, so the selection falls back before applyEnv runs.
  const ids = new Set(gone.map((a) => a.id));
  const saved = saveRecords(getRecords().filter((x) => !ids.has(x.id)));
  for (const a of gone) {
    await forgetAccount(a);
    log.info(`Account "${a.name}" removed: its folder ${a.dir} no longer exists`);
  }
  await saved;
}

async function forgetAccount(a) {
  await saveRecords(getRecords().filter((x) => x.id !== a.id));
  const map = { ...getRepoDefaults() };
  for (const k of Object.keys(map)) if (map[k] === a.id) delete map[k];
  await saveRepoDefaults(map);
  // Drop everything stored for this id so a new account with the same name starts clean.
  const envMap = { ...getEnvMap() };
  delete envMap[a.id];
  await ctx.globalState.update(K_ENV, envMap);
  const meta = { ...getMeta() };
  delete meta[a.id];
  await ctx.globalState.update(K_META, meta);
  if (a.avatar) fs.rmSync(storageDir('avatars', a.avatar), { force: true });
  const avatars = { ...getAvatars() };
  delete avatars[a.id];
  await ctx.globalState.update(K_AVATARS, avatars);
}

// Last value set by the toggle command. A change made in Settings is undone and sent through the command, so history
// is always merged or unlinked instead of silently relinked. Only the focused window reacts; the others just follow.
let expectedShareHistory;
async function setShareHistory(v) {
  expectedShareHistory = v;
  await vscode.workspace.getConfiguration('claudeAccounts').update('shareHistory', v, vscode.ConfigurationTarget.Global);
}
function onShareHistoryChanged() {
  const now = !!cfg('shareHistory');
  if (now === expectedShareHistory) return;
  if (!vscode.window.state.focused) { expectedShareHistory = now; return; }
  setShareHistory(!now).then(cmdToggleHistory).catch(() => null);
}

// Turns sharing on and merges what each account has. Returns a summary.
async function shareHistoryNow() {
  await setShareHistory(true);
  const accounts = getAccounts();
  const total = { merged: 0, conflicts: [], skipped: [] };
  for (const a of accounts) {
    const r = linkHistory(a.dir, a.id);
    total.merged += r.merged;
    total.conflicts.push(...r.conflicts);
    total.skipped.push(...r.skipped.map((x) => `${a.name}: ${x}`));
  }
  return [
    t('History shared across {0} accounts.', accounts.length + 1),
    total.merged ? t('{0} items merged.', total.merged) : '',
    total.conflicts.length ? t('Conflicts: {0}.', total.conflicts.join(', ')) : '',
    total.skipped.length ? t('Skipped: {0}.', total.skipped.join('; ')) : '',
  ].filter(Boolean).join(' ');
}

async function cmdToggleHistory() {
  const enabled = !!cfg('shareHistory');
  const accounts = getAccounts();
  const items = cfg('historyItems') || [];

  if (!enabled) {
    const shareBtn = t('Share');
    const ok = await vscode.window.showWarningMessage(
      t('Share history across all accounts?'),
      {
        modal: true,
        detail: t('Every account will see the same conversations, and Claude the same memory of your projects. What each account already has is merged into ~/.claude; nothing is deleted (conflicting files are kept as .conflict-<account>).\n\nClose the Claude Code panel in other windows before continuing.'),
      },
      shareBtn
    );
    if (ok !== shareBtn) return;
    return maybeReload(await shareHistoryNow());
  }

  const copyBtn = t('Copy current history');
  const emptyBtn = t('Start empty');
  const choice = await vscode.window.showWarningMessage(
    t('Stop sharing history?'),
    { modal: true, detail: t('~/.claude keeps all current history. The other accounts can get a copy of it or start empty.') },
    copyBtn,
    emptyBtn
  );
  if (!choice) return;
  for (const a of accounts) unlinkItems(a.dir, items, { copy: choice === copyBtn });
  await setShareHistory(false);
  return maybeReload(t('History is no longer shared.'));
}

async function cmdSetRepoDefault() {
  currentRepo = currentRepo || (await detectRepo());
  if (!currentRepo) return vscode.window.showWarningMessage(t('Open a folder to set a default account.'));
  const items = allAccounts().map((a) => accountItem(a, { markCurrent: false, buttons: false }));
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
  if (getRepoDefaults()[currentRepo.key]) items.push({ label: '$(pinned-dirty) ' + t('No default for this repository'), run: cmdClearRepoDefault });
  items.push({ label: '$(list-filter) ' + t('Rule for several repositories...'), description: t('by folder or git organization'), run: cmdAddRule });
  const r = await pick(items, t('Default account for {0}', currentRepo.label));
  if (!r) return;
  if (r.item.run) return r.item.run();
  const acc = r.item.account;
  const map = { ...getRepoDefaults(), [currentRepo.key]: acc.id };
  await saveRepoDefaults(map);
  await ctx.workspaceState.update(K_LAST_APPLIED, acc.id);
  updateStatus();
  if (selectedAccount().id !== acc.id) await selectAccount(acc, t('repository default'));
  else vscode.window.setStatusBarMessage(t('"{0}" is now the default account for this repository.', acc.name), 10e3);
}

async function cmdClearRepoDefault() {
  currentRepo = currentRepo || (await detectRepo());
  if (!currentRepo) return;
  const map = { ...getRepoDefaults() };
  delete map[currentRepo.key];
  await saveRepoDefaults(map);
  await ctx.workspaceState.update(K_LAST_APPLIED, undefined);
  updateStatus();
  vscode.window.setStatusBarMessage(t('Default account for this repository removed.'), 10e3);
}

async function cmdAddRule() {
  currentRepo = currentRepo || (await detectRepo());
  const folder = folderPath();
  if (!folder) return vscode.window.showWarningMessage(t('Open a folder to set a default account.'));
  const home = os.homedir();
  const tilde = (p) => (p.startsWith(home) ? '~' + p.slice(home.length) : p).replace(/\\/g, '/');
  const options = [];
  if (currentRepo?.remote) {
    const parts = normalizeRemote(currentRepo.remote).split('/');
    if (parts.length >= 3) {
      const org = parts.slice(0, -1).join('/');
      options.push({ label: t('Every repository of {0}', org), detail: org, pattern: org });
    }
  }
  const parent = path.dirname(currentRepo?.root || folder);
  options.push({ label: t('Every folder under {0}', tilde(parent)), detail: tilde(parent), pattern: tilde(parent) });
  options.push({ label: '$(edit) ' + t('Custom pattern...'), pattern: null });

  const o = await vscode.window.showQuickPick(options, { placeHolder: t('Which repositories should this rule cover?') });
  if (!o) return;
  let pattern = o.pattern;
  if (!pattern) {
    pattern = await vscode.window.showInputBox({
      prompt: t('Folder pattern (e.g. ~/work/**) or remote pattern (e.g. github.com/my-company/*)'),
      validateInput: (v) => (v.trim() ? null : t('Enter a pattern')),
    });
    if (!pattern) return;
    pattern = pattern.trim();
  }
  const r = await pick(allAccounts().map((a) => accountItem(a, { markCurrent: false, buttons: false })), t('Account for {0}', pattern));
  if (!r) return;
  const rules = [...(cfg('rules') || []).filter((x) => x?.pattern !== pattern), { pattern, account: r.item.account.id }];
  await vscode.workspace.getConfiguration('claudeAccounts').update('rules', rules, vscode.ConfigurationTarget.Global);
  await ctx.workspaceState.update(K_LAST_APPLIED, undefined);
  const editBtn = t('Edit rules');
  vscode.window.showInformationMessage(
    t('Rule added: {0} → {1}. A repository default set for a specific repository still wins.', pattern, r.item.account.name),
    editBtn
  ).then((b) => b === editBtn && vscode.commands.executeCommand('workbench.action.openSettings', 'claudeAccounts.rules'));
  await autoApply();
  updateStatus();
}

async function cmdShowUsage() {
  const shared = !!cfg('shareHistory');
  const targets = shared ? [selectedAccount()] : allAccounts();
  // The picker opens right away and fills in when the logs are read.
  const qp = vscode.window.createQuickPick();
  qp.placeholder = t('Reading local session logs...');
  qp.busy = true;
  qp.onDidHide(() => qp.dispose());
  qp.show();
  const gpt = gptAccount();
  const results = await Promise.all([...targets, gpt].filter(Boolean).map(async (a) => ({ a, u: await computeUsage(a).catch(() => null) })));
  const usd = (s) => '$' + s.cost.toFixed(2) + (s.unpriced ? '+' : '');
  const items = results.flatMap(({ a, u }) => {
    const head = shared && !gpt ? [] : [{ label: shared && !isGpt(a) ? t('Claude, all accounts') : a.name, kind: vscode.QuickPickItemKind.Separator }];
    if (!u || !firstDay(u.days)) return [...head, { label: t('no data') }];
    const since = firstDay(u.days).split('-').reverse().join('.');
    const periods = [[t('Today'), daysAgo(0)], [t('7 days'), daysAgo(6)], [t('30 days'), daysAgo(29)], [t('Since {0}', since), '']];
    return [...head, ...periods.map(([label, from]) => {
      const s = sumDays(u.days, from);
      return { label, description: s.unpriced && !s.cost ? t('{0} tokens', formatTokens(totalTokens(s.totals))) : t('{0} tokens · ≈ {1} at API prices', formatTokens(totalTokens(s.totals)), usd(s)) };
    })];
  });
  qp.items = items;
  qp.busy = false;
  qp.placeholder = shared && !gpt
    ? t('All accounts together (history is shared), on this machine')
    : t('Tokens used on this machine');
}

// Finds account folders that are not registered (e.g. created by an earlier install).
function findUnregisteredDirs() {
  const root = accountsRoot();
  if (!fs.existsSync(root)) return [];
  const known = getRecords();
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => path.join(root, e.name))
    .filter((d) => !known.some((a) => samePath(a.dir, d)));
}

async function cmdImport({ prompt = false } = {}) {
  const found = findUnregisteredDirs();
  if (!found.length) {
    if (!prompt) vscode.window.showInformationMessage(t('No unregistered account folders found in {0}.', accountsRoot()));
    return;
  }
  if (prompt) {
    const importBtn = t('Import');
    const res = await vscode.window.showInformationMessage(
      t('Found {0} account folder(s) in {1} that are not registered. Import them?', found.length, accountsRoot()),
      importBtn,
      t('Not now')
    );
    if (res !== importBtn) return;
  }
  const src = homeClaudeDir();
  const taken = new Set([DEFAULT_ID, ...getRecords().map((r) => r.id)]);
  const imported = found.map((d) => {
    const base = path.basename(d);
    let id = base;
    for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
    taken.add(id);
    const shared = (cfg('sharedItems') || []).some((i) => isLinkedTo(path.join(d, i), path.join(src, i)));
    return { id, dir: d, mode: shared ? 'shared' : 'isolated' };
  });
  await saveRecords([...getRecords(), ...imported]);
  updateStatus();
  const names = imported.map((a) => findAccount(a.id).name).join(', ');
  vscode.window.showInformationMessage(t('Imported: {0}. Use "Manage accounts" to rename them.', names));
}

// Claude Code only treats its writes to ~/.claude (plans, memory) as its own; under another
// CLAUDE_CONFIG_DIR it asks for permission every time. Allow them in the account's settings.json
// (for a shared account that is the shared file, which then holds the rules of every shared account).
// Absolute paths in rules start with //, e.g. //C:/Users/x (a form confirmed to work on Windows).
// Rules earlier versions left behind: Write(...), which Claude Code ignores and warns about, next to the
// same Edit(...), and rules of account folders that no longer exist. Only for folders in the accounts root.
function uselessRule(rule, all) {
  const m = /^(Write|Edit)\(\/\/(.+)\/(plans\/\*\*|projects\/\*\/memory\/\*\*)\)$/.exec(String(rule));
  if (!m) return false;
  const dir = process.platform === 'win32' ? m[2] : '/' + m[2];
  if (!samePath(path.dirname(dir), accountsRoot())) return false;
  if (m[1] === 'Write' && all.includes(`Edit${rule.slice(5)}`)) return true;
  return !dir.includes('*') && fs.existsSync(accountsRoot()) && !fs.existsSync(dir);
}

function allowConfigDirWrites(dir) {
  const f = path.join(dir, 'settings.json');
  let j = {};
  try {
    j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (e.code !== 'ENOENT') { log.warn(`Not adding plan/memory permissions to ${f}: ${e.message}`); return; }
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return;
  const p = dir.split(path.sep).join('/').replace(/\/+$/, '').replace(/^\/+/, '');
  const rules = ['plans/**', 'projects/*/memory/**'].map((s) => `Edit(//${p}/${s})`); // Edit rules cover every file-writing tool
  j.permissions = j.permissions && typeof j.permissions === 'object' ? j.permissions : {};
  const allow = Array.isArray(j.permissions.allow) ? j.permissions.allow : [];
  const add = rules.filter((r) => !allow.includes(r));
  const all = [...allow, ...add];
  const keep = all.filter((r) => !uselessRule(r, all));
  if (!add.length && keep.length === allow.length) return;
  j.permissions.allow = keep;
  try {
    writeAtomic(f, JSON.stringify(j, null, 2) + '\n');
    if (add.length) log.info(`Allowed plan/memory writes in ${f}: ${add.join(', ')}`);
    if (keep.length < all.length) log.info(`Removed ${all.length - keep.length} rule(s) without effect from ${f}`);
  } catch (e) {
    log.warn(`Cannot write ${f}: ${e.message}`);
  }
}

// A skill, agent or command made on a shared account while ~/.claude has no such folder yet lands in the
// account's own folder, where no other account sees it. Moved to ~/.claude and linked. Not plugins: their
// files hold paths into the account's folder.
function adoptNewItems() {
  for (const a of getAccounts()) {
    if (a.mode !== 'shared' || !a.dir) continue;
    const own = configItems().filter((i) => {
      if (i === 'plugins' || fs.existsSync(path.join(homeClaudeDir(), i))) return false;
      try { return !fs.lstatSync(path.join(a.dir, i)).isSymbolicLink(); } catch { return false; }
    });
    for (const i of own) {
      try {
        log.info(`${i} of ${a.name} moved to ~/.claude, for every shared account:${describe(linkItems(a.dir, [i], { merge: true, tag: a.id }))}`);
      } catch (e) { log.warn(`Could not share ${i} of ${a.name}: ${e.message}`); }
    }
  }
}

async function checkSharedHealth() {
  adoptNewItems();
  const cur = selectedAccount();
  // Items that appeared in ~/.claude after the account was set up (e.g. agents): the account has
  // nothing there, so linking loses nothing and needs no question.
  const absent = (i) => { try { fs.lstatSync(path.join(cur.dir, i)); return false; } catch { return true; } };
  const missing = brokenShares(cur).filter(absent);
  if (missing.length) {
    const r = linkItems(cur.dir, missing, { merge: true, tag: cur.id });
    log.info(`Linked items new in ~/.claude for ${cur.name}:${describe(r)}`);
  }
  // A shared file that a program saved atomically (write temp + rename) is now a plain file instead of
  // the link. Claude Code does this to settings.json. Repair it quietly: identical content is just
  // relinked; a newer edit made through the account becomes the shared version (old one backed up).
  const src = homeClaudeDir();
  for (const i of brokenShares(cur)) {
    const d = path.join(cur.dir, i);
    const s = path.join(src, i);
    try {
      const st = fs.lstatSync(d);
      if (!st.isFile() || !fs.statSync(s).isFile()) continue;
      if (historyItems().includes(i)) { // both may have new lines: keep all of them
        log.info(`Repaired rewritten link ${i} for ${cur.name}:${describe(linkItems(cur.dir, [i], { merge: true, tag: cur.id }))}`);
        continue;
      }
      const same = fs.readFileSync(d).equals(fs.readFileSync(s));
      if (!same) {
        if (st.mtimeMs <= fs.statSync(s).mtimeMs) continue; // ~/.claude is newer: ask the user
        fs.copyFileSync(s, `${s}.bak-${timestamp()}`);
        fs.copyFileSync(d, s);
      }
      fs.unlinkSync(d);
      const r = linkItems(cur.dir, [i], { tag: cur.id });
      log.info(`Repaired rewritten link ${i} for ${cur.name} (${same ? 'identical' : 'account edit kept, previous backed up'}):${describe(r)}`);
    } catch (e) {
      log.warn(`Could not repair ${i} for ${cur.name}: ${e.message}`);
    }
  }
  const broken = brokenShares(cur);
  if (!broken.length) return;
  const relinkBtn = t('Relink');
  const res = await vscode.window.showWarningMessage(
    t('Account "{0}" is not linked to these shared items: {1}. This happens when an item is created in ~/.claude later or gets rewritten over the link.', cur.name, broken.join(', ')),
    relinkBtn,
    t('Ignore')
  );
  if (res === relinkBtn) await relink(cur);
}

// ───────────────────────── activation ─────────────────────────

// A notification with a button that opens the log (VS Code already shows the extension's name under it).
async function withLogs(show, message) {
  const logs = t('Show logs');
  if ((await show(message, logs)) === logs) log.show();
}
function showError(e) {
  log.error(e?.stack || e);
  withLogs(vscode.window.showErrorMessage, t('Something went wrong: {0}', e?.message || e));
}

function reg(id, fn) {
  return vscode.commands.registerCommand(id, async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      showError(e);
    }
  });
}

// This fork has its own extension ID, so VS Code gives it empty storage. On first start copy
// what an earlier extension stored (accounts, names, colors, selection): the pre-rename fork first, then the original.
const ORIGINAL_IDS = ['wheatlay.claude-accounts-usage', 'kahuecosta.claude-code-multi-account'];
const K_MIGRATED = 'migratedFromOriginal';

function readOriginalState(dbPath) {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      for (const id of ORIGINAL_IDS) {
        const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(id);
        if (row) return JSON.parse(String(row.value));
      }
      return null;
    } finally {
      db.close();
    }
  } catch (e) {
    log.error('Cannot read the original extension state from', dbPath, e);
    return null;
  }
}

function migrateFromOriginal(context) {
  const copy = (memento, uri) => {
    if (!uri || memento.get(K_MIGRATED)) return;
    const old = readOriginalState(path.join(path.dirname(uri.fsPath), 'state.vscdb'));
    // Memento.update changes the in-memory value synchronously, so selectedAccount() sees it right away.
    for (const [k, v] of Object.entries(old || {})) if (memento.get(k) === undefined) memento.update(k, v);
    memento.update(K_MIGRATED, true);
  };
  copy(context.globalState, context.globalStorageUri);
  copy(context.workspaceState, context.storageUri);
  // Cached plan limits, so the status bar shows them right away.
  try {
    const to = path.join(context.globalStorageUri.fsPath, 'limits.json');
    const from = path.join(path.dirname(context.globalStorageUri.fsPath), ORIGINAL_IDS[0], 'limits.json');
    if (!fs.existsSync(to) && fs.existsSync(from)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
  } catch {}
}

async function activate(context) {
  ctx = context;
  expectedShareHistory = !!cfg('shareHistory');
  const claudeWasActive = !!vscode.extensions.getExtension('anthropic.claude-code')?.isActive;
  log = vscode.window.createOutputChannel('Switchboard for Claude Code', { log: true });
  context.subscriptions.push(log);
  log.info(`Activated, version ${context.extension.packageJSON.version}`);
  migrateFromOriginal(context);
  // Not awaited: globalState updates its memory at once, so a deleted account is gone before applyEnv below.
  forgetDeletedAccounts().catch((e) => log.warn(`Deleted accounts not cleaned up: ${e.message}`));
  for (const a of getAccounts()) if (a.mode === 'shared' && a.dir) syncMcpServers(a.dir);
  try { syncFolderTrust(); } catch (e) { log.warn(`Folder trust sync failed: ${e.message}`); }
  // First, synchronously: set the environment before the Claude Code extension starts the CLI.
  const drainedStart = avoidDrainedAtStartup();
  startTools();
  registerTools();
  applyEnv(selectedAccount());

  context.globalState.setKeysForSync([K_META, K_REPO_DEFAULTS]);
  statusItem = vscode.window.createStatusBarItem('claudeAccounts.status', vscode.StatusBarAlignment.Left, 100);
  statusItem.name = 'Switchboard for Claude Code';
  statusItem.command = 'claudeAccounts.switch';

  planItem = vscode.window.createStatusBarItem('claudeAccounts.plan', vscode.StatusBarAlignment.Left, 98);
  planItem.name = 'Claude: planned switch';
  planItem.command = 'claudeAccounts.cancelPlan';
  updatePlanItem();

  let lastFocusRefresh = 0;
  context.subscriptions.push(
    statusItem,
    planItem,
    reg('claudeAccounts.cancelPlan', cmdCancelPlan),
    reg('claudeAccounts.switch', cmdSwitch),
    reg('claudeAccounts.clickAccount', cmdClickAccount),
    reg('claudeAccounts.refreshLimits', () => refreshLimits({ force: true })),
    { dispose: () => { for (const i of [...accountItems.values(), ...limitItems.values(), ...sepItems.values()]) i.dispose(); } },
    reg('claudeAccounts.switchToPrevious', cmdSwitchToPrevious),
    reg('claudeAccounts.add', cmdAdd),
    reg('claudeAccounts.manage', cmdManage),
    reg('claudeAccounts.fullAuto', cmdFullAuto),
    reg('claudeAccounts.setRepoDefault', cmdSetRepoDefault),
    reg('claudeAccounts.clearRepoDefault', cmdClearRepoDefault),
    reg('claudeAccounts.addRule', cmdAddRule),
    reg('claudeAccounts.showUsage', cmdShowUsage),
    reg('claudeAccounts.testAutoContinue', cmdTestAutoContinue),
    reg('claudeAccounts.testScreenSaver', cmdTestScreenSaver),
    reg('claudeAccounts.showArtifacts', cmdShowArtifacts),
    reg('claudeAccounts.showLogs', () => log.show()),
    { dispose: () => { stopPreview(); stopTools(); } },
    reg('claudeAccounts.toggleHistorySharing', cmdToggleHistory),
    reg('claudeAccounts.importExisting', () => cmdImport()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeCode.environmentVariables') || e.affectsConfiguration('claudeAccounts')) updateStatus();
      if (e.affectsConfiguration('claudeAccounts.planLimits')) { renderAccountItems(); refreshLimits({ force: true }); }
      if (e.affectsConfiguration('claudeAccounts.claudeTools')) onToolsSetting().catch(showError);
      if (['autoContinue', 'keepCacheWarm'].some((k) => e.affectsConfiguration(`claudeAccounts.experimental.${k}`))) {
        if (toolsMode() === 'off' && !wakeOn()) stopTools(); else startTools();
        registerTools();
        if (!wakeOn()) waiters.releaseAll();
        applyEnv(selectedAccount());
      }
      if (e.affectsConfiguration('claudeAccounts.shareHistory')) onShareHistoryChanged();
      if (e.affectsConfiguration('claudeAccounts.showGpt')) { refreshAllIdentities().catch(() => null); refreshLimits(); watchCredentials(); }
      if (e.affectsConfiguration('claudeAccounts.gravatar')) refreshAllIdentities().catch(() => null);
      if (e.affectsConfiguration('claudeAccounts.artifactPreview') || e.affectsConfiguration('claudeAccounts.artifactPreviewPort')) {
        stopPreview().then(startPreview).catch(() => null);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(async () => {
      currentRepo = await detectRepo();
      updateStatus();
    }),
    vscode.window.tabGroups.onDidChangeTabs(onTabsChanged),
    vscode.window.onDidCloseTerminal((term) => {
      if (loginTerminals.delete(term)) {
        refreshAllIdentities().catch(() => null);
        refreshLimits({ force: true });
      }
    }),
    vscode.window.onDidChangeWindowState((s) => {
      if (s.focused && Date.now() - lastFocusRefresh > 60e3) {
        lastFocusRefresh = Date.now();
        refreshAllIdentities().catch(() => null);
      }
    })
  );

  try { await migrate(); } catch { /* keep going */ }
  if (drainedStart) {
    log.info(`Startup: ${drainedStart.from.name} has its usage limit used up; started on ${drainedStart.to.name} instead`);
    vscode.window.setStatusBarMessage(t('$(info) {0} is used up, started on {1}', drainedStart.from.name, drainedStart.to.name), 15e3);
  }
  updateStatus();
  currentRepo = await detectRepo();
  updateStatus();
  try {
    await autoApply();
    await startLimitWatcher(context);
    await refreshAllIdentities();
    logDiagnostics(claudeWasActive);
  } catch (e) {
    log.error('Startup:', e);
    showError(e);
  }
  const usageTimer = setTimeout(() => refreshCurrentUsage(), 3000);
  refreshLimits();
  watchCredentials();
  startPreview().catch(() => null);
  const limitsTimer = setInterval(() => { watchCredentials(); refreshLimits(); dropClosedReminder().catch(() => null); checkResetReminderDue(); forgetClosed(); runPlannedSwitch(); checkLogins().catch(() => null); }, 60e3); // also picks up new accounts
  const countdownTimer = setInterval(renderAccountItems, 30e3); // keeps reset countdowns current, no requests
  let readingTrees = false;
  const treesTimer = setInterval(async () => {
    if (readingTrees || !folderPath() || toolsMode() === 'off') return;
    readingTrees = true;
    try { await agents.refreshTrees(folderPath()); } catch (e) { log.warn('Agents\' copies of the repository:', e?.message || e); } finally { readingTrees = false; }
  }, 2 * 60e3);
  context.subscriptions.push({ dispose: () => clearInterval(treesTimer) });
  const awakeTimer = setInterval(updateAwake, 20e3);
  context.subscriptions.push({ dispose: () => { clearInterval(awakeTimer); if (awakeProc) awakeProc.kill(); } });
  context.subscriptions.push({ dispose: () => { clearTimeout(usageTimer); clearInterval(limitsTimer); clearInterval(countdownTimer); unwatchCredentials(); } });
  // Prompts wait for the user, so they must not hold activation (or the setup above) back.
  startupPrompts = runStartupPrompts(context);
}

let startupPrompts = Promise.resolve();

// After a switch: the text typed before it goes back into Claude Code (the same conversation with shared
// history, a new one otherwise) and to the clipboard. Pasted images can't be carried over.
async function restorePendingPrompt(context) {
  await context.globalState.update(K_PENDING_PROMPT, undefined); // left by versions before 2.5.18
  const s = context.workspaceState.get(K_SWITCHED);
  if (s) {
    await context.workspaceState.update(K_SWITCHED, undefined);
    const cur = selectedAccount();
    const d = limitsCache.get(cur.id)?.data || readSharedLimits()[configDirOf(cur)]?.entry?.data;
    if (s.to === cur.id && Date.now() - s.at < 5 * 60e3) {
      vscode.window.setStatusBarMessage(`$(check) ${notices.switched(cur.name, d ? project(d) : null, s.compacted)}`, 15e3);
    }
  }
  const p = context.workspaceState.get(K_PENDING_PROMPT);
  if (!p) return;
  await context.workspaceState.update(K_PENDING_PROMPT, undefined);
  if (Date.now() - p.at > 10 * 60e3 || !p.text?.trim()) return;
  // Automatic switch after a limit, same conversation available: carry on in it without waiting.
  if ((p.limit || p.note) && p.sessionId && cfg('shareHistory') && cfg('experimental.autoContinue') && process.platform === 'win32') {
    const name = selectedAccount().name;
    // Right after the switch the user is likely still around: a "continue" typed an hour later into
    // whatever they are doing then would be a surprise, so only wait a short while.
    const keepDraft = async () => {
      if (!p.draft) return;
      await vscode.env.clipboard.writeText(p.draft);
      vscode.window.setStatusBarMessage(t('$(clippy) The text you had typed is in the clipboard.'), 15e3);
    };
    if (wakeOn()) await vscode.commands.executeCommand('claude-vscode.editor.open', p.sessionId).then(undefined, () => null);
    const run = startAutoContinue(p.sessionId, { forMs: SWITCH_CONTINUE_FOR_MS, text: p.text, waitMs: 12e3 }, () => {
      vscode.window.setStatusBarMessage(t('$(play) {0}: conversation continued', name), 15e3);
      keepDraft();
    });
    // Usually it is sent within seconds: no question then.
    if (run.pending) await Promise.race([run.pending, sleep(40e3)]);
    if (run.sent) return;
    const go = t('Continue now');
    const pick = await vscode.window.showInformationMessage(
      p.note ? t('Claude moved from {0} to {1}. It continues once you are idle for {2}.', p.from, name, idleText(autoContinueIdleMs()))
        : t('{0} is used up, now on {1}. The conversation continues once you are idle for {2}.', p.from, name, idleText(autoContinueIdleMs())),
      go, t('Don\'t continue'));
    if (run.sent || (!run.pending && autoContinueRun !== run)) return; // already sent, given up or replaced
    if (pick === go) { await continueClicked(run, p.sessionId, p.text); return keepDraft(); }
    stopAutoContinue();
    return;
  }
  await openInClaudeCode(cfg('shareHistory') ? p.sessionId : undefined, p.text);
  // Status bar only: a notification here doubled up with Claude Code's own one when the
  // conversation was already open in a tab.
  vscode.window.setStatusBarMessage(
    t('$(clippy) Switched from "{0}". Your typed text is in the clipboard.', p.from), 15e3);
}

async function runStartupPrompts(context) {
  // Before any prompt: a notification left open would otherwise hold this back.
  for (const r of getRecords()) {
    if (!r.dir) continue;
    try {
      const done = unlinkItems(r.dir, NEVER_LINK); // a link from an earlier version becomes a real folder (with a copy)
      if (done.length) log.info(`Unlinked ${done.join(', ')} for ${r.id}: Claude Code cannot write through a link`);
    } catch (e) {
      log.warn(`Cannot unlink ${NEVER_LINK.join(', ')} for ${r.id}: ${e.message}`);
    }
    allowConfigDirWrites(r.dir);
  }
  try {
    await restorePendingPrompt(context);
    if (!getRecords().length && !context.globalState.get(K_IMPORT_PROMPTED)) {
      await context.globalState.update(K_IMPORT_PROMPTED, true);
      await cmdImport({ prompt: true });
    }
    await checkOverridingSetting();
    await checkSharedHealth();
  } catch (e) {
    showError(e);
  }
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
  _internals: {
    normalizeRemote, slugify, initials, linkSharedItems, unlinkSharedItems, linkHistory, unlinkItems,
    isLinkedTo, removeAccountDir, brokenShares, findUnregisteredDirs, resolveDefault, desiredEnv,
    startupDone: () => startupPrompts, fireResetReminder, checkLogins,
  },
};
