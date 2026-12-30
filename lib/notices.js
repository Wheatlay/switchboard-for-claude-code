'use strict';
// Texts of the usage-limit notifications: what happened, until when, what happens next.
// VS Code shows a notification as one plain line plus buttons, so the account comes first and
// the numbers sit on the buttons that use them.

const pad = (n) => String(n).padStart(2, '0');

// "16:20" today, "02.01.2027, 16:00" on another day.
function fmtWhen(ms, now = Date.now()) {
  const d = new Date(ms);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}, ${time}`;
}

function fmtDay(ms) {
  const d = new Date(ms);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
}

function fmtLeft(ms, now = Date.now()) {
  const min = Math.max(1, Math.ceil((ms - now) / 60e3));
  const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60), m = min % 60;
  if (d) return h ? `${d} d ${h} h` : `${d} d`;
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  return `${m} min`;
}

const until = (ms, now) => `${fmtWhen(ms, now)} (in ${fmtLeft(ms, now)})`;

// The limit that matters now: a used-up one (the later reset when both are), else the fuller one.
function tightest(u) {
  const five = { label: '5-hour limit', pct: u.u5, reset: u.r5 };
  const week = { label: 'weekly limit', pct: u.u7, reset: u.r7 };
  if (u.u5 >= 100 && u.u7 >= 100) return (week.reset || 0) >= (five.reset || 0) ? week : five;
  return week.pct > five.pct ? week : five;
}

const worst = (u) => (u ? Math.max(u.u5, u.u7) : null);

// "Switch to Personal (15% used)"; without numbers just the name.
const switchButton = (name, u) => `Switch to ${name}` + (u ? ` (${worst(u)}% used)` : '');

function limitHit(name, u, now) {
  const w = u && tightest(u);
  if (!w || w.pct < 100) return `${name}: usage limit reached.`; // numbers older than the hit
  return `${name}: ${w.label} used up` + (w.reset ? `, resets at ${until(w.reset, now)}.` : '.');
}

function allUsedUp(free, willContinue, now) {
  return 'All accounts are used up.' + (free ? ` First one free: ${free.name} at ${until(free.at, now)}.` : '')
    + (willContinue ? ' Your conversation continues then.' : '');
}

function nearLimit(name, u, { compacts = false } = {}, now) {
  const w = tightest(u);
  return `${name}: ${w.pct}% of the ${w.label} used` + (w.reset ? `, resets at ${until(w.reset, now)}.` : '.')
    + (compacts ? ' Switching now still leaves room to compact the conversation first.' : '');
}

// A reset this close is worth waiting for: a switch costs a reload, the agents and a re-read conversation.
const RESET_SOON = 20 * 60e3;
const resetSoon = (reset, now = Date.now()) => !!reset && reset > now && reset - now <= RESET_SOON;

// For Claude, while it works. `w`: from urgent(); `other`: { name, pct } of an account with more left, or null.
function forClaude(name, w, other, agents, now) {
  const what = `${name}: ${w.pct}% of the ${w.label} used` + (w.at ? `, runs out in about ${fmtLeft(w.at, now)} at the current pace` : '') + (w.reset ? `, resets at ${until(w.reset, now)}.` : '.');
  if (resetSoon(w.reset, now)) {
    return `${what} The reset is close: stay on this account and go on with what is running, but start no new agents before it. ${agents ? 'Have the agents commit now, in case' : 'Save your progress, in case'} the limit is used up first.`;
  }
  const first = w.level > 1
    ? (agents ? `Little time: have your ${agents} running agent(s) commit or save what they have and stop, save your own progress` : 'Little time: save your progress now')
    : 'Start no new agents or long steps; let what is running finish and save its work';
  return `${what} ${first}. ` + (other
    ? `If much work remains, then call switch_account: ${other.name} has the most left (${other.pct}% used).`
    : 'No other account has clearly more left. If the work must go on once this one is nearly used up, call continue_after_reset.');
}

// One line on the use of the current account, on top of the status of the agents.
function burnLine(name, u, burn5, at5, at7, now) {
  return `${name}: 5-hour limit ${u.u5}%` + (burn5 ? ` (+${burn5.rise}% in ${burn5.minutes} min)` : '') + (at5 ? `, about ${fmtLeft(at5, now)} left at this pace` : '') + (u.r5 ? `, resets at ${until(u.r5, now)}` : '')
    + `; weekly limit ${u.u7}%` + (at7 ? `, about ${fmtLeft(at7, now)} left at this pace` : '') + (u.r7 ? `, resets at ${until(u.r7, now)}` : '') + '.';
}

const compactText = (c) => (c?.pre ? `conversation compacted: ${Math.round(c.pre / 1e3)}k → ${Math.round(c.post / 1e3)}k tokens` : '');

// Status bar line after the reload of a switch.
function switched(name, u, compacted) {
  return [`Now on ${name}`, u && `5 h ${u.u5}%`, u && `7 d ${u.u7}%`, compactText(compacted)].filter(Boolean).join(' · ');
}

module.exports = { fmtDay, fmtWhen, fmtLeft, tightest, switchButton, limitHit, allUsedUp, nearLimit, forClaude, burnLine, resetSoon, switched };
