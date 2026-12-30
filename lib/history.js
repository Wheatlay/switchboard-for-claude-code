'use strict';
// Long-term token history: daily totals per model, kept in a small JSON file so the numbers
// survive Claude Code deleting old session logs. Plus an estimate of what it would cost on the API.
const fs = require('fs');
const path = require('path');
const { summarizeUsage, dayKey, emptyTotals, totalTokens } = require('./usage');
const { writeAtomic } = require('./files');

// API list prices in $ per million tokens (input, output, cache read). A cache write
// (5-minute) costs 1.25× input. First match by model id prefix wins.
const PRICES = [
  ['claude-fable-5', 10, 50, 0.25],
  ['claude-mythos-5', 10, 50, 0.25],
  ['claude-opus-5-5', 4, 20, 0.2],
  ['claude-opus-5', 5, 25, 0.5],
  ['claude-opus-4-5', 5, 25, 0.5],
  ['claude-opus-4-6', 5, 25, 0.5],
  ['claude-opus-4-7', 5, 25, 0.5],
  ['claude-opus-4-8', 5, 25, 0.5],
  ['claude-opus-4', 15, 75, 1.5],
  ['claude-sonnet-5', 2, 10, 0.2],
  ['claude-sonnet-4', 3, 15, 0.3],
  ['claude-haiku-5', 0.1, 0.5, 0.01],
  ['claude-haiku-4', 1, 5, 0.1],
  ['claude-3-5-haiku', 0.8, 4, 0.08],
];

// null when the model has no known price (e.g. "<synthetic>" entries).
function costOf(model, t) {
  const p = PRICES.find(([prefix]) => String(model).startsWith(prefix));
  if (!p) return null;
  const [, input, output, cacheRead] = p;
  return (t.input * input + t.cacheWrite * input * 1.25 + t.output * output + t.cacheRead * cacheRead) / 1e6;
}

function readHistory(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  try { return JSON.parse(raw) || {}; } catch {
    // Unreadable: keep it for a rescue instead of writing over it.
    try { fs.copyFileSync(file, `${file}.broken`); } catch { /* best effort */ }
    return {};
  }
}

// Per day and model the larger numbers: a day counted again after some of its logs were deleted
// comes out smaller, and must not replace the full count.
function mergeDays(a = {}, b = {}) {
  const out = { ...a };
  for (const [day, models] of Object.entries(b)) {
    out[day] = { ...out[day] };
    for (const [model, m] of Object.entries(models)) {
      const t = { ...emptyTotals(), ...out[day][model] };
      for (const k of Object.keys(t)) t[k] = Math.max(t[k], m[k] || 0);
      out[day][model] = t;
    }
  }
  return out;
}

const realDir = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };

// Two histories that agree to the token on a busy day were counted from the same logs.
const sameLogs = (a = {}, b = {}) => Object.entries(a).some(([day, models]) => Object.entries(models).some(([model, m]) =>
  totalTokens(m) > 1e5 && b[day]?.[model] && Object.keys(emptyTotals()).every((k) => b[day][model][k] === m[k])));

// Accounts with shared history read one folder through links. Up to 2.7.0 each of them had a history of
// its own; those are folded into the one of the real folder, also of accounts deleted since.
function foldAliases(all, dir) {
  const keys = Object.keys(all).filter((k) => k !== dir);
  for (const k of keys) if (realDir(k) === dir) { all[dir] = mergeDays(all[dir], all[k]); delete all[k]; }
  for (const k of keys) if (all[k] && !fs.existsSync(k) && sameLogs(all[k], all[dir])) { all[dir] = mergeDays(all[dir], all[k]); delete all[k]; }
  return all;
}

// Scans the logs and folds the result into the history file. The first scan of a folder reads
// all its logs; later ones the last 8 days, or everything since the last stored day if that is longer ago.
// `summarize`: reads the logs; Codex has its own format.
async function updateHistory(file, projectsDir, now = Date.now(), summarize = summarizeUsage) {
  const dir = realDir(projectsDir) || projectsDir;
  const last = Object.keys(foldAliases(readHistory(file), dir)[dir] || {}).sort().pop();
  const start = new Date(now - 8 * 864e5);
  start.setHours(0, 0, 0, 0);
  const since = last ? Math.min(start.getTime(), new Date(`${last}T00:00:00`).getTime()) : 0;
  const usage = await summarize(dir, now, since);
  // Re-read right before writing: another window may have written in the meantime.
  const all = foldAliases(readHistory(file), dir);
  const days = (all[dir] = mergeDays(all[dir], usage.days));
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, JSON.stringify(all));
  } catch { /* history is a bonus; keep going without it */ }
  return { ...usage, days };
}

// Totals and cost over days >= fromDay (YYYY-MM-DD, or '' for everything).
function sumDays(days, fromDay = '') {
  const t = emptyTotals();
  let cost = 0, unpriced = false;
  for (const [day, models] of Object.entries(days || {})) {
    if (day < fromDay) continue;
    for (const [model, m] of Object.entries(models)) {
      for (const k of Object.keys(t)) t[k] += m[k] || 0;
      const c = costOf(model, m);
      if (c == null) unpriced = unpriced || m.input + m.output > 0;
      else cost += c;
    }
  }
  return { totals: t, cost, unpriced };
}

const firstDay = (days) => Object.keys(days || {}).sort()[0];
const daysAgo = (n, now = Date.now()) => dayKey(now - n * 864e5);

module.exports = { costOf, mergeDays, updateHistory, sumDays, firstDay, daysAgo };
