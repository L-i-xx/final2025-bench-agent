'use strict';
// Local regression for answer-extraction robustness against official model proxy quirks:
//  - DSML tool-call markup leaked into message.content
//  - empty content with DSML/mid-thought reasoning_content
//  - clean retry must yield a short plain-text answer, never markup or reasoning paste.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const NODE = process.execPath;
const USE_SEA = process.argv.includes('--sea');
const AGENT = USE_SEA ? path.join(__dirname, 'agent-sea.exe') : path.join(__dirname, 'agent.js');
const TMP = path.join(__dirname, 'dsml-tmp');
fs.mkdirSync(TMP, { recursive: true });

const DSML_BLOCK = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="web_fetch">\n<｜DSML｜ parameter name="url" string="true">https://www.rfc-editor.org/rfc/rfc4.txt</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';

const scenarios = [
  {
    name: 'dsml_content_with_tool_call',
    expect: '1969-10-15',
    expectDsmlExec: true,
    script: [
      { content: DSML_BLOCK, finish_reason: 'stop' },
      { content: '1969-10-15', finish_reason: 'stop' },
    ],
  },
  {
    name: 'empty_content_dsml_reasoning',
    expect: '1969-10-15',
    script: [
      { content: '', reasoning_content: DSML_BLOCK, finish_reason: 'stop' },
      { content: '1969-10-15', finish_reason: 'stop' },
    ],
  },
  {
    name: 'empty_content_midthought_reasoning',
    expect: '1969-10-15',
    script: [
      { content: '', reasoning_content: 'Let me reconsider the puzzle. Maybe the vehicle is not a Tesla, wait...', finish_reason: 'stop' },
      { content: '', reasoning_content: 'Hmm, perhaps it is RFC 4, and we need...', finish_reason: 'stop' },
      { content: '1969-10-15', finish_reason: 'stop' },
    ],
  },
  {
    name: 'markup_in_answer_sanitized',
    expect: 'RFC 8446',
    script: [
      { content: 'RFC 8446\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="bash"></｜DSML｜ invoke>', finish_reason: 'stop' },
    ],
  },
  // Official deepseek-v4.1-flash spends 2048+ tokens on reasoning and returns finish=length.
  {
    name: 'length_truncated_then_clean',
    expect: '1969-10-15',
    script: [
      { content: '', reasoning_content: 'Let me work through RFC 4 item 6 carefully...', finish_reason: 'length' },
      { content: '1969-10-15', finish_reason: 'stop' },
    ],
  },
  // Refusal sentences must be rejected and recovered by the single-guess fallback.
  {
    name: 'refusal_recovered_by_guess',
    expect: '1969-10-15',
    script: [
      { content: "I'm unable to provide the requested table because the source is unavailable", finish_reason: 'stop' },
      { content: '1969-10-15', finish_reason: 'stop' },
    ],
  },
  // Exact failure chain seen in run 4: empty main reply, two length-truncated clean retries, then guess.
  {
    name: 'double_length_clean_then_guess',
    expect: '1969-10-15',
    script: [
      { content: '', reasoning_content: 'We need to identify the date...', finish_reason: 'length' },
      { content: '', reasoning_content: 'Do NOT think... reasoning about RFC 4 item 6...', finish_reason: 'length' },
      { content: '', reasoning_content: 'Do NOT think... still reasoning...', finish_reason: 'length' },
      { content: '1969-10-15', finish_reason: 'stop' },
    ],
  },
  // Citation tail and thin spaces inside decimal numbers must not break exact-match grading.
  {
    name: 'source_tail_and_thin_space_cleaned',
    expect: '6.62607015×10⁻³⁴ J·s',
    script: [
      { content: '**6.626\u202f070\u202f15×10⁻³⁴ J·s**\n\n来源：BIPM\n【链接】https://www.bipm.org/en/si', finish_reason: 'stop' },
    ],
  },
  // Inline markdown citation labels like "[site name]()" must be stripped too.
  {
    name: 'inline_markdown_link_cleaned',
    expect: '6.62607015×10⁻³⁴ J·s',
    script: [
      { content: '6.62607015×10⁻³⁴ J·s\n\n[新好教育网 SI单位制定义说明]()', finish_reason: 'stop' },
    ],
  },
  // A pasted news paragraph must be compressed to its core sentence, not submitted verbatim.
  {
    name: 'web_copy_paste_compressed',
    expect: 'Anthropic在一篇博客文章中表示，建议人工智能（AI）开发者在预训练阶段移除高风险数据，宽过滤移除了3%的token。',
    script: [
      { content: '首页 > 快讯 > 快讯详情\nAnthropic在一篇博客文章中表示，建议人工智能（AI）开发者在预训练阶段移除高风险数据，宽过滤移除了3%的token。格隆汇12月10日｜该博客还讨论了模型失调的其他风险，并给出了多项建议，包括加强数据筛选、改进训练流程以及发布更详细的评估报告供业界参考，同时强调这些措施需要在模型规模继续扩大的前提下重新验证其有效性，相关研究结论仍待同行评议进一步确认。', finish_reason: 'stop' },
    ],
  },
  // Meta-commentary like "now giving the final answer" is not an answer; must fall back.
  {
    name: 'meta_talk_rejected',
    expect: '1969-10-15',
    script: [
      { content: '现在给出最终答案。', finish_reason: 'stop' },
      { content: '1969-10-15', finish_reason: 'stop' },
    ],
  },
  // Trailing "Source:" label after URL removal must not survive.
  {
    name: 'source_label_tail_cleaned',
    expect: 'RFC 8446, August 2018, E. Rescorla.',
    script: [
      { content: 'RFC 8446, August 2018, E. Rescorla. Source: https://www.rfc-editor.org/rfc/rfc8446', finish_reason: 'stop' },
    ],
  },
  // Newsroom bylines inside pasted articles must be stripped on compression.
  {
    name: 'newsroom_byline_compressed',
    expect: '当地时间7月11日,在法国巴黎召开的联合国教科文组织第47届世界遗产大会通过决议,将“西夏陵”列入《世界遗产名录》。',
    script: [
      { content: '潮新闻客户端 记者 郭闻据新华社报道:当地时间7月11日,在法国巴黎召开的联合国教科文组织第47届世界遗产大会通过决议,将“西夏陵”列入《世界遗产名录》。至此,中国世界遗产总数即达到六十项。世界遗产大会每年举办一届,下届于明年举行,届时还将审议更多申报项目并公布相关决议。', finish_reason: 'stop' },
    ],
  },
];

