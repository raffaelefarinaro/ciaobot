#!/usr/bin/env node
// Live ACP adapter startup smoke for /ciao-upkeep: does the adapter answer
// initialize and session/new, and how many models does it report?
// Usage: node acp-smoke.cjs <adapter bin> [cwd] [timeoutMs]
// Codex: set CODEX_PATH to the user's own codex first, as the engine does.
// Prints one JSON line; exit 0 = session opened, 1 = failed or timed out.
'use strict';
const { spawn } = require('child_process');
const os = require('os');
const [bin, cwd = os.tmpdir(), timeoutArg] = process.argv.slice(2);
if (!bin) { console.error('usage: node acp-smoke.cjs <adapter bin> [cwd] [timeoutMs]'); process.exit(2); }
const timeoutMs = Number(timeoutArg) || 30000;
const t0 = Date.now();
const out = { adapter: bin, cwd, initialize_ms: null, session_ms: null, agent: null, models: null, error: null };
// Own process group, so the CLI the adapter starts (codex app-server) dies with it.
const child = spawn(bin, [], { cwd, env: process.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
function finish(code) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  if (code && !out.error) out.error = 'stderr: ' + stderr.trim().split('\n').slice(-3).join(' | ');
  console.log(JSON.stringify(out));
  process.exit(code);
}
function send(msg) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); }
let buf = '';
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.method && m.id !== undefined) { send({ id: m.id, result: null }); continue; } // agent-to-client request
    if (m.id === 1) {
      if (m.error) { out.error = 'initialize: ' + JSON.stringify(m.error).slice(0, 400); return finish(1); }
      out.initialize_ms = Date.now() - t0;
      out.agent = m.result && m.result.agentInfo ? m.result.agentInfo.name + ' ' + m.result.agentInfo.version : null;
      send({ id: 2, method: 'session/new', params: { cwd, mcpServers: [] } });
    } else if (m.id === 2) {
      if (m.error) { out.error = 'session/new: ' + JSON.stringify(m.error).slice(0, 400); return finish(1); }
      out.session_ms = Date.now() - t0;
      const opts = (m.result && (m.result.configOptions || [])) || [];
      const model = opts.find((o) => o.category === 'model' || o.id === 'model');
      out.models = model && Array.isArray(model.options) ? model.options.length : (m.result && m.result.models ? (m.result.models.availableModels || []).length : 0);
      return finish(0);
    }
  }
});
child.on('exit', (code) => { if (out.session_ms === null) { out.error = out.error || ('adapter exited with ' + code); finish(1); } });
send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } });
setTimeout(() => { out.error = out.error || ('timed out after ' + timeoutMs + ' ms (' + (out.initialize_ms === null ? 'initialize' : 'session/new') + ')'); finish(1); }, timeoutMs);
