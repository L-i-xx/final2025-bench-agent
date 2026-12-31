'use strict';
// Search-recall probe: measures how often Bocha top-10 results contain the answer keywords
// for several GENERIC query reformulations. No task-specific hardcoding, no LLM needed.
const fs = require('fs');
const path = require('path');
const cfg = require(path.join(__dirname, '..', 'local-bench', 'config.json'));
const tasks = JSON.parse(fs.readFileSync(path.join(__dirname, 'regress-tasks.json'), 'utf8'));
const KEY = cfg.search.apiKey;
const HOST = 'https://api.bocha.cn/v1/web-search';

function stripQuestion(p) {
  return p
    .replace(/请简短回答[，,]?\s*并可附来源链接[。.]?/g, '')
    .replace(/请根据索引图找到[^。]*?项目页面[。.]?/g, '')
    .replace(/按索引图找到[^。]*?决议[。.]?/g, '')
    .replace(/^(查出|请问|请|查出 |找到 )/g, '')
    .replace(/(是什么|是多少|分别是什么|哪几个|多少|姓名|请简短回答)[？.?]?\s*$/g, '')
    .replace(/[「」“”"',，。？?！!；;：:()（）]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function variants(p) {
  const core = stripQuestion(p);
  const latin = (core.match(/[A-Za-z][A-Za-z'’-]{1,}|\d{4}/g) || []).join(' ');
  const chunks = core.split(' ').filter(Boolean);
  const short = chunks.slice(0, Math.min(6, chunks.length)).join(' ');
  const years = (core.match(/20\d{2}/g) || []).join(' ');
  const out = [core];
  if (latin && latin.length > 4 && !out.includes(latin)) out.push(latin);
  if (short && short !== core && !out.includes(short)) out.push(short);
  if (years && latin && !out.includes(years + ' ' + latin)) out.push(years + ' ' + latin);
  return out.slice(0, 4);
}
async function bocha(q) {
  const r = await fetch(HOST, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: q, count: 10, summary: false, freshness: 'noLimit' }),
    signal: AbortSignal.timeout(20000),
  });
  if (r.status !== 200) return { status: r.status, text: '' };
  const j = await r.json();
  const v = (j.data && j.data.webPages && j.data.webPages.value) || [];
  const text = v.map(x => [x.name, x.url, x.snippet].join(' ')).join('\n');
  return { status: 200, text, items: v.length };
}
function score(text, task) {
  const s = String(text || '').toLowerCase();
  const must = (task.must || []).filter(k => s.includes(String(k).toLowerCase()));
  const any = !task.any || !task.any.length || task.any.some(k => s.includes(String(k).toLowerCase()));
  return { must: must.length, mustTotal: (task.must || []).length, any, full: must.length === (task.must || []).length && any };
}
(async () => {
  let full = 0, total = 0;
  for (const t of tasks) {
    const vs = variants(t.prompt);
    const rows = [];
    for (const q of vs) {
      try {
        const r = await bocha(q);
        const sc = score(r.text, t);
        rows.push({ q, status: r.status, items: r.items || 0, ...sc });
      } catch (e) { rows.push({ q, err: e.message }); }
    }
    const best = rows.filter(r => r.full).length;
    if (best) full++;
    total++;
    console.log('\n[' + (best ? 'HIT ' : 'MISS') + '] ' + t.id + ' (' + best + '/' + rows.length + ' variants hit)');
    for (const r of rows) console.log('   ' + (r.full ? 'FULL' : r.must + '/' + r.mustTotal + (r.any ? '+any' : '')) + ' [items=' + (r.items || 0) + '] ' + r.q);
  }
  console.log('\nPROBE SUMMARY: ' + full + '/' + total + ' tasks have >=1 query variant with full answer keywords in Bocha top10');
})();
