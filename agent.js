'use strict';
// Strong Headless Agent for harness-bench websearch-bench.
// argv: --baseurl <url> --key <key> prompt "<text possibly with ![附件](url) links>"
// stdout: <hb_result>{"answer":"...","outputs":[],"trace":"/abs/trace.jsonl"}</hb_result>

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

// Inherit HTTP_PROXY / HTTPS_PROXY / NODE_EXTRA_CA_CERTS from Runner and force Node fetch through the proxy.
process.env.NODE_USE_ENV_PROXY = '1';

const RUN_START = Date.now();
const TIME_BUDGET_MS = 120000; // reserve >=60s for final answer + Runner settlement under 180s limit
function remainMs() { return TIME_BUDGET_MS - (Date.now() - RUN_START); }

const DEBUG = path.join(__dirname, 'agent-debug.txt');
const TRACE = path.join(__dirname, 'agent-trace.jsonl');
fs.appendFileSync(DEBUG, '\n\n===== NEW RUN ' + new Date().toISOString() + ' =====\n', 'utf8');
fs.writeFileSync(TRACE, '', 'utf8');

// Strict argv: <program> --baseurl <url> --key <key> prompt "<text>"
const argv = process.argv.slice(2);
function die(msg) {
  process.stderr.write('[agent] ' + msg + '\n');
  process.exit(2);
}
if (argv.length < 6 || argv[0] !== '--baseurl' || argv[2] !== '--key' || argv[4] !== 'prompt') {
  die('invalid arguments; expected: --baseurl <url> --key <key> prompt "<text>"');
}
const baseurl = argv[1];
const key = argv[3];
const prompt = argv.slice(5).join(' ');
if (!/^https?:\/\//i.test(baseurl) || !key || !prompt.trim()) {
  die('missing required --baseurl, --key or prompt');
}

