'use strict';
// Writing and merging files that several accounts, windows or Claude Code itself use at the same time.
// Rule: nothing stored is ever replaced by less, and nobody ever reads a half-written file.
const fs = require('fs');
const path = require('path');

// Replaces a file in one step (temp file + rename), so a concurrent reader sees the old or the new text,
// never a part. Links are kept: the file they point to is replaced.
function writeAtomic(file, text) {
  let target = file, st = null;
  try { target = fs.realpathSync(file); st = fs.statSync(target); } catch { /* new file */ }
  if (st?.nlink > 1) return fs.writeFileSync(target, text); // a rename would break the hard link
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, st ? { mode: st.mode } : undefined);
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; // e.g. disk full: keep the old file
    fs.writeFileSync(target, text); // Windows: no rename over a file another program holds open
  }
}

function removeLink(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p); // Windows junctions; removes only the link, never the target
  }
}

function moveFs(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

// Files made of independent lines: session logs, prompt history and the index of Claude's memory
// (a memory missing from MEMORY.md is never looked at again).
const isLineFile = (p) => p.endsWith('.jsonl') || (path.basename(p) === 'MEMORY.md' && path.basename(path.dirname(p)) === 'memory');

// Moves the account's content (from) into ~/.claude (to), merging without overwriting.
function mergeInto(from, to, tag, out) {
  const st = fs.lstatSync(from);
  if (st.isSymbolicLink()) { removeLink(from); return; }
  if (!fs.existsSync(to)) { fs.mkdirSync(path.dirname(to), { recursive: true }); moveFs(from, to); out.merged++; return; }
  if (st.isDirectory() && fs.statSync(to).isDirectory()) {
    for (const e of fs.readdirSync(from)) mergeInto(path.join(from, e), path.join(to, e), tag, out);
    fs.rmSync(from, { recursive: true, force: true });
    return;
  }
  if (st.isFile() && fs.statSync(to).isFile()) {
    const extra = fs.readFileSync(from);
    const existing = fs.readFileSync(to);
    if (extra.equals(existing)) { fs.unlinkSync(from); return; }
    if (isLineFile(to)) {
      const lines = (b) => b.toString('utf8').split('\n').map((l) => l.replace(/\r$/, ''));
      const have = new Set(lines(existing));
      const add = lines(extra).filter((l) => l && !have.has(l));
      if (add.length) {
        const sep = existing.length && existing[existing.length - 1] !== 0x0a ? '\n' : '';
        fs.appendFileSync(to, sep + add.join('\n') + '\n');
      }
      fs.unlinkSync(from);
      out.merged++;
      return;
    }
  }
  // An earlier merge may have left a copy of that name: keep both.
  let conflict = `${to}.conflict-${tag}`;
  for (let i = 2; fs.existsSync(conflict); i++) conflict = `${to}.conflict-${tag}-${i}`;
  moveFs(from, conflict);
  out.conflicts.push(path.basename(conflict));
}

module.exports = { writeAtomic, removeLink, moveFs, mergeInto };
