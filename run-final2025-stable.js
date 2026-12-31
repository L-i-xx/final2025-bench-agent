// Inherit Runner proxy/CA (required by preflight), auto-retry HTTPS jitter,
// and auto-resume the same run_id so accepted tasks are never re-run.
// Usage: node run-final2025-stable.js [maxAttempts]
//        node run-final2025-stable.js [maxAttempts] run_xxxxxxxx
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const NODE = process.execPath;
const DRIVER = path.join(__dirname, 'tmp-agent-run-final2025.js');
const LOGDIR = __dirname;
const maxAttempts = Math.max(1, Number(process.argv[2]) || 6);
let runId = process.argv[3] || '';

for (let i = 1; i <= maxAttempts; i++) {
  const tag = 'f25-' + Date.now().toString(36).slice(-5) + '-' + i;
  const isResume = !!runId;
  const driverArgs = isResume ? [DRIVER, 'resume', runId, tag] : [DRIVER, 'fresh', tag];
  console.log('\n[attempt ' + i + '/' + maxAttempts + '] mode=' + (isResume ? 'resume ' + runId : 'fresh') + ' tag=' + tag);
  spawnSync(NODE, driverArgs, { cwd: process.env.HARNESS_BENCH_CWD || process.cwd(), stdio: 'ignore', timeout: 3650000 });
  const logPath = path.join(LOGDIR, 'full-run-final2025-' + tag + '.log');
  const raw = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '') : '';
  const flat = raw.replace(/\s+/g, ' ');
  const found = flat.match(/跑分 ID\s*(run_[a-zA-Z0-9]+)/);
  if (found && !runId) runId = found[1];
  const submitted = (flat.match(/已提交\s*(\d+)\/20/g) || []).slice(-1)[0] || '';
  const success = /全部题目已提交|平台评判中|已评判|成绩已/.test(raw);
  const jitter = /无法验证 HTTPS 连接|平台连接失败|预检未通过|408|409/.test(raw);
  const limit = /累计跑分上限|次数已用尽|机会已用尽|已达上限/.test(raw);
  console.log('[result] ' + (success ? 'DONE' : limit ? 'LIMIT' : jitter ? 'JITTER' : 'OTHER') + ' ' + submitted + (runId ? ' run=' + runId : '') + ' :: ' + flat.slice(-260));
  if (success) { console.log('\n[done] completed=true run=' + runId); process.exit(0); }
  if (limit) { console.log('\n[done] stopped_at_limit run=' + runId); process.exit(3); }
  if (i < maxAttempts) spawnSync(NODE, ['-e', 'setTimeout(()=>{},3000)'], { stdio: 'ignore' });
}
console.log('\n[done] completed=false run=' + runId);
process.exit(1);
