'use strict';
// Local regression harness: runs agent.cmd on a fixed set of real historical prompts
// using the configured upstream model + Bocha search, without consuming official attempts.
// Usage: node local-regress.js [taskId,...] [reportName]
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = __dirname;
const cfg = require(path.join(DIR, '..', 'local-bench', 'config.json'));
const tasks = JSON.parse(fs.readFileSync(path.join(DIR, 'regress-tasks.json'), 'utf8'));
const only = (process.argv[2] || '').split(',').filter(Boolean);
const reportName = process.argv[3] || 'regress-latest.json';
const CMD = path.join(DIR, 'agent.cmd');
const DEBUG = path.join(DIR, 'agent-debug.txt');

const selected = only.length ? tasks.filter(t => only.includes(t.id)) : tasks;
const baseUrl = cfg.upstream.baseUrl;
const apiKey = cfg.upstream.apiKey;

function readLastUsage() {
  const s = fs.readFileSync(DEBUG, 'utf8');
  const idx = s.lastIndexOf('===== NEW RUN');
  if (idx < 0) return null;
  const blk = s.slice(idx);
  const m = blk.match(/TOTAL_USAGE=(\{.*\})/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch (e) { return null; }
}

function judge(ans, task) {
  const a = String(ans || '').toLowerCase();
  const missMust = (task.must || []).filter(k => !a.includes(String(k).toLowerCase()));
  const hitAny = !task.any || task.any.length === 0 || task.any.some(k => a.includes(String(k).toLowerCase()));
  const refuse = /无法核实|未能核实|未能确认|无法确认|未知|no_answer|无法根据/i.test(a);
  return { pass: missMust.length === 0 && hitAny && !refuse, missMust, hitAny, refuse };
}

const results = [];
for (const t of selected) {
  const t0 = Date.now();
  const r = spawnSync('"' + CMD + '" --baseurl "' + baseUrl + '" --key "' + apiKey + '" prompt "' + t.prompt.replace(/"/g, '\\"') + '"', {
    cwd: path.join(DIR, '..'), encoding: 'utf8', timeout: 190000, windowsHide: true,
    shell: true, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, AGENT_MODEL: cfg.upstream.model, AGENT_SEARCH_CAP: '5000' },
  });
  const dur = (Date.now() - t0) / 1000;
  const out = String(r.stdout || '');
  const m = out.match(/<hb_result>([\s\S]*?)<\/hb_result>/);
  let ans = '';
  if (m) { try { ans = JSON.parse(m[1]).answer || ''; } catch (e) {} }
  const j = judge(ans, t);
  const usage = readLastUsage();
  const rec = { id: t.id, seconds: +dur.toFixed(1), answer: ans, ...j, usage, status: r.status };
  results.push(rec);
  console.log((j.pass ? 'PASS' : 'FAIL') + ' ' + t.id + ' ' + dur.toFixed(1) + 's ' + JSON.stringify(usage || {})
    + ' :: ' + String(ans || '(empty)').replace(/\s+/g, ' ').slice(0, 140)
    + (j.missMust.length ? ' [miss:' + j.missMust.join(',') + ']' : ''));
}
const pass = results.filter(r => r.pass).length;
const refuse = results.filter(r => r.refuse).length;
const totalTokens = results.reduce((s, r) => s + ((r.usage && (r.usage.prompt_tokens + r.usage.completion_tokens)) || 0), 0);
console.log('\nSUMMARY ' + pass + '/' + results.length + ' pass, ' + refuse + ' refuse, ' + totalTokens + ' total tokens');
fs.writeFileSync(path.join(DIR, reportName), JSON.stringify({ generatedAt: new Date().toISOString(), pass, refuse, totalTokens, results }, null, 2), 'utf8');