async function runScenario(sc) {
  let call = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const i = Math.min(call++, sc.script.length - 1);
      const r = sc.script[i];
      const payload = {
        id: 'mock', object: 'chat.completion', created: 1, model: 'mock',
        choices: [{ index: 0, message: { role: 'assistant', content: r.content, reasoning_content: r.reasoning_content || '' }, finish_reason: r.finish_reason || 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const tracePath = path.join(TMP, sc.name + '.trace.jsonl');
  const r = await new Promise(resolve => {
    const args = [AGENT, '--baseurl', 'http://127.0.0.1:' + port + '/v1', '--key', 'test', 'prompt', 'What is the date in RFC 4 item 6?'];
    const cp = spawn(USE_SEA ? AGENT : NODE, USE_SEA ? args.slice(1) : args, {
      cwd: TMP,
      env: { ...process.env, SEARCH_PROVIDER: '', SEARCH_API_KEY: '', AGENT_MODEL: 'mock' },
    });
    let stdout = '', stderr = '';
    cp.stdout.on('data', c => stdout += c);
    cp.stderr.on('data', c => stderr += c);
    const timer = setTimeout(() => cp.kill(), 30000);
    cp.on('close', code => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
  server.close();
  const out = String(r.stdout || '');
  const m = out.match(/<hb_result>\s*([\s\S]*?)\s*<\/hb_result>/);
  let ans = '';
  try { ans = JSON.parse(m[1]).answer; } catch (e) {}
  const bad = /DSML|invoke\s+name=|reasoning|reconsider/i.test(ans);
  const debugLog = fs.existsSync(path.join(__dirname, 'agent-debug.txt')) ? fs.readFileSync(path.join(__dirname, 'agent-debug.txt'), 'utf8') : '';
  const executed = debugLog.includes('DSML tool markup in content');
  const ok = r.status === 0 && ans === sc.expect && !bad && (!sc.expectDsmlExec || executed);
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + sc.name + ' :: answer=' + JSON.stringify(ans) + ' calls=' + call + ' exit=' + r.status + (sc.expectDsmlExec ? ' dsmlExec=' + executed : ''));
  if (!ok) console.log('  STDOUT=' + out.slice(-500) + '\n  STDERR=' + String(r.stderr || '').slice(-300));
  return ok;
}

(async () => {
  let all = true;
  for (const sc of scenarios) all = (await runScenario(sc)) && all;
  console.log(all ? '\nALL DSML REGRESSIONS PASS' : '\nSOME DSML REGRESSIONS FAILED');
  process.exit(all ? 0 : 1);
})();
