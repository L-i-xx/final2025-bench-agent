// Official final2025-bench@v1 (20 tasks/round) PTY driver.
// Usage: node tmp-agent-run-final2025.js fresh <tag>
//        node tmp-agent-run-final2025.js resume <run_id> <tag>
const fs = require('fs');
const path = require('path');
const pty = require(process.env.HB_NODE_PTY || 'node-pty');
const exe = process.env.HARNESS_BENCH_EXE || 'harness-bench.exe';
const agent = process.env.HB_AGENT || path.join(__dirname, 'agent-sea.exe');
const mode = String(process.argv[2] || 'fresh');
const runId = String(process.argv[3] || '').replace(/[^a-zA-Z0-9_-]/g, '');
const tag = String(process.argv[4] || String(process.argv[3] || 'single')).replace(/[^a-zA-Z0-9_-]/g, '');
let args;
if (mode === 'resume') {
  if (!runId) { console.error('run_id required for resume'); process.exit(2); }
  args = ['run', '--resume', runId, '--', agent];
} else {
  args = ['run', '--data-id', 'final2025-bench@v1', '--rerun', '--', agent];
}
const logPath = path.join(__dirname, 'full-run-final2025-' + tag + '.log');
const out = fs.createWriteStream(logPath, { flags: 'w' });
const proc = pty.spawn(exe, args, {
  name: 'xterm-256color', cols: 160, rows: 50,
  cwd: process.env.HARNESS_BENCH_CWD || process.cwd(),
  env: { ...process.env, TERM: 'xterm-256color' },
});
let buffer = '', answeredY = false;
const timer = setTimeout(() => {
  out.write('\n[TIMEOUT 3600s]\n');
  try { proc.kill(); } catch (e) {}
  process.exit(2);
}, 3600000);
proc.onData((data) => {
  buffer += data;
  out.write(data);
  if (!answeredY && /(输入\s*y|是否|确认|同意|\[y\/N\]|\[Y\/n\]|y\/n)/i.test(buffer)) {
    setTimeout(() => { proc.write('y\r'); out.write('\n[answered y]\n'); answeredY = true; }, 500);
  }
});
proc.onExit(({ exitCode }) => {
  clearTimeout(timer);
  out.end();
  process.exit(exitCode || 0);
});
