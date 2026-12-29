'use strict';
// Started by Claude Code as the "switchboard" MCP server (stdio). Passes messages to the VS Code window
// the conversation runs in (SWITCHBOARD_MCP_URL). Outside such a window it connects too, but has no
// tools and says nothing, so terminals and scripts see no errors.
// Self-contained: a copy of this file is kept outside the extension folder, whose path changes on updates.
const url = /^http:\/\/127\.0\.0\.1:\d+\/\w+$/.test(process.env.SWITCHBOARD_MCP_URL || '') ? process.env.SWITCHBOARD_MCP_URL : '';

function local(msg) {
  if (msg.id === undefined || msg.id === null) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const p = msg.params || {};
  if (msg.method === 'initialize') return ok({ protocolVersion: p.protocolVersion || '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'switchboard', version: '0' } });
  if (msg.method === 'ping') return ok({});
  if (msg.method === 'tools/list') return ok({ tools: [] });
  if (msg.method === 'tools/call') {
    if (p.name === 'limit_notice') return ok({ content: [{ type: 'text', text: '{}' }] });
    return ok({ content: [{ type: 'text', text: 'The VS Code window of this conversation does not answer.' }], isError: true });
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
}

async function answer(msg) {
  if (!url) return local(msg);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(msg) });
    if (res.status === 202) return null;
    if (res.ok) return await res.json();
  } catch { /* the window is closing or reloading */ }
  return local(msg);
}

let buf = '', open = 0, ended = false;
const finish = () => { if (ended && !open) process.exit(0); };
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    open++;
    answer(msg).then((out) => { if (out) process.stdout.write(JSON.stringify(out) + '\n'); }).finally(() => { open--; finish(); });
  }
});
process.stdin.on('end', () => { ended = true; finish(); });
