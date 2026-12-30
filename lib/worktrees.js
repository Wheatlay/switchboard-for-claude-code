'use strict';
// Copies of the repository (git worktrees) that agents work in, and what is not committed there. Read only:
// git is told not to take locks, so it never gets in the way of an agent's own git command.
const { execFile } = require('child_process');

const git = (args, cwd) => new Promise((resolve) => {
  execFile('git', ['--no-optional-locks', ...args], { cwd, timeout: 15e3, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    (err, out) => resolve(err ? null : String(out)));
});

// One form for all spellings of a path: C:\a\b, C:/a/b and Git Bash's /c/a/b.
function norm(p) {
  const s = String(p).replace(/\\+/g, '/');
  return process.platform === 'win32' ? s.replace(/(^|[\s"'=(;&])\/([a-z])\//gi, '$1$2:/').toLowerCase() : s;
}

// The copies besides the main folder, as normalized paths, longest first.
async function listTrees(folder) {
  const out = await git(['worktree', 'list', '--porcelain'], folder);
  const roots = (out || '').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9).trim());
  return roots.slice(1).map(norm).sort((a, b) => b.length - a.length);
}

// { files, commit }: changed files not committed, and the time of the last commit. null = unknown.
async function readTree(root) {
  const [status, last] = await Promise.all([git(['status', '--porcelain'], root), git(['log', '-1', '--format=%ct'], root)]);
  if (status == null || last == null) return null;
  return { files: status.split('\n').filter(Boolean).length, commit: Number(last) * 1000 };
}

// The copy that a text (a command, a path, an order) is about; '' when it names none. `roots`: longest first.
function treeIn(text, roots) {
  const s = norm(text);
  for (const r of roots) {
    for (let i = s.indexOf(r); i >= 0; i = s.indexOf(r, i + 1)) if (!/[\w.-]/.test(s[i + r.length] || '')) return r;
  }
  return '';
}

module.exports = { listTrees, readTree, treeIn, norm };
