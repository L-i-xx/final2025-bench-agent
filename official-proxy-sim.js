'use strict';
// High-fidelity local simulator of the official deepseek-v4.1-flash proxy quirks.
// Forwards to a free real model, then rewrites responses to reproduce:
//   dsml   : native tool_calls -> <｜DSML｜ calls> markup inside content
//   length : periodic forced finish=length with empty content + reasoning
//   clean  : passthrough baseline
// Usage: node official-proxy-sim.js <mode> <port>
const http = require('http');
const fs = require('fs');
const path = require('path');

const MODE = process.argv[2] || 'dsml';
const PORT = Number(process.argv[3]) || 18790;
const UPSTREAM = 'https://ai-gateway.kilo.ai/api/v1/chat/completions';
const LOG = path.join(__dirname, 'proxy-sim-' + MODE + '.log');
let callNo = 0;

function toDsml(tc) {
  const fn = tc.function.name;
  let obj = {};
  try { obj = JSON.parse(tc.function.arguments || '{}'); } catch (e) {}
  const params = Object.entries(obj).map(([k, v]) =>
    '<｜DSML｜ parameter name="' + k + '" string="true">' +
    String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;') +
    '</｜DSML｜ parameter>'
  ).join('\n');
  return '<｜DSML｜ invoke name="' + fn + '">\n' + params + '\n</｜DSML｜ invoke>';
}

const server = http.createServer(async (req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', async () => {
    callNo++;
    try {
      let fwd = body;
      try {
        const parsedReq = JSON.parse(body);
        parsedReq.model = 'nvidia/nemotron-3.5-lightning:free';
        fwd = JSON.stringify(parsedReq);
      } catch (e) {}
      const r = await fetch(UPSTREAM, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: fwd,
        signal: AbortSignal.timeout(35000),
      });
      const t = await r.text();
      let j;
      try { j = JSON.parse(t); } catch (e) {
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        res.end(t);
        return;
      }
      const ch = j.choices && j.choices[0];
      if (ch && ch.message && MODE !== 'clean') {
        const m = ch.message;
        const tcs = m.tool_calls || [];
        if (MODE === 'dsml' && tcs.length && !m.content) {
          m.content = '<｜DSML｜ calls>\n' + tcs.map(toDsml).join('\n') + '\n</｜DSML｜ calls>';
          delete m.tool_calls;
          ch.finish_reason = 'stop';
          fs.appendFileSync(LOG, 'call#' + callNo + ' dsml=' + tcs.length + '\n');
        } else if (MODE === 'length' && callNo % 3 === 0) {
          m.content = '';
          m.reasoning_content = 'Thinking about the query... ' + String(m.reasoning_content || '').slice(0, 200);
          delete m.tool_calls;
          ch.finish_reason = 'length';
          fs.appendFileSync(LOG, 'call#' + callNo + ' forced_length\n');
        }
      }
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(j));
    } catch (e) {
      fs.appendFileSync(LOG, 'call#' + callNo + ' ERR ' + e.message + '\n');
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: e.message } }));
    }
  });
});
server.listen(PORT, '127.0.0.1', () => console.log('sim ' + MODE + ' listening on ' + PORT));
