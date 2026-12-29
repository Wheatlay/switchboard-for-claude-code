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

const compactText = (c) => (c?.pre ? `conversation compacted: ${Math.round(c.pre / 1e3)}k → ${Math.round(c.post / 1e3)}k tokens` : '');

// Status bar line after the reload of a switch.
function switched(name, u, compacted) {
  return [`Now on ${name}`, u && `5 h ${u.u5}%`, u && `7 d ${u.u7}%`, compactText(compacted)].filter(Boolean).join(' · ');
}

module.exports = { fmtDay, fmtWhen, fmtLeft, tightest, switchButton, limitHit, allUsedUp, nearLimit, switched };
