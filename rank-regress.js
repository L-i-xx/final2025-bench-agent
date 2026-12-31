'use strict';
// Deterministic ranking regression: verifies primary/official sources outrank news reposts.
// Loads the exact ranking functions from agent.js via VM (no model or network calls).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, 'agent.js'), 'utf8');
const start = src.indexOf('function isPrimarySourceTask(');
const end = src.indexOf('async function webSearch(');
if (start < 0 || end < 0) throw new Error('ranking functions not found');
const ctx = {};
vm.runInNewContext(src.slice(start, end) + '\nthis.rankSearchItems = rankSearchItems;', ctx);
const rank = ctx.rankSearchItems;

const cases = [
  {
    name: 'whc_decision_beats_news_repost',
    prompt: '将西夏陵列入《世界遗产名录》的是第几届世界遗产大会？在哪个城市举办？通过的决议编号是什么？请简短回答，并可附来源链接。',
    query: '西夏陵 世界遗产大会 决议编号',
    items: [
      { title: '潮新闻客户端 记者 郭闻：第47届世界遗产大会通过决议，西夏陵列入名录', url: 'https://www.toutiao.com/article/7488/', desc: '当地时间7月11日，在法国巴黎召开的联合国教科文组织第47届世界遗产大会通过决议，将“西夏陵”列入《世界遗产名录》。' },
      { title: '46 COM 8B.18 - Xixia Imperial Tombs - UNESCO World Heritage Centre', url: 'https://whc.unesco.org/en/decisions/8265/', desc: 'Decision 46 COM 8B.18: inscription of Xixia Imperial Tombs on the World Heritage List, 46th session, New Delhi.' },
    ],
    expectTop: 'whc.unesco.org',
  },
  {
    name: 'rfc_editor_beats_csdn_repost',
    prompt: '在 RFC Editor 官网找到定义 TLS 1.3 的 RFC 文档，给出 RFC 编号、发布月份与年份、以及作者姓名。请简短回答，并可附来源链接。',
    query: 'TLS 1.3 RFC Editor',
    items: [
      { title: 'TLS 1.3 RFC 8446 发布月份 作者 转载', url: 'https://blog.csdn.net/qq_123/article/details/9', desc: 'RFC 8446 TLS 1.3 August 2018 Eric Rescorla 转载' },
      { title: 'RFC 8446 - The Transport Layer Security (TLS) Protocol Version 1.3', url: 'https://www.rfc-editor.org/rfc/rfc8446', desc: 'RFC 8446, August 2018, E. Rescorla.' },
    ],
    expectTop: 'rfc-editor.org',
  },
  {
    name: 'site_query_domain_wins',
    prompt: '查出 2025 年诺贝尔化学奖的三位获奖者，以及他们获奖所依据的材料体系名称。请简短回答，并可附来源链接。',
    query: '2025 Nobel Prize in Chemistry site:nobelprize.org',
    items: [
      { title: '2025诺贝尔化学奖得主揭晓 北川进 罗布森 亚吉', url: 'https://www.sohu.com/a/89999', desc: '新华社报道：2025年诺贝尔化学奖授予北川进、罗布森、亚吉。' },
      { title: 'The Nobel Prize in Chemistry 2025', url: 'https://www.nobelprize.org/prizes/chemistry/2025/summary/', desc: 'Press release: Susumu Kitagawa, Richard Robson, Omar M. Yaghi.' },
    ],
    expectTop: 'nobelprize.org',
  },
];

let all = true;
for (const c of cases) {
  const ranked = rank(c.items, c.prompt + ' ' + c.query, c.prompt);
  const top = ranked[0].url;
  const ok = top.includes(c.expectTop);
  all = all && ok;
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + c.name + ' :: top=' + top);
}
console.log(all ? '\nALL RANKING REGRESSIONS PASS' : '\nSOME RANKING REGRESSIONS FAILED');
process.exit(all ? 0 : 1);