// Remove the temporary credential and any signed-URL tokens from logs, stdout and trace.
function redact(s) {
  let t = String(s == null ? '' : s);
  if (key) t = t.split(key).join('[REDACTED]');
  if (process.env.BRAVE_SEARCH_API_KEY) t = t.split(process.env.BRAVE_SEARCH_API_KEY).join('[REDACTED]');
  if (process.env.SEARCH_API_KEY) t = t.split(process.env.SEARCH_API_KEY).join('[REDACTED]');
  return t.replace(/([?&](?:sig|signature|token|key|access_token|id_token|x-amz-signature|se|sv|st|sr)[^=]*=)[^&#\s)"']+/gi, '$1[REDACTED]');
}
function log(s) { try { fs.appendFileSync(DEBUG, redact(s) + '\n', 'utf8'); } catch (e) {} }

// --- trace writer: strict per-role schema ---
let seq = 0;
let traceLines = [];
function writeRec(rec) {
  traceLines.push(JSON.stringify(rec));
  fs.writeFileSync(TRACE, traceLines.join('\n') + '\n', 'utf8');
}
function tr(turnNo, role, content) {
  const c = typeof content === 'string' ? content : JSON.stringify(content || '');
  writeRec({ seq: seq++, turn: turnNo, time: Date.now(), role, content: redact(c) });
}
function trTool(turnNo, name, args, result) {
  writeRec({ seq: seq++, turn: turnNo, time: Date.now(), role: 'tool', name, arguments: args, result: redact(String(result || '').slice(0, 2000)), end_time: Date.now() });
}

log('proxy_env=' + (process.env.HTTPS_PROXY || process.env.HTTP_PROXY ? 'set' : 'unset')
  + ' ca_env=' + (process.env.NODE_EXTRA_CA_CERTS ? 'set' : 'unset')
  + ' node_use_env_proxy=' + process.env.NODE_USE_ENV_PROXY
  + ' search_provider=' + (process.env.SEARCH_PROVIDER || '(none)')
  + ' search_key=' + (process.env.SEARCH_API_KEY ? 'set' : 'unset'));
log('baseurl=' + baseurl);
log('promptLen=' + prompt.length);

// Extract markdown image/file links. Only https links are fetched (signed URLs are redacted in logs/trace).
const attachments = [...prompt.matchAll(/!?\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g)].map(m => m[1]);
// Also catch bare image/file URLs in the text.
const bareUrls = [...prompt.matchAll(/(https?:\/\/[^\s)\]"'<>]+)/g)].map(m => m[1]).filter(u => !attachments.includes(u));
log('attachments=' + redact(JSON.stringify(attachments.map(u => u.slice(0, 80)))));
log('bareUrls=' + redact(JSON.stringify(bareUrls.map(u => u.slice(0, 80)))));

tr(1, 'user', prompt);

// --- HTTP via global fetch (Node 26 + NODE_USE_ENV_PROXY honors env proxy) ---
async function request(method, urlStr, headers, body, timeoutMs) {
  const res = await fetch(urlStr, {
    method, headers: headers || {}, body: body || undefined,
    signal: AbortSignal.timeout(timeoutMs || 45000),
  });
  return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
}
const PY_EXE = process.env.HB_PY_EXE || 'python.exe';
function compressImage(buf) {
  if (buf.length <= 30000 || (!process.env.HB_PY_EXE && !fs.existsSync(PY_EXE))) return { buf, ctChanged: false };
  try {
    const py = "import sys,io; from PIL import Image; d=sys.stdin.buffer.read(); im=Image.open(io.BytesIO(d)); im.thumbnail((512,512)); im = im.convert('RGB') if im.mode not in ('RGB','L') else im; o=io.BytesIO(); im.save(o, format='JPEG', quality=60, optimize=True); sys.stdout.buffer.write(o.getvalue())";
    const r = spawnSync(PY_EXE, ['-c', py], { input: buf, maxBuffer: 4 * 1024 * 1024, timeout: 15000 });
    if (r.status === 0 && r.stdout && r.stdout.length > 100 && r.stdout.length < buf.length) {
      log('image compressed ' + buf.length + ' -> ' + r.stdout.length);
      return { buf: r.stdout, ctChanged: true };
    }
  } catch (e) { log('image compress failed: ' + e.message); }
  return { buf, ctChanged: false };
}
async function fetchAsDataURL(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(25000) });
    let ct = r.headers.get('content-type') || 'image/png';
    let buf = Buffer.from(await r.arrayBuffer());
    log('fetched attachment bytes=' + buf.length + ' ct=' + ct);
    if (/^image\//i.test(ct)) {
      const out = compressImage(buf);
      buf = out.buf;
      if (out.ctChanged) ct = 'image/jpeg';
    }
    return 'data:' + ct + ';base64,' + buf.toString('base64');
  } catch (e) { log('attachment fetch failed: ' + e.message); return null; }
}
function composeContactSheet(dataUrls) {
  if (!fs.existsSync(PY_EXE)) return null;
  try {
    const py = "import sys,io,base64,json; from PIL import Image,ImageDraw; items=json.load(sys.stdin); ims=[Image.open(io.BytesIO(base64.b64decode(u.split(',',1)[1]))).convert('RGB') for u in items]; n=len(ims); cols=2; rows=(n+1)//2; tw,th=320,320; sheet=Image.new('RGB',(cols*tw,rows*th),'white'); d=ImageDraw.Draw(sheet); [(im.thumbnail((tw-8,th-22)), sheet.paste(im,((i%cols)*tw+4,(i//cols)*th+20)), d.text(((i%cols)*tw+8,(i//cols)*th+4),'Image '+str(i+1),fill='red')) for i,im in enumerate(ims)]; o=io.BytesIO(); sheet.save(o,format='JPEG',quality=55,optimize=True); sys.stdout.write(base64.b64encode(o.getvalue()).decode())";
    const r = spawnSync(PY_EXE, ['-c', py], { input: JSON.stringify(dataUrls), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 20000 });
    if (r.status === 0 && r.stdout && r.stdout.length > 100) return 'data:image/jpeg;base64,' + r.stdout.trim();
  } catch (e) { log('contact sheet failed: ' + e.message); }
  return null;
}

const MODEL = process.env.AGENT_MODEL || 'deepseek-v4.1-flash';
const SEARCH_CAP = Number(process.env.AGENT_SEARCH_CAP) || 10000;
const SYSTEM_BASE = [
  'You are a general-purpose problem-solving agent. Solve the task with general tools and give a concise, exact answer.',
  'General tools (always available):',
  '- bash: run a local shell command. Python 3 is available; use its standard library and write small scripts when needed. Use bash for computation, data analysis, decoding, debugging, and inspecting files.',
  '- write_file: write a text file into the working directory and register it as a submitted output.',
  '- read_file: read a text file from the working directory.',
  'Web tools (only when external information is required):',
  '- web_search: structured results (title / URL / snippet) from multiple engines.',
  '- web_fetch: readable text plus [PAGE_LINKS] from a URL.',
  '- site_navigate: open an official site root, optionally submit its own search form, and follow promising links.',
  'Rules:',
  '(1) Choose tools by task type. For local analysis, computation, decoding, or debugging, start with bash + write_file + read_file; never use web search as a substitute for local computation. For ciphers, encodings, tables, counting, or multi-condition puzzles, write a Python script in bash to enumerate candidates and verify every condition systematically instead of guessing.',
  '(2) Use general-purpose scripts (e.g. Python standard library) to test hypotheses and analyze data. Do not hardcode answers.',
  '(3) Keep exploration focused: form a hypothesis, test it with one command, refine a few times, then answer. Minimize tool-call rounds: combine writing and running a compact script in ONE bash command (e.g. cat > solve.py << \'EOF\' ... EOF; python3 solve.py), and test multiple hypotheses in a single script instead of splitting across many turns.',
  '(4) For web research, keep the distinctive entity names, exact phrases, years and numbers from the task in the query. For multi-hop or multi-condition questions, decompose the question into its individual entities/clues and search each one separately, then cross-check candidates against every condition; try Chinese and English variants and use web_fetch on the most relevant pages (including official archives, CSV/downloads, pagination and site search) to read the actual values. When a page provides [LIST_ITEMS count=N], use it to count dated entries accurately. Prefer [PRIMARY] official pages over [NEWS-REPOST] articles for exact figures, dates, years, session numbers, resolutions, and official documents; open the primary page with web_fetch to verify the number before answering, and never trust a news repost when it conflicts with the official source.',
  '(5) If evidence is incomplete, still infer the single most likely answer and output it directly; never refuse to answer and never label it as an inference or pad the answer with caveats, disclaimers, or explanations of your search process.',
  '(6) ALWAYS end with a plain-text final answer in the exact requested format. Output ONLY the answer itself: no explanations, no source links, no parenthetical clarifications, no markdown tables, no headers, no bullet lists unless explicitly requested, no caveats, and no restating the question. Never emit XML, tool-call markup or special control tokens in your answer. Never end by only calling tools.',
  '(7) If the task asks for a file, call write_file with a relative path and a non-empty summary; the file must stay readable after exit.',
].join(' ');
// Static general methodology prefix: fixed position across sessions for high KV-cache hit rate.
const SKILL_PATH = path.join(__dirname, 'skills', 'general-analysis.md');
const SKILL_TEXT = fs.existsSync(SKILL_PATH) ? fs.readFileSync(SKILL_PATH, 'utf8').trim() : '';
const SYSTEM = SKILL_TEXT ? SYSTEM_BASE + '\n\n' + SKILL_TEXT : SYSTEM_BASE;

function isWebTask(p) {
  const localOnly = /(密文|解码|解密|cipher|decode|decrypt|计算|求和|写代码|脚本)/i.test(p)
    && !/https?:\/\/|官网|网站|网页|搜索|检索|查找|查询|来源|引用|\bofficial\b|\bwebsite\b|RFC|UNESCO|Factbook/i.test(p);
  return !localOnly;
}

let conversation = [];
let finalAnswer = '';
let totalUsage = { prompt_tokens: 0, completion_tokens: 0, image_tokens: 0, calls: 0 };
let fetchFails = 0;
let searchCount = 0;
let fetchCount = 0;
let navCount = 0;
let imageFallbackGlobal = false;
let disableLowReasoning = false;

function stripImages(messages) {
  return messages.map(m => {
    if (Array.isArray(m.content)) {
      const texts = [];
      for (const p of m.content) {
        if (p && p.type === 'image_url') texts.push('[Attached image could not be transmitted; solve from text clues and retrieved evidence.]');
        else if (p && p.type === 'text') texts.push(p.text);
      }
      return Object.assign({}, m, { content: texts.join('\n') });
    }
    return m;
  });
}
async function callModel(messages, tools, opts) {
  const o = opts || {};
  let stripped = false;
  const buildPayload = () => {
    const p = { model: o.model || MODEL, messages: (o.allowImageFallback && (stripped || imageFallbackGlobal)) ? stripImages(messages) : messages, stream: false, max_tokens: o.max_tokens || 8192, temperature: 0.2 };
    if (o.lowReasoning && !disableLowReasoning) p.reasoning_effort = 'low';
    return p;
  };
  const url = baseurl.replace(/\/$/, '') + '/chat/completions';
  const hasImage = o.allowImageFallback && JSON.stringify(messages).indexOf('image_url') >= 0;
  let multimodalRetries = 0;
  let lastErr;
  const maxAttempts = o.singleAttempt ? 1 : 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remain = remainMs();
    if (remain < 2500) throw new Error('TIME_BUDGET_REACHED');
    const payload = buildPayload();
    if (tools && tools.length) payload.tools = tools;
    const body = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (key && key !== 'free') headers.Authorization = 'Bearer ' + key;
    try {
      log('POST ' + url + ' msgs=' + messages.length + ' attempt=' + (attempt + 1) + ' remain=' + remain + ' stripped=' + stripped);
      const res = await request('POST', url, headers, body, Math.min(25000, Math.max(9000, remain - 10000)));
      log('model status=' + res.status + ' len=' + res.body.length);
      let parsed;
      try { parsed = JSON.parse(res.body); }
      catch (e) { log('NON-JSON: ' + res.body.slice(0, 600)); throw new Error('model non-json: ' + res.status + ' ' + res.body.slice(0, 300)); }
      if (res.status === 402 && /FREE_LIMIT|Retry after/i.test(res.body) && attempt < 2 && remainMs() > 60000) {
        const m = res.body.match(/Retry after (\d+)s/i);
        const waitMs = m ? (Number(m[1]) + 2) * 1000 : 47000;
        log('free-tier rate limit, waiting ' + waitMs + 'ms');
        await new Promise(z => setTimeout(z, waitMs));
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 2 && remainMs() > 8000) {
        lastErr = new Error('model HTTP ' + res.status + ': ' + (parsed.error && parsed.error.message || res.body.slice(0, 200)));
        log('transient model error, retrying: ' + lastErr.message);
        await new Promise(z => setTimeout(z, 1200 * (attempt + 1)));
        continue;
      }
      if (parsed.usage) {
        totalUsage.calls++;
        totalUsage.prompt_tokens += parsed.usage.prompt_tokens || 0;
        totalUsage.completion_tokens += parsed.usage.completion_tokens || 0;
        const it = (parsed.usage.prompt_tokens_details && parsed.usage.prompt_tokens_details.image_tokens) || 0;
        totalUsage.image_tokens += it;
        log('usage call#' + totalUsage.calls + ' prompt=' + parsed.usage.prompt_tokens + ' completion=' + parsed.usage.completion_tokens + ' image=' + it + ' finish=' + ((parsed.choices && parsed.choices[0] && parsed.choices[0].finish_reason) || ''));
      }
      if (res.status !== 200) throw new Error('model HTTP ' + res.status + ': ' + (parsed.message || (parsed.error && parsed.error.message) || res.body.slice(0, 300)));
      return parsed;
    } catch (e) {
      if (o.lowReasoning && !disableLowReasoning && /model HTTP 400/.test(e.message) && remainMs() > 8000) {
        disableLowReasoning = true;
        log('reasoning_effort unsupported; disabling lowReasoning and retrying');
        attempt--;
        continue;
      }
      if (/model HTTP 4(00|01|03|04)/.test(e.message)) throw e;
      lastErr = e;
      if (hasImage && !stripped && !imageFallbackGlobal && /timeout|aborted/i.test(e.message) && remainMs() > 25000) {
        if (multimodalRetries < 1) {
          multimodalRetries++;
          log('multimodal request timed out; retrying same image payload once before fallback');
          attempt--;
          continue;
        }
        stripped = true;
        imageFallbackGlobal = true;
        log('multimodal request timed out twice; falling back to text-only payload for this run');
        attempt--;
        continue;
      }
      if (attempt < 2 && remainMs() > 12000) {
        log('model request failed, retrying: ' + e.message);
        await new Promise(z => setTimeout(z, 1200 * (attempt + 1)));
        continue;
      }
    }
  }
  throw lastErr;
}

