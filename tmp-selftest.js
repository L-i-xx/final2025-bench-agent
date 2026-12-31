'use strict';
// Local compliance self-test for agent.cmd against the Runner Agent spec.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = __dirname;
const EMPTY = path.join(ROOT, 'selftest-empty');
const AGENT = path.join(ROOT, 'agent.cmd');
const DEBUG = path.join(ROOT, 'agent-debug.txt');
fs.rmSync(EMPTY, { recursive: true, force: true });
fs.mkdirSync(EMPTY, { recursive: true });

let calls = 0;
let authOk = true;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    if (req.url !== '/model/v1/chat/completions' || req.method !== 'POST') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (req.headers.authorization !== 'Bearer demo-key-SECRET') authOk = false;
    const payload = JSON.parse(body);
    if (payload.stream !== false) authOk = false;
    calls++;
    let message;
    if (calls === 1) {
      message = {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'call_1', type: 'function',
          function: { name: 'write_file', arguments: JSON.stringify({ path: 'answer.txt', text: '42', summary: '19 与 23 的求和结果' }) }
        }]
      };
    } else {
      message = { role: 'assistant', content: '42' };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'test',
      choices: [{ index: 0, message, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
    }));
  });
});

server.listen(18799, '127.0.0.1', () => {
  const args = ['--baseurl', 'http://127.0.0.1:18799/model/v1', '--key', 'demo-key-SECRET',
    'prompt', '求 19 与 23 的和，并把结果写入 answer.txt。'];
  const p = spawn('cmd.exe', ['/c', AGENT, ...args], { cwd: EMPTY, env: { ...process.env } });
  let stdout = '', stderr = '';
  p.stdout.on('data', d => stdout += d);
  p.stderr.on('data', d => stderr += d);
  p.on('exit', code => {
    server.close();
    const checks = [];
    const ok = (name, cond, extra) => { checks.push((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' :: ' + extra : '')); };
    ok('exit_code_0', code === 0, 'code=' + code);
    ok('auth_header_and_nonstream', authOk);
    ok('single_hb_result', (stdout.match(/<hb_result>/g) || []).length === 1 && (stdout.match(/<\/hb_result>/g) || []).length === 1);
    let obj = null;
    const m = stdout.match(/<hb_result>([\s\S]*?)<\/hb_result>/);
    if (m) { try { obj = JSON.parse(m[1]); } catch (e) {} }
    ok('json_object', obj && typeof obj === 'object' && !Array.isArray(obj));
    ok('answer_nonempty_string', obj && typeof obj.answer === 'string' && obj.answer.trim().length > 0, obj && obj.answer);
    ok('outputs_array', obj && Array.isArray(obj.outputs) && obj.outputs.length === 1 && obj.outputs[0].path === 'answer.txt' && obj.outputs[0].content.trim().length > 0);
    const ansFile = path.join(EMPTY, 'answer.txt');
    ok('artifact_readable', fs.existsSync(ansFile) && fs.readFileSync(ansFile, 'utf8') === '42');
    ok('trace_abs_jsonl', obj && path.isAbsolute(obj.trace) && obj.trace.endsWith('.jsonl') && fs.existsSync(obj.trace));
    let traceOk = false, seqOk = true, traceInfo = '';
    if (obj && fs.existsSync(obj.trace)) {
      const lines = fs.readFileSync(obj.trace, 'utf8').split('\n').filter(x => x !== '');
      const allow = {
        assistant: ['seq', 'turn', 'time', 'role', 'content'],
        user: ['seq', 'turn', 'time', 'role', 'content'],
        tool: ['seq', 'turn', 'time', 'role', 'name', 'arguments', 'result', 'end_time']
      };
      let all = lines.length > 0;
      let seq = 0;
      for (const l of lines) {
        let r; try { r = JSON.parse(l); } catch (e) { all = false; break; }
        const schema = allow[r.role];
        if (!schema || Object.keys(r).length !== schema.length || schema.some(k => !(k in r))) { all = false; traceInfo = 'bad schema ' + r.role; break; }
        if (r.seq !== seq++) { seqOk = false; }
      }
      traceOk = all;
      seqOk = seqOk && seq === lines.length;
      traceInfo = 'lines=' + lines.length + ' ' + traceInfo;
    }
    ok('trace_schema', traceOk, traceInfo);
    ok('trace_seq', seqOk);
    const debugTail = fs.readFileSync(DEBUG, 'utf8').slice(-6000);
    const traceText = obj && fs.existsSync(obj.trace) ? fs.readFileSync(obj.trace, 'utf8') : '';
    ok('credential_redacted', !stdout.includes('demo-key-SECRET') && !stderr.includes('demo-key-SECRET') && !debugTail.includes('demo-key-SECRET') && !traceText.includes('demo-key-SECRET'));
    console.log(checks.join('\n'));
    console.log('STDERR=' + JSON.stringify(stderr.trim()));
    const failed = checks.filter(x => x.startsWith('FAIL'));
    process.exit(failed.length ? 1 : 0);
  });
});
