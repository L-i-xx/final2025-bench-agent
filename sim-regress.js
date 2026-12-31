'use strict';
// Run real historical tasks against SEA through the official-proxy simulator.
// Usage: node sim-regress.js <mode> [taskId,...]
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const DIR = __dirname;
const NODE = process.execPath;
const SEA = path.join(DIR, 'agent-sea.exe');
const SIM = path.join(DIR, 'official-proxy-sim.js');
const MODE = process.argv[2] || 'dsml';
const only = (process.argv[3] || 'rfc-tls13,si-prefix,si-planck,nobel-chem-2025,city-bucity').split(',').filter(Boolean);
const PORT = 18790 + (MODE === 'dsml' ? 0 : MODE === 'length' ? 1 : 2);
const tasks = JSON.parse(fs.readFileSync(path.join(DIR, 'regress-tasks.json'), 'utf8')).filter(t => only.includes(t.id));
const DEBUG = path.join(DIR, 'agent-debug.txt');

const sim = spawn(NODE, [SIM, MODE, String(PORT)], { cwd: DIR, stdio: 'ignore' });
function waitPort() {
  for (let i = 0; i < 40; i++) {
    try {
      const s = spawnSync(NODE, ['-e', 'fetch("http://127.0.0.1:' + PORT + '/v1/chat/completions").catch(()=>{})'], { stdio: 'ignore' });
      if (s.status === 0) return true;
    } catch (e) {}
    spawnSync(NODE, ['-e', 'setTimeout(()=>{},150)'], { stdio: 'ignore' });
  }
  return false;
}
waitPort();

let pass = 0, unknown = 0, markup = 0;
for (const t of tasks) {
  const before = fs.existsSync(DEBUG) ? fs.statSync(DEBUG).size : 0;
  const r = spawnSync(SEA, ['--baseurl', 'http://127.0.0.1:' + PORT + '/v1', '--key', 'free', 'prompt', t.prompt], {
    cwd: DIR, encoding: 'utf8', timeout: 160000,
    env: { ...process.env, AGENT_MODEL: 'sim' },
  });
  const out = String(r.stdout || '');
  const m = out.match(/<hb_result>\s*([\s\S]*?)\s*<\/hb_result>/);
  let ans = '';
  try { ans = JSON.parse(m[1]).answer; } catch (e) {}
  const fd = fs.existsSync(DEBUG) ? fs.readFileSync(DEBUG, 'utf8') : '';
  const blk = fd.slice(before);
  const ev = /EVIDENCE_FALLBACK|GUESS_FALLBACK|clean answer obtained|deadline guard/.exec(blk);
  if (ans === '未知' || !ans) unknown++;
  if (/DSML|invoke\s+name=/.test(ans)) markup++;
  const low = String(ans || '').toLowerCase();
  const must = (t.must || []).every(k => low.includes(String(k).toLowerCase()));
  const any = !t.any || t.any.length === 0 || t.any.some(k => low.includes(String(k).toLowerCase()));
  const ok = ans && ans !== '未知' && !/DSML|invoke\s+name=/.test(ans) && must && any;
  if (ok) pass++;
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + t.id + ' :: ' + String(ans).replace(/\n/g, ' | ').slice(0, 160) + ' [' + (ev ? ev[0] : 'normal') + ']');
}
console.log('SUMMARY mode=' + MODE + ' ' + pass + '/' + tasks.length + ' unknown=' + unknown + ' markup=' + markup);
sim.kill();
process.exit(0);