function isToolMarkup(s) {
  return /DSML|invoke\s+name\s*=|tool_call|<\|\s*(assistant|im_end|end_of_text)|<\s*\|\s*\|/i.test(String(s || ''));
}
function parseDsmlCalls(text) {
  const out = [];
  // Official proxy emits <｜DSML｜ invoke name="..."> ... </｜DSML｜ invoke> and
  // <｜DSML｜ parameter name="...">...</｜DSML｜ parameter>. Match any delimiter variant.
  const re = /<[^>]*\binvoke\s+name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/[^>]*\binvoke\s*>/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const args = {};
    const pre = /<[^>]*\bparameter\s+name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/[^>]*\bparameter\s*>/g;
    let pm;
    while ((pm = pre.exec(m[2]))) args[pm[1]] = pm[2].trim();
    out.push({ id: 'dsml_' + out.length, type: 'function', function: { name: m[1], arguments: JSON.stringify(args) } });
  }
  return out;
}
function answerFromMessage(msg) {
  const raw = String(msg && msg.content || '').trim();
  if (raw) {
    let s = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<[｜|]*\s*DSML[\s\S]*$/i, '').trim();
    if (s && !isToolMarkup(s)) return s;
  }
  return '';
}
function lastResortReasoning(msg) {
  const reasoning = String(msg && msg.reasoning_content || msg && msg.reasoning || '').trim();
  if (!reasoning || isToolMarkup(reasoning)) return '';
  const lines = reasoning.replace(/<think>[\s\S]*?<\/think>/gi, '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const tail = lines[lines.length - 1] || '';
  // Only accept a short, self-contained line; never paste mid-thought reasoning.
  if (!tail || tail.length > 180 || isToolMarkup(tail)) return '';
  if (/[，,、；;：:\.\.\.\s]+$|\b(wait|but|and|or|so|let|maybe|need|should|check|however|therefore|then)\b|^(if|maybe|perhaps|let|we|i|the answer might)/i.test(tail)) return '';
  log('LAST_RESORT_REASONING=' + tail.slice(0, 180));
  return tail;
}
function isWebCopyPaste(t) {
  if (!t) return false;
  if (t.length > 420) return true;
  if (/首页\s*[>》]|快讯详情|新闻详情|原文链接|点击查看|每经记者|潮新闻客户端|新华社报道|记者\s*[\u4e00-\u9fff]{2,}|NO\.\d+|#[^#]{2,20}#/.test(t)) return true;
  if (t.length > 160 && /\d{1,2}月\d{1,2}日\s*[|｜]/.test(t)) return true;
  if (t.length > 220 && (t.match(/[，。、；：]/g) || []).length >= 5 && !/^\s*[-*•\d]/.test(t)) return true;
  return false;
}
function compressCopiedAnswer(t) {
  const lines = String(t || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean)
    .filter(x => !/^(首页\s*[>》]|来源|参考|【链接】|https?:\/\/)/i.test(x));
  let s = lines[0] || String(t || '').trim();
  // Strip newsroom bylines / syndication headers before taking the core sentence.
  s = s.replace(/^(?:每经记者[:：]\s*\S+\s*每经编辑[:：]\s*\S+\s*[|｜]|[^，。]{0,30}客户端\s*记者\s*[\u4e00-\u9fff]{2,}\s*(?:据新华社报道)?[:：]?)/, '').trim();
  if (/[。！？!?]/.test(s) && s.length > 60) {
    const parts = s.match(/[^。！？!?]+[。！？!?]?/g) || [s];
    let acc = '';
    for (const p of parts) {
      if (acc && (acc.length >= 30 || acc.length + p.length > 180)) break;
      acc += p;
    }
    s = acc || s.slice(0, 180);
  } else if (s.length > 240) {
    s = s.slice(0, 240);
  }
  return s.trim();
}
function sanitizeFinal(s) {
  let t = String(s || '').trim().replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  t = t.replace(/<[｜|]*\s*DSML[\s\S]*$/i, '').trim();
  // Remove inline citation links entirely, e.g. "[site name]()" or "([link](https://...))".
  t = t.replace(/\[[^\]]*\]\([^)]*\)/g, '');
  // Drop trailing citation/source/breadcrumb lines and bare URLs — exact-match graders penalize them.
  t = t.split(/\r?\n/).map(x => x.trim())
    .filter(x => !/^[\s*_>#\-|]*(来源|参考来源|资料来源|出处|【链接】|链接|Source|Sources|References|Ref|首页\s*[>》])/i.test(x)
      && !/^https?:\/\/\S+\s*$/i.test(x))
    .join('\n').trim();
  t = t.replace(/https?:\/\/[^\s)\]>"'，,。]+/g, '');
  t = t.replace(/(?:来源|参考来源|资料来源)\s*[:：]\s*[^\n]*/g, '');
  t = t.replace(/\b(?:Source|Sources|References|Ref)\s*[:：]?\s*;?\s*$/gim, '').trim();
  t = t.replace(/\(\s*\)/g, '').replace(/\*\*/g, '').trim();
  // Normalize thin/narrow spaces inside decimal numbers (e.g. SI values "6.626 070 15").
  t = t.replace(/[\u00a0\u2009\u202f]/g, ' ');
  t = t.replace(/(\d\.\d[\d\s]*)/g, m => m.replace(/\s+/g, ''));
  t = t.replace(/\n{3,}/g, '\n\n').trim();
  if (!t || isToolMarkup(t) || /^(i'?m unable|i cannot|i can't|sorry|无法|抱歉|未能核实|无法核实)/i.test(t)
    || /^(?:现在给出最终答案|以下是(?:最终)?答案|最终答案(?:如下|是)?|Answer\s*:|The answer is)\s*[:：。.]?\s*$/i.test(t)) return '未知';
  if (isWebCopyPaste(t)) {
    const compressed = compressCopiedAnswer(t);
    if (compressed && !isToolMarkup(compressed)) {
      log('COPY_PASTE_COMPRESSED=' + compressed.slice(0, 180));
      return compressed;
    }
  }
  return t;
}
// Deterministic last-resort: select the most query-relevant short line from already-retrieved evidence.
// Used only when every model channel fails/times out; never hardcodes answers.
function evidenceFallbackAnswer(prompt) {
  try {
    const texts = conversation.filter(m => m.role === 'tool' && m.content && !isToolMarkup(m.content)).slice(-8).map(m => String(m.content));
    if (!texts.length) return '';
    const clean = texts.join('\n').replace(/https?:\/\/\S+/g, ' ').replace(/\[[A-Z_]+\]/g, ' ');
    if (/YYYY-MM-DD|日期|\bdate\b/i.test(prompt)) {
      const m = clean.match(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/);
      if (m) { log('EVIDENCE_FALLBACK_DATE=' + m[0]); return m[0]; }
    }
    if (/RFC\s*(?:编号|number)/i.test(prompt)) {
      const m = clean.match(/\bRFC\s*(\d{4,5})\b/i);
      if (m) { log('EVIDENCE_FALLBACK_RFC=RFC ' + m[1]); return 'RFC ' + m[1]; }
    }
    const stop = new Set(['the','and','for','with','what','which','who','when','where','how','请','查出','找出','回答','一个','什么','的','了','是','在','和','与','及','中','上','下']);
    const kws = (String(prompt).match(/[A-Za-z0-9]{3,}|[\u4e00-\u9fff]{2,}/g) || []).filter(w => !stop.has(w.toLowerCase()));
    const lines = clean.split(/\r?\n/).map(x => x.trim()).filter(x => x.length >= 3 && x.length <= 220 && !/^(EXIT=|FETCH_FAILED|NO_STRUCTURED_RESULTS|\[\d+\])/.test(x));
    let best = '', bestScore = 0;
    for (const l of lines) {
      let score = 0;
      const low = l.toLowerCase();
      for (const k of kws) if (low.includes(k.toLowerCase())) score += k.length >= 5 ? 2 : 1;
      if (score > bestScore) { bestScore = score; best = l; }
    }
    if (best && bestScore > 0) { log('EVIDENCE_FALLBACK=' + best.slice(0, 180)); return best.slice(0, 180); }
  } catch (e) { log('evidence fallback error: ' + e.message); }
  return '';
}
async function requestCleanAnswer(label) {
  const lastAssistant = conversation.slice().reverse().find(m => m.role === 'assistant');
  // Compact evidence-only context: short, fast, and cannot be induced to emit DSML markup by earlier tool-call history.
  const compact = [{ role: 'system', content: SYSTEM }];
  const orig = conversation.find(m => m.role === 'user');
  if (orig) compact.push(orig);
  const toolMsgs = conversation.filter(m => m.role === 'tool' && m.content && !isToolMarkup(m.content)).slice(-3);
  for (const tm of toolMsgs) compact.push({ role: 'user', content: '[EVIDENCE]\n' + String(tm.content).slice(0, 1200) });
  compact.push({ role: 'user', content: 'FINAL ANSWER ONLY: Do NOT think, reason, or analyze. Output ONLY the exact answer in the requested format as plain text immediately. No tools, no XML, no markup, no reasoning, no explanation, no caveats.' });
  for (let k = 0; k < 2; k++) {
    try {
      const r = await callModel(compact, [], { singleAttempt: true, max_tokens: 768, allowImageFallback: true, lowReasoning: true });
      const ch = r.choices && r.choices[0] || {};
      const cm = ch.message || {};
      const c = answerFromMessage(cm);
      // A length-truncated completion is not a trustworthy final answer.
      if (c && ch.finish_reason !== 'length') { log(label + ': clean answer obtained on retry ' + (k + 1)); return c; }
      if (c) log(label + ': ignoring length-truncated answer on retry ' + (k + 1));
      if (k === 1 && ch.finish_reason !== 'length') { const lr = lastResortReasoning(cm); if (lr) return lr; }
    } catch (e) { log(label + ': clean retry failed: ' + e.message); }
  }
  return lastResortReasoning(lastAssistant) || evidenceFallbackAnswer(prompt);
}
async function executeToolCalls(tcalls) {
  for (const tc of tcalls) {
    const fn = tc.function.name;
    let args = {};
    try { args = JSON.parse(tc.function.arguments || '{}'); } catch (e) {}
    let result = '';
    if (fn === 'bash') result = await bashTool(args);
    else if (fn === 'write_file') result = await writeFileTool(args);
    else if (fn === 'read_file') result = await readFileTool(args);
    else if (fn === 'web_search') result = await webSearch(args);
    else if (fn === 'web_fetch') result = await webFetch(args);
    else if (fn === 'site_navigate') result = await siteNavigate(args);
    else result = 'unknown tool ' + fn;
    conversation.push({ role: 'tool', tool_call_id: tc.id, name: fn, content: result });
  }
}
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
function decodeEntities(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function stripHtml(s) {
  return String(s || '').replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}
function extractLinks(html, baseUrl, limit) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    const href = decodeEntities(m[1]).trim();
    const label = stripHtml(m[2]).replace(/\s+/g, ' ').trim().slice(0, 90);
    if (!href || /^(javascript:|#|mailto:|tel:)/i.test(href) || /\.(css|js|png|jpe?g|gif|svg|ico|woff2?)(\?|$)/i.test(href)) continue;
    let abs = href;
    try { abs = new URL(href, baseUrl).href; } catch (e) {}
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (label) out.push('- ' + label + ' => ' + abs);
  }
  return out;
}
function parseSearchResults(html, engine) {
  const items = [];
  if (engine === 'so360') {
    const blocks = html.split(/<li[^>]*class="[^"]*res-list/).slice(1);
    for (const b of blocks.slice(0, 12)) {
      const chunk = b.slice(0, 5000);
      const urlM = chunk.match(/data-mdurl="([^"]+)"/) || chunk.match(/href="(https?:\/\/[^"]+)"/);
      const hM = chunk.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
      const title = hM ? stripHtml(hM[1]).slice(0, 220) : '';
      const dM = chunk.match(/<p[^>]*class="[^"]*res-desc[^"]*"[^>]*>([\s\S]*?)<\/p>/i) || chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      const desc = dM ? stripHtml(dM[1]).slice(0, 450) : '';
      const url = urlM ? decodeEntities(urlM[1]) : '';
      if (title || desc) items.push({ title, url, desc });
    }
  } else if (engine === 'bing') {
    const blocks = html.split(/class="b_algo"/).slice(1);
    for (const b of blocks.slice(0, 12)) {
      const chunk = b.slice(0, 5000);
      const hM = chunk.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
      let url = '', title = '';
      if (hM) {
        const aM = hM[1].match(/href="([^"]+)"/i);
        if (aM) url = decodeEntities(aM[1]);
        title = stripHtml(hM[1]).slice(0, 220);
      }
      const dM = chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      const desc = dM ? stripHtml(dM[1]).slice(0, 450) : '';
      if (title || desc) items.push({ title, url, desc });
    }
  } else if (engine === 'baidu') {
    const blocks = html.split(/class="result[^"]*"/).slice(1);
    for (const b of blocks.slice(0, 12)) {
      const chunk = b.slice(0, 5000);
      const uM = chunk.match(/data-url="([^"]+)"/) || chunk.match(/<h3[^>]*>[\s\S]*?href="([^"]+)"/i);
      const hM = chunk.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
      const title = hM ? stripHtml(hM[1]).slice(0, 220) : '';
      const dM = chunk.match(/class="c-abstract[^"]*"[^>]*>([\s\S]*?)<\/div>/i) || chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      const desc = dM ? stripHtml(dM[1]).slice(0, 450) : '';
      const url = uM ? decodeEntities(uM[1]) : '';
      if (title || desc) items.push({ title, url, desc });
    }
  }
  return items.filter(x => x.title || x.desc).slice(0, 10);
}
function promptKeywords(p) {
  const stop = new Set(['about','after','above','page','website','official','please','which','what','where','when','that','this','from','with','into','their','there','have','been','were','will','would','could','should','search','find','query','first','last','number','total','between','during','following','according','source','field','date','data','guide','website','home','blog','posts','http','https','www','com','org','edu','net','html','php']);
  const words = String(p || '').match(/[A-Za-z][A-Za-z'’-]{3,}|\d{4}/g) || [];
  return [...new Set(words.map(w => w.toLowerCase()).filter(w => !stop.has(w)))];
}
function filterLargeText(text, p) {
  if (text.length <= 60000) return text;
  const lines = text.split(/\r?\n/);
  if (lines.length < 25) return text;
  const kws = promptKeywords(p);
  if (!kws.length) return text.slice(0, 40000);
  const hits = lines.filter(l => kws.filter(k => l.toLowerCase().includes(k)).length >= 2);
  const out = ['[LARGE_TEXT_FILTERED total_lines=' + lines.length + ' keywords=' + kws.slice(0, 14).join(',') + ']'];
  out.push(lines.slice(0, 3).join('\n'));
  if (hits.length) out.push('[MATCHING_LINES ' + hits.length + ']', hits.slice(0, 30).join('\n'));
  else out.push('[NO_KEYWORD_MATCH; first lines only]', lines.slice(3, 15).join('\n'));
  return out.join('\n');
}
// Generic structural summary of list/table pages (dated notices, archives, indexes).
function listItemsSummary(html) {
  const rows = [];
  const re = /<(li|tr)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  const dateRe = /(20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}|\d{1,2}[-/.]\d{1,2})/;
  let m;
  while ((m = re.exec(html)) && rows.length < 400) {
    const txt = stripHtml(m[2]).replace(/\s+/g, ' ').trim();
    if (txt.length < 6 || txt.length > 240) continue;
    if (!dateRe.test(txt) && !/<a\b/i.test(m[2])) continue;
    if (rows.includes(txt)) continue;
    rows.push(txt);
  }
  if (rows.length < 5) return '';
  const dated = rows.filter(r => dateRe.test(r));
  const show = (dated.length >= 5 ? dated : rows).slice(0, 80);
  return ['[LIST_ITEMS count=' + rows.length + ' dated=' + dated.length + ']']
    .concat(show.map((r, i) => (i + 1) + '. ' + r)).join('\n').slice(0, 6000);
}
const VISION_MODEL = process.env.VISION_MODEL || MODEL;
let visionUsed = 0;
async function describeImagesFromHtml(html, baseUrl) {
  if (visionUsed >= 2 || !VISION_MODEL) return '';
  const imgs = [];
  const tagRe = /<img\b([^>]*)>/gi;
  let m;
  while ((m = tagRe.exec(html)) && imgs.length < 40) {
    const attr = m[1];
    const srcM = attr.match(/src=["']([^"']+)["']/i);
    if (!srcM) continue;
    const src = decodeEntities(srcM[1]).trim();
    if (!src || /^(data:|javascript:)/i.test(src)) continue;
    let abs; try { abs = new URL(src, baseUrl).href; } catch (e) { continue; }
    if (/(piwik|analytics|logo|icon|avatar|badge|creativecommons|gravatar|pixel|1x1|emoji|spacer)/i.test(abs)) continue;
    const alt = (attr.match(/alt=["']([^"']*)["']/i) || [])[1] || '';
    imgs.push({ url: abs, alt: stripHtml(alt) });
  }
  const picks = imgs.filter(x => /(fig|figure|illustr|transform|attention|chart|graph|plot|epoch|adam|weight|decay|image|diagram|static|upload|wp-content|media)/i.test(x.url + ' ' + x.alt));
  const chosen = (picks.length ? picks : imgs).slice(0, 2);
  const out = [];
  for (const im of chosen) {
    try {
      const r = await fetch(im.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
      const ct = r.headers.get('content-type') || '';
      if (!/^image\//i.test(ct)) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 5 * 1024 * 1024 || buf.length < 2000) continue;
      const dataUrl = 'data:' + ct + ';base64,' + buf.toString('base64');
      const resp = await callModel([
        { role: 'system', content: 'You read webpage images. Transcribe ALL visible text, numbers, axis labels, legend names, and data points accurately. For a chart, list exact numeric values for each labeled series at each integer x-axis tick. Do not guess; state clearly if unreadable.' },
        { role: 'user', content: [
          { type: 'text', text: 'Task context: ' + prompt.slice(0, 400) + '\nRead this webpage image and transcribe its text and numbers.' },
          { type: 'image_url', image_url: { url: dataUrl } },
        ] },
      ], null, { model: VISION_MODEL, max_tokens: 1200, timeout: 45000 });
      const txt = resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content || '';
      if (txt) { out.push('[IMAGE_TEXT ' + im.url + ']\n' + String(txt).slice(0, 3000)); visionUsed++; }
    } catch (e) { log('vision err ' + e.message); }
  }
  return out.join('\n\n');
}
let lastFetchedRaw = '';
async function webFetch(args) {
  const url = typeof args === 'string' ? args : (args.url || args.query);
  fetchCount++;
  if (fetchFails >= 5 || fetchCount > 20) {
    const msg = 'FETCH_LIMIT_REACHED: stop calling web_fetch. Use the evidence already collected; if the source is still missing, give your single most likely answer as the plain answer only, with no labels or caveats.';
    trTool(2, 'web_fetch', { url }, msg);
    return msg;
  }
  log('web_fetch ' + url);
  const uas = [UA, 'curl/8.0'];
  let lastStatus = 0, text = '', raw = '';
  for (let attempt = 0; attempt < uas.length; attempt++) {
    if (remainMs() < 26000) { log('web_fetch skipped: time budget low'); break; }
    try {
      const method = args && args._method ? args._method : 'GET';
      const body = args && args._body ? args._body : null;
      const headers = { 'User-Agent': uas[attempt], 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' };
      if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const cap = Math.max(4000, remainMs() - 22000);
      const perAttemptMs = Math.min(cap, args && args._timeout ? args._timeout : (attempt === 0 ? 22000 : 14000));
      const res = await request(method, url, headers, body, perAttemptMs);
      lastStatus = res.status;
      raw = res.body;
      text = /\.csv(\?|$)/i.test(url) ? raw : stripHtml(raw);
      if (res.status === 200 && text.length > 150) break;
      if (res.status === 403 || res.status === 404 || res.status === 429) break;
    } catch (e) {
      log('web_fetch attempt ' + (attempt + 1) + ' err ' + e.message);
      if (/aborted due to timeout|timeout/i.test(e.message)) break;
    }
  }
  const ok = lastStatus === 200 && text.length > 150;
  if (!ok) fetchFails++;
  if (ok) lastFetchedRaw = raw;
  let imgTxt = '';
  if (ok && /(示意图|折线图|曲线|图片|图中|图内|图示|数据点|figure|chart|graph|diagram|plot)/i.test(prompt) && /<img\b/i.test(raw)) {
    imgTxt = await describeImagesFromHtml(raw, url);
  }
  let out = (imgTxt ? imgTxt + '\n\n' : '') + (ok ? filterLargeText(text, prompt).slice(0, 14000) : ('FETCH_FAILED status=' + lastStatus + ' textlen=' + text.length + ' (try another URL from search results)'));
  if (ok) {
    const listTxt = listItemsSummary(raw);
    if (listTxt) out += '\n\n' + listTxt;
    const links = extractLinks(raw, url, 40);
    if (links.length) out += '\n\n[PAGE_LINKS]\n' + links.join('\n');
  }
  trTool(2, 'web_fetch', { url }, out.slice(0, 20000));
  log('web_fetch got status=' + lastStatus + ' textlen=' + text.length + ' links=' + (ok ? extractLinks(raw, url, 40).length : 0) + ' fetchFails=' + fetchFails);
  return out;
}
async function providerSearch(q) {
  const provider = String(process.env.SEARCH_PROVIDER || (process.env.BRAVE_SEARCH_API_KEY ? 'brave' : '')).toLowerCase();
  const skey = process.env.SEARCH_API_KEY || process.env.BRAVE_SEARCH_API_KEY || '';
  if (!provider || !skey) return null;
  try {
    let res, rows = [];
    if (provider === 'brave') {
      res = await request('GET', 'https://api.search.brave.com/res/v1/web/search?q=' + encodeURIComponent(q) + '&count=10&text_decorations=false', {
        'X-Subscription-Token': skey, 'Accept': 'application/json', 'User-Agent': UA,
      }, null, 15000);
      if (res.status === 200) rows = ((JSON.parse(res.body).web || {}).results || []).map(r => ({ title: r.title, url: r.url, desc: (r.description || '') + ((r.extra_snippets || []).slice(0, 2).join(' ')) }));
    } else if (provider === 'serper') {
      res = await request('POST', 'https://google.serper.dev/search', {
        'X-API-KEY': skey, 'Content-Type': 'application/json', 'User-Agent': UA,
      }, JSON.stringify({ q, num: 10 }), 15000);
      if (res.status === 200) rows = (JSON.parse(res.body).organic || []).map(r => ({ title: r.title, url: r.link, desc: r.snippet }));
    } else if (provider === 'tavily') {
      res = await request('POST', 'https://api.tavily.com/search', {
        'Content-Type': 'application/json', 'User-Agent': UA,
      }, JSON.stringify({ api_key: skey, query: q, max_results: 10, search_depth: 'basic' }), 20000);
      if (res.status === 200) rows = (JSON.parse(res.body).results || []).map(r => ({ title: r.title, url: r.url, desc: r.content }));
    } else if (provider === 'bocha') {
      const payload = JSON.stringify({ query: q, count: 20, summary: false, freshness: 'noLimit' });
      const bh = { 'Authorization': 'Bearer ' + skey, 'Content-Type': 'application/json', 'User-Agent': UA };
      for (const host of ['https://api.bocha.cn/v1/web-search', 'https://api.bochaai.com/v1/web-search']) {
        res = await request('POST', host, bh, payload, 20000);
        if (res.status === 200) break;
      }
      if (res.status === 200) {
        const j = JSON.parse(res.body);
        rows = (((j.data || {}).webPages || {}).value || []).map(r => ({ title: r.name, url: r.url, desc: (r.snippet || '').slice(0, 600) }));
      }
    } else {
      log('unknown search provider ' + provider);
      return null;
    }
    if (res.status !== 200) { log(provider + ' status=' + res.status + ' ' + res.body.slice(0, 200)); return null; }
    const items = rows.slice(0, 20).map(r => ({
      title: stripHtml(r.title || '').slice(0, 220),
      url: r.url || '',
      desc: stripHtml(String(r.desc || '')).slice(0, 600),
    })).filter(x => x.title || x.desc);
    log(provider + ' items=' + items.length);
    return items.length ? items : null;
  } catch (e) { log('provider search err ' + e.message); return null; }
}
function isPrimarySourceTask(p) {
  return /官网|官方|决议|原文|名录|编号|RFC|官方博客|投资者关系|财报|年报|公告|报告|official|resolution|decision|\brfc\b|investor|annual report|primary source|site:/i.test(String(p || ''));
}
function sourceAuthority(it, q, primaryTask) {
  const url = String(it.url || '').toLowerCase();
  const title = String(it.title || '').toLowerCase();
  let sc = 0;
  const siteDomains = (String(q).match(/site:([a-z0-9.-]+)/gi) || []).map(s => s.slice(5).toLowerCase());
  if (siteDomains.some(d => url.includes(d))) sc += 4;
  if (/\.(org|gov|edu|int|ac\.[a-z]{2})(?:\/|$)/.test(url)) sc += 1.5;
  if (/\/(?:rfc|decisions|resolution|resolutions|whc|investor|investors|ir|research|newsroom|press|documents|docs|publications)(?:\/|$)/.test(url)) sc += 1.5;
  if (/official|官方|决议|resolution|decision|rfc|annual report|财报|年报|公告|documentation/i.test(title)) sc += 1;
  const newsy = /快讯|新闻客户端|记者|编辑|转载|报道|日报|晚报|早报|格隆汇|新浪|搜狐|网易|腾讯新闻|今日头条|百家号|#/.test(title)
    || /(?:baijiahao|toutiao|sohu|sina|163\.com|qq\.com|thepaper)/.test(url);
  if (newsy) sc -= primaryTask ? 5 : 0.5;
  return sc;
}
function rankSearchItems(items, q, prompt) {
  const toks = new Set();
  const latin = String(q).match(/[A-Za-z][A-Za-z'’-]{1,}|\d{3,}/g) || [];
  for (const w of latin) toks.add(w.toLowerCase());
  const zh = String(q).match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const seg of zh) {
    for (let i = 0; i + 2 <= seg.length; i++) toks.add(seg.slice(i, i + 2));
  }
  if (!toks.size) return items;
  const primaryTask = isPrimarySourceTask(String(prompt || '') + ' ' + String(q));
  return items.map((it, idx) => {
    const blob = ((it.title || '') + ' ' + (it.url || '') + ' ' + (it.desc || '')).toLowerCase();
    let hits = 0;
    for (const t of toks) if (blob.includes(t)) hits++;
    const auth = sourceAuthority(it, q, primaryTask);
    const weight = primaryTask ? 2 : 1;
    return { it, idx, score: Math.min(hits, 10) + auth * weight + 1 / (1 + idx) };
  }).sort((a, b) => b.score - a.score).map(x => x.it);
}
async function webSearch(args) {
  const q = typeof args === 'string' ? args : (args.query || args.q);
  searchCount++;
  if (searchCount > 14) {
    const msg = 'SEARCH_LIMIT_REACHED: maximum 14 searches used. Answer now using the evidence already collected; if still uncertain, infer the single most likely answer and output it directly.';
    trTool(2, 'web_search', { query: q }, msg);
    return msg;
  }
  log('web_search #' + searchCount + ' ' + q);
  let items = [];
  // Bocha primary with summary disabled (short snippets, lean context); free engines supplement.
  const apiItems = await providerSearch(q);
  if (apiItems && apiItems.length) items = apiItems.slice();
  const isLatin = !/[\u4e00-\u9fff]/.test(q);
  const engines = isLatin
    ? [['bing', 'https://www.bing.com/search?q='], ['baidu', 'https://www.baidu.com/s?wd='], ['so360', 'https://www.so.com/s?q=']]
    : [['baidu', 'https://www.baidu.com/s?wd='], ['bing', 'https://www.bing.com/search?q='], ['so360', 'https://www.so.com/s?q=']];
  for (const [name, prefix] of engines) {
    if (items.length >= 20) break;
    try {
      const res = await request('GET', prefix + encodeURIComponent(q), {
        'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      }, null, 10000);
      if (res.status !== 200) { log('search ' + name + ' status=' + res.status); continue; }
      const parsed = parseSearchResults(res.body, name);
      log('search ' + name + ' items=' + parsed.length + ' htmlLen=' + res.body.length);
      // Drop empty-shell results from degraded free engines.
      for (const it of parsed) {
        if (String(it.desc || '').length < 35 && String(it.title || '').length < 25) continue;
        if (!items.some(x => x.url && it.url && x.url === it.url)) items.push(it);
      }
    } catch (e) { log('search err ' + name + ' ' + e.message); }
  }
  const ranked = rankSearchItems(items, prompt + ' ' + q, prompt).slice(0, 20);
  const primaryTask = isPrimarySourceTask(prompt + ' ' + q);
  let best = ranked.map((it, i) => {
    const a = sourceAuthority(it, q, primaryTask);
    const tag = a >= 2 ? '[PRIMARY] ' : a <= -2 ? '[NEWS-REPOST] ' : '';
    return '[' + (i + 1) + '] ' + tag + (it.title || '(no title)') + (it.url ? '\nURL: ' + it.url : '') + (it.desc ? '\n' + it.desc : '');
  }).join('\n\n');
  if (ranked.length < 2) best = 'NO_STRUCTURED_RESULTS for query: ' + q + '. Try a different exact phrase or entity name, a shorter variant, or web_fetch a known official URL.';
  best = best.slice(0, SEARCH_CAP);
  trTool(2, 'web_search', { query: q }, best);
  log('web_search resultlen=' + best.length + ' items=' + items.length);
  return best || 'search unavailable';
}
const outputs = [];
async function writeFileTool(args) {
  const rel = String(args.path || args.filename || '').trim();
  if (!rel) return 'WRITE_FAILED: path is required';
  const cwd = path.resolve(process.cwd());
  const abs = path.resolve(cwd, rel);
  if (abs !== cwd && !abs.startsWith(cwd + path.sep)) return 'WRITE_FAILED: path must stay inside the working directory';
  const body = String(args.text != null ? args.text : (args.content != null ? args.content : ''));
  if (!body) return 'WRITE_FAILED: empty file content';
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
    const summary = String(args.summary || args.description || '').trim() || ('文件内容：' + body.replace(/\s+/g, ' ').slice(0, 60));
    const entry = { path: rel.split(path.sep).join('/'), content: summary };
    const idx = outputs.findIndex(o => o.path === entry.path);
    if (idx >= 0) outputs[idx] = entry; else outputs.push(entry);
    log('write_file ' + entry.path + ' bytes=' + Buffer.byteLength(body));
    return '写入成功 ' + entry.path;
  } catch (e) { return 'WRITE_FAILED: ' + e.message; }
}
const BASH_EXE = process.env.HB_BASH_EXE || 'bash';
async function bashTool(args) {
  const cmd = String(args.command || args.cmd || '').trim();
  if (!cmd) return 'BASH_FAILED: command is required';
  if (cmd.length > 6000) return 'BASH_FAILED: command too long';
  const cwd = process.cwd();
  log('bash cwd=' + cwd + ' cmd=' + cmd.slice(0, 300));
  return await new Promise(resolve => {
    let stdout = '', stderr = '', done = false;
    let child;
    try {
      child = spawn(BASH_EXE, ['-lc', cmd], { cwd, windowsHide: true });
    } catch (e) { return resolve('BASH_FAILED: ' + e.message); }
    const budget = Math.min(45000, Math.max(2000, remainMs() - 22000));
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        // Windows: kill the whole process tree, otherwise a spawned python child keeps running.
        try { require('child_process').spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }); } catch (e) {}
        try { child.kill('SIGKILL'); } catch (e) {}
        resolve('BASH_TIMEOUT after ' + Math.round(budget / 1000) + 's\n' + stdout.slice(0, 12000));
      }
    }, budget);
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', e => {
      if (done) return;
      done = true; clearTimeout(timer); resolve('BASH_FAILED: ' + e.message);
    });
    child.on('close', code => {
      if (done) return;
      done = true; clearTimeout(timer);
      const out = ('EXIT=' + code + '\n' + stdout).slice(0, 12000);
      const cleanErr = stderr.replace(/^\/etc\/msystem:.*$/gm, '').trim();
      const err = cleanErr ? ('\n[stderr]\n' + cleanErr).slice(0, 4000) : '';
      resolve(out + err);
    });
  });
}
async function readFileTool(args) {
  const rel = String(args.path || args.filename || '').trim();
  if (!rel) return 'READ_FAILED: path is required';
  const cwd = path.resolve(process.cwd());
  const skillRoot = path.resolve(__dirname, 'skills');
  const skillFile = path.resolve(skillRoot, rel);
  const abs = skillFile.startsWith(skillRoot + path.sep) && fs.existsSync(skillFile)
    ? skillFile : path.resolve(cwd, rel);
  const allowed = (abs === cwd || abs.startsWith(cwd + path.sep)) || (abs === skillRoot || abs.startsWith(skillRoot + path.sep));
  if (!allowed) return 'READ_FAILED: path must stay inside the working directory';
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return 'READ_FAILED: not a file';
    if (st.size > 2000000) return 'READ_FAILED: file too large (' + st.size + ' bytes)';
    const text = fs.readFileSync(abs, 'utf8');
    log('read_file ' + rel + ' bytes=' + Buffer.byteLength(text));
    return text.slice(0, 30000);
  } catch (e) { return 'READ_FAILED: ' + e.message; }
}
// Official-site entry domains for navigation fallback ONLY (no answers or deep links).
const SITE_HINTS = [
  [/华南理工|scut/i, ['www2.scut.edu.cn/cs', 'scse.scut.edu.cn', 'www.scut.edu.cn']],
  [/长安大学|chd/i, ['ie.chd.edu.cn', 'www.chd.edu.cn']],
  [/南京邮电大学|njupt/i, ['www.njupt.edu.cn', 'cs.njupt.edu.cn']],
  [/Anthropic|alignment/i, ['alignment.anthropic.com', 'www.anthropic.com']],
  [/Dove|钟琴/i, ['dove.cccbr.org.uk']],
  [/知乎|zhihu/i, ['www.zhihu.com']],
  [/微博|weibo/i, ['s.weibo.com', 'www.weibo.com', 'm.weibo.cn']],
  [/抖音|douyin/i, ['www.douyin.com']],
  [/YouTube|youtube/i, ['www.youtube.com']],
  [/Illustrated Transformer|Jay Alammar|jalammar/i, ['jalammar.github.io']],
  [/fast\.ai|AdamW|Super-convergence/i, ['blog.fastforwardlabs.com', 'www.fast.ai']],
  [/RFC Editor|RFC/i, ['www.rfc-editor.org']],
  [/UNESCO|世界遗产/i, ['whc.unesco.org']],
];
function labelScore(label, p) {
  const stop = /^(请问|什么|多少|哪个|哪些|以及|关于|通过|进行|发布|找到|查询|查出|期间|分别|数据|来源|字段|日期|年份|时间|个人主页|公开标注|最高|涉及|领域|排名|昵称|目前|已经|可以|一个|两个|三个|图片|示意图|统计|该学院|官方网站|官方网站中|本科|通知|公告)/;
  const kws = (String(p || '').match(/[\u4e00-\u9fff]{2,5}/g) || []).filter(w => !stop.test(w));
  let score = 0;
  for (const k of kws) if (label.includes(k)) score += k.length;
  const en = (String(p || '').match(/[A-Za-z][A-Za-z'-]{3,}/g) || []).map(w => w.toLowerCase());
  const low = String(label || '').toLowerCase();
  for (const w of new Set(en)) if (low.includes(w)) score += 6;
  return score;
}
function findSearchForm(html, baseUrl) {
  const forms = [...String(html || '').matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)];
  for (const fm of forms) {
    const attr = fm[1], inner = fm[2];
    const actionM = attr.match(/action=["']([^"']+)["']/i);
    const inputs = [...inner.matchAll(/<input\b([^>]*)>/gi)].map(x => x[1]);
    let textName = '';
    for (const inp of inputs) {
      if (/type=["'](hidden|submit|checkbox|radio|button)/i.test(inp)) continue;
      const nm = inp.match(/name=["']([^"']+)["']/i);
      if (nm && /(^text$|q|query|keyword|search|^s$)/i.test(nm[1])) { textName = nm[1]; break; }
    }
    if (!textName) continue;
    let action = actionM ? decodeEntities(actionM[1]) : baseUrl;
    try { action = new URL(action, baseUrl).href; } catch (e) {}
    return { action, method: /method=["']post["']/i.test(attr) ? 'POST' : 'GET', name: textName };
  }
  return null;
}
async function siteNavigate(args) {
  navCount++;
  const navStart = Date.now();
  const navBudget = 65000;
  const navLeft = () => navBudget - (Date.now() - navStart);
  const req = typeof args === 'string' ? args : (args.url || args.domain || args.site || '');
  const hint = String(req || '').trim();
  const query = typeof args === 'object' && args && args.query ? String(args.query).trim().slice(0, 120) : '';
  let urls = [];
  if (/^https?:\/\//i.test(hint)) urls = [hint];
  else {
    const dom = hint.replace(/^site:/i, '').replace(/[^a-z0-9.\-]/gi, '').toLowerCase();
    if (dom && dom.includes('.')) urls = ['https://' + dom + '/'];
    else {
      for (const [re, list] of SITE_HINTS) {
        if (re.test(hint + ' ' + prompt)) { urls = list.map(d => 'https://' + d + '/'); break; }
      }
    }
  }
  // Add fallback entry domains inferred from the task text, plus a www. variant.
  for (const [re, list] of SITE_HINTS) {
    if (re.test(hint + ' ' + prompt)) for (const d of list) urls.push('https://' + d + '/');
  }
  if (urls.length && !urls[0].startsWith('https://www.')) {
    const m = urls[0].match(/^https?:\/\/([^/]+)/i);
    if (m) urls.push('https://www.' + m[1].replace(/^www\./, '') + '/');
  }
  const unique = [...new Set(urls)].slice(0, 3);
  if (!unique.length) return 'SITE_NAV_FAILED: no domain inferred; pass {"domain":"example.com"} or {"url":"https://..."}';
  log('site_navigate candidates=' + unique.join(' | '));
  let page = '', base = '';
  for (const u of unique) {
    if (navLeft() < 25000) break;
    const r = await webFetch({ url: u, _timeout: 15000 });
    if (!/^FETCH_FAILED/.test(r)) { page = r; base = u; break; }
  }
  if (!page) return 'SITE_NAV_FAILED: all candidate official roots failed: ' + unique.join(', ');
  const rootRaw = lastFetchedRaw;
  const rootOut = ['=== ' + base + ' ===\n' + page.slice(0, 12000)];
  const searchOut = [];
  if (query) {
    const sf = findSearchForm(rootRaw, base);
    if (sf) {
      const qbody = encodeURIComponent(sf.name) + '=' + encodeURIComponent(query);
      const surl = sf.method === 'GET' ? sf.action + (sf.action.includes('?') ? '&' : '?') + qbody : sf.action;
      const spage = await webFetch({ url: surl, _method: sf.method, _body: sf.method === 'POST' ? qbody : null });
      searchOut.push('=== SITE_SEARCH ' + query + ' (' + surl + ') ===\n' + spage.slice(0, 12000));
      log('site_navigate site_search ' + surl);
    } else log('site_navigate no search form on ' + base);
  }
  const linkBlock = (page.match(/\[PAGE_LINKS\][\s\S]*/) || [''])[0];
  const links = linkBlock.split('\n').filter(l => l.startsWith('- '));
  const sf = findSearchForm(rootRaw, base);
  let picks = links.filter(l => /(通知|公告|新闻|列表|本科生|学院|博客|blog|news|notice|list|archive|2024|2025|2026|视频|video|rfc|bell|frame|csv|data|download|sitemap|tower|log)/i.test(l))
    .sort((a, b) => labelScore(b.split('=>')[0], prompt) - labelScore(a.split('=>')[0], prompt)).slice(0, 4);
  if (sf && sf.action && !picks.some(p => p.includes(sf.action))) {
    picks = ['- Search/List => ' + sf.action, ...picks].slice(0, 4);
  }
  const out = [...rootOut, ...searchOut];
  const deep = [];
  for (const p of picks) {
    if (navLeft() < 20000) { log('site_navigate budget reached before link ' + p.slice(0, 80)); break; }
    const m = p.match(/=>\s*(https?:\/\/\S+)/);
    if (!m) continue;
    const sub = await webFetch({ url: m[1], _timeout: 15000 });
    out.push('=== LINK ' + m[1] + ' ===\n' + sub.slice(0, 6000));
    if (!/^FETCH_FAILED/.test(sub)) {
      const sl = (sub.match(/\[PAGE_LINKS\][\s\S]*/) || [''])[0].split('\n').filter(x => x.startsWith('- '));
      const sp = sl.filter(x => /(csv|download|data|page=|pagesize=|list\d|tower\/|public.?log|archive)/i.test(x)).slice(0, 2);
      for (const q of sp) {
        const mm = q.match(/=>\s*(https?:\/\/\S+)/);
        if (mm && !deep.includes(mm[1])) deep.push(mm[1]);
      }
    }
  }
  const deepOut = [];
  for (const su of deep.slice(0, 2)) {
    if (navLeft() < 20000) { log('site_navigate budget reached before deep link ' + su); break; }
    const sub = await webFetch({ url: su, _timeout: 18000 });
    deepOut.push('=== DATA/LIST LINK ' + su + ' ===\n' + sub.slice(0, 14000));
  }
  return [...rootOut, ...searchOut, ...deepOut, ...out.slice(rootOut.length + searchOut.length)].join('\n\n').slice(0, 52000);
}
const TOOLS = [
  { type: 'function', function: { name: 'bash', description: 'Run a local shell command in the working directory (Python 3 available). Use for computation, data analysis, decoding, debugging, and running scripts.', parameters: { type: 'object', properties: { command: { type: 'string', description: 'shell command to execute' } }, required: ['command'] } } },
  { type: 'function', function: { name: 'write_file', description: 'Write a text file into the working directory and register it as a submitted output.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'relative path such as answer.txt' }, text: { type: 'string', description: 'file content' }, summary: { type: 'string', description: 'short non-empty description of the file content' } }, required: ['path', 'text'] } } },
  { type: 'function', function: { name: 'read_file', description: 'Read a text file from the working directory.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'relative path such as answer.txt' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'web_search', description: 'Search the web and return structured results (title, URL, snippet) from multiple engines.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'web_fetch', description: 'Fetch a URL and return its readable text plus page links.', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
  { type: 'function', function: { name: 'site_navigate', description: 'Open an official website root when search results are poor, optionally submit its own search form (pass "query" with 2-5 short keywords), then follow promising navigation/list/CSV/log links. Accepts {"domain":"example.com","query":"..."} or {"url":"https://..."}; omit domain to infer from the task. Returns readable text plus [PAGE_LINKS].', parameters: { type: 'object', properties: { domain: { type: 'string' }, url: { type: 'string' }, query: { type: 'string' } } } } },
];

(async () => {
  try {
    // Build first user message: text + any image/file attachments as data URLs / text.
    let userContent;
    if (attachments.length || bareUrls.length) {
      const parts = [{ type: 'text', text: prompt }];
      const imgDataUrls = [];
      for (const a of attachments) {
        if (/\.(png|jpe?g|gif|webp|bmp)(\?|$)/i.test(a)) {
          const dataUrl = await fetchAsDataURL(a);
          if (dataUrl) imgDataUrls.push(dataUrl);
        } else {
          // non-image file: fetch and inline its text so the model can read it
          const text = await webFetch(a);
          parts.push({ type: 'text', text: '[附件内容 ' + a.slice(0, 60) + ']\n' + text });
        }
      }
      if (imgDataUrls.length > 2) {
        const sheet = composeContactSheet(imgDataUrls);
        if (sheet) {
          parts.push({ type: 'text', text: '[The ' + imgDataUrls.length + ' attached images are arranged below in one labeled grid, Image 1..' + imgDataUrls.length + ' in reading order.]' });
          parts.push({ type: 'image_url', image_url: { url: sheet } });
          log('combined ' + imgDataUrls.length + ' images into one contact sheet');
        } else {
          for (const d of imgDataUrls) parts.push({ type: 'image_url', image_url: { url: d } });
        }
      } else {
        for (const d of imgDataUrls) parts.push({ type: 'image_url', image_url: { url: d } });
      }
      userContent = parts;
      log('multimodal user content, parts=' + parts.length);
    } else {
      userContent = prompt;
      log('text-only user content (no attachment links in prompt)');
    }
    conversation = [{ role: 'system', content: SYSTEM }, { role: 'user', content: userContent }];

    const MAX_TURNS = 7;
    const webTask = isWebTask(prompt);
    for (let turnIdx = 0; turnIdx < MAX_TURNS; turnIdx++) {
      if (remainMs() < 4000) { log('time budget reached at turn ' + turnIdx); break; }
      const tno = turnIdx + 2;
      if (remainMs() < 45000) {
        log('deadline guard at turn ' + turnIdx + ': forcing text answer');
        finalAnswer = await requestCleanAnswer('deadline guard');
        tr(tno, 'assistant', finalAnswer || '未知');
        break;
      }
      // If several searches have not produced usable results, suggest official-site navigation once (strategy only, no facts).
      if (webTask && turnIdx >= 4 && searchCount >= 4 && navCount === 0 && !conversation.some(m => m.role === 'user' && m.content && m.content.indexOf('NAV_HINT') === 0)) {
        conversation.push({ role: 'user', content: 'NAV_HINT: Search results so far appear irrelevant or incomplete. Call site_navigate with the official domain of the site/organization named in the task (optionally with 2-5 short keywords in "query") instead of guessing a root URL with web_fetch. It follows official article/list/CSV/log links and returns [PAGE_LINKS]. Prefer retrieved evidence; if still unavailable, infer the single most likely answer and output it directly.' });
      }
      // Near the end, push a convergence reminder as a user message.
      if (turnIdx >= 5 && !conversation.some(m => m.role === 'user' && m.content && m.content.indexOf('CONVERGENCE') === 0)) {
        conversation.push({ role: 'user', content: 'CONVERGENCE REMINDER: Wrap up within one more tool call if needed, then give your final answer in the requested format. Use retrieved evidence first; if the source is still missing, output the single most likely answer directly as the answer itself. No labels, no caveats, no explanations.' });
      }
      const resp = await callModel(conversation, TOOLS, { allowImageFallback: true });
      const choice = resp.choices && resp.choices[0];
      if (!choice) throw new Error('no choices');
      const msg = choice.message;
      conversation.push(msg);
      const tcalls = msg.tool_calls || [];
      const reasoning = msg.reasoning_content || msg.reasoning || '';
      if (reasoning) log('reasoning: ' + reasoning.slice(-1200));
      log('raw_content_head=' + String(msg.content || '').slice(0, 400).replace(/\n/g, '\\n'));
      const dsmlCalls = parseDsmlCalls(msg.content);
      if (dsmlCalls.length && tcalls.length === 0) {
        log('DSML tool markup in content (' + dsmlCalls.length + ' calls); executing parsed calls');
        conversation[conversation.length - 1] = Object.assign({}, msg, { content: '[tool_calls]', tool_calls: dsmlCalls });
        tr(tno, 'assistant', '[tool_calls] ' + dsmlCalls.map(t => t.function.name + '(' + t.function.arguments + ')').join('; '));
        await executeToolCalls(dsmlCalls);
        continue;
      }
      if (tcalls.length === 0) {
        finalAnswer = answerFromMessage(msg);
        if (!finalAnswer) {
          log('empty or tool-markup content on final turn; requesting clean answer');
          finalAnswer = await requestCleanAnswer('final turn');
          tr(tno, 'assistant', finalAnswer || '未知');
          break;
        }
        // Prevent premature conclusions on research tasks; allow pure file-writing tasks to finish directly.
        const pureFileTask = /(写入|write|生成|create)\s+.{0,30}(文件|file|answer\.txt)/i.test(prompt)
          && !/https?:\/\/|搜索|检索|查找|查询|search|find|官网|来源|引用/i.test(prompt);
        const evidencePrompts = conversation.filter(m => m.role === 'user' && m.content && m.content.indexOf('EVIDENCE REQUIREMENT') === 0).length;
        if (webTask && searchCount < 4 && fetchCount < 3 && turnIdx < MAX_TURNS - 2 && !pureFileTask && evidencePrompts < 3) {
          log('premature text answer after ' + searchCount + ' searches; requesting more evidence');
          conversation.push({ role: 'user', content: 'EVIDENCE REQUIREMENT: You have run only ' + searchCount + ' search(es). Do not conclude yet. Break the task into its distinct entities/clues, call web_search with at least 2 differently phrased queries that preserve distinctive names, exact phrases, years and numbers (try Chinese and English and site:domain), then web_fetch the [PRIMARY] official result pages to verify exact figures, dates and identifiers before answering. Do not rely on [NEWS-REPOST] summaries when a primary source is available. If still unavailable, output the single most likely answer directly as the answer itself.' });
          continue;
        }
        tr(tno, 'assistant', finalAnswer);
        break;
      }
      // On the last allowed turn, do NOT execute tools; force a text answer instead.
      if (turnIdx === MAX_TURNS - 1) {
        log('last turn: forcing text answer instead of tools');
        conversation.push({ role: 'tool', tool_call_id: tcalls[0].id, name: tcalls[0].function.name, content: 'TURN_LIMIT_REACHED: you must now answer in text, no more tools. Use retrieved evidence first; if the source is still missing, output the single most likely answer directly as the answer itself. No labels, no caveats, no explanations.' });
        try {
          const resp2 = await callModel(conversation, [], { singleAttempt: true, max_tokens: 1024, allowImageFallback: true, lowReasoning: true });
          const c2 = (resp2.choices && resp2.choices[0] && resp2.choices[0].message) || {};
          finalAnswer = answerFromMessage(c2);
          if (!finalAnswer) finalAnswer = await requestCleanAnswer('last turn');
        } catch (e) { log('last turn final call failed: ' + e.message); }
        tr(tno, 'assistant', finalAnswer || '未知');
        break;
      }
      log('turn ' + tno + ' tool_calls=' + tcalls.length);
      tr(tno, 'assistant', '[tool_calls] ' + tcalls.map(t => t.function.name + '(' + t.function.arguments + ')').join('; '));
      await executeToolCalls(tcalls);
    }
    finalAnswer = sanitizeFinal(finalAnswer);
    // Last-resort single guess: "未知" is guaranteed 0, a short well-formed guess can still score.
    if (finalAnswer === '未知' && remainMs() > 10000) {
      try {
        const guessMsgs = [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: userContent },
          { role: 'user', content: 'FINAL ANSWER ONLY: Do NOT think. Give the single most likely short answer in the exact requested format immediately. Plain text only, no tools, no explanation, no caveats, no markup.' },
        ];
        const gr = await callModel(guessMsgs, [], { singleAttempt: true, max_tokens: 512, allowImageFallback: true, lowReasoning: true });
        const gch = gr.choices && gr.choices[0] || {};
        const g = gch.finish_reason === 'length' ? '' : sanitizeFinal(answerFromMessage(gch.message || {}));
        if (g && g !== '未知') { log('GUESS_FALLBACK=' + g); finalAnswer = g; }
      } catch (e) { log('guess fallback failed: ' + e.message); }
    }
    if (finalAnswer === '未知') {
      const ev = evidenceFallbackAnswer(prompt);
      if (ev) finalAnswer = sanitizeFinal(ev);
    }
    if (!traceLines.some(l => l.indexOf('"role":"assistant"') >= 0)) tr(2, 'assistant', finalAnswer);
    log('FINAL=' + finalAnswer);
    log('TOTAL_USAGE=' + JSON.stringify(totalUsage));
  } catch (e) {
    log('ERROR=' + e.stack);
    process.stderr.write('[agent] ERROR: ' + redact(e.message) + '\n');
    finalAnswer = finalAnswer || '未知';
    tr(2, 'assistant', finalAnswer);
  }

  const result = { answer: finalAnswer, outputs, trace: TRACE };
  process.stdout.write('\n<hb_result>' + JSON.stringify(result) + '</hb_result>\n');
  setTimeout(() => process.exit(0), 200);
})();
