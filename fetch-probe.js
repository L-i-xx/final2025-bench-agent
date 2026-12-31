'use strict';
// Measures end-to-end retrieval ceiling: Bocha top10 snippets + top3 fetched page bodies.
// No LLM, no official attempts consumed.
const fs = require('fs');
const path = require('path');
const cfg = require(path.join(__dirname, '..', 'local-bench', 'config.json'));
const tasks = JSON.parse(fs.readFileSync(path.join(__dirname, 'regress-tasks.json'), 'utf8'));
const KEY = cfg.search.apiKey;

function strip(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ');
}
function coreQuery(p) {
  return String(p)
    .replace(/请简短回答[，,]?\s*并可附来源链接[。.]?/g, '')
    .replace(/请根据索引图找到[^。]*?项目页面[。.]?/g, '')
    .replace(/按索引图找到[^。]*?决议[。.]?/g, '')
    .replace(/^(查出|请问|请|找到 )/g, '')
    .replace(/(是什么|是多少|分别是什么|哪几个|多少|姓名)[？.?]?\s*$/g, '')
    .replace(/[「」“”"',，。？?！!；;：:()（）]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function score(text, task) {
  const s = String(text || '').toLowerCase();
  const must = (task.must || []).filter(k => s.includes(String(k).toLowerCase()));
  const any = !task.any || !task.any.length || task.any.some(k => s.includes(String(k).toLowerCase()));
  return { must: must.length, total: (task.must || []).length, any, full: must.length === (task.must || []).length && any };
}
async function bocha(q) {
  const r = await fetch('https://api.bocha.cn/v1/web-search', {
    method: 'POST', headers: { 'Authorization': 'Bearer ' + KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: q, count: 20, summary: false, freshness: 'noLimit' }),
    signal: AbortSignal.timeout(20000),
  });
  if (r.status !== 200) return [];
  const j = await r.json();
  return ((j.data && j.data.webPages && j.data.webPages.value) || []).map(x => ({ title: x.name, url: x.url, desc: x.snippet || '' }));
}
async function fetchBody(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' }, signal: AbortSignal.timeout(12000) });
    if (r.status !== 200) return '';
    return strip(await r.text()).slice(0, 120000);
  } catch (e) { return ''; }
}
(async () => {
  let snippetHit = 0, unionHit = 0;
  for (const t of tasks) {
    const q = coreQuery(t.prompt);
    const items = await bocha(q);
    const snipText = items.map(x => x.title + ' ' + x.url + ' ' + x.desc).join('\n');
    const s1 = score(snipText, t);
    let bodyText = '';
    const picked = items.slice(0, 4).filter(x => x.url && /^https?:\/\//.test(x.url));
    const bodies = await Promise.all(picked.map(x => fetchBody(x.url)));
    bodyText = bodies.join('\n');
    const s2 = score(snipText + '\n' + bodyText, t);
    if (s1.full) snippetHit++;
    if (s2.full) unionHit++;
    console.log((s2.full ? 'COVER ' : 'GAP  ') + t.id + ' snippet=' + s1.must + '/' + s1.total + (s1.any ? '+a' : '') + '  +body=' + s2.must + '/' + s2.total + (s2.any ? '+a' : '') + '  items=' + items.length + ' bodies=' + bodies.filter(Boolean).length);
  }
  console.log('\nPROBE: snippet full=' + snippetHit + '/' + tasks.length + ', snippet+top4body full=' + unionHit + '/' + tasks.length);
})();
