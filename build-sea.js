'use strict';
// Rebuild agent-sea.exe from agent.js + search env injection.
// A real PE executable bypasses cmd.exe argument parsing, which truncates
// multi-line prompts at the first newline when forwarding %*.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = __dirname;
const NODE = process.execPath;
const NODE_SRC = process.env.NODE_EXE || process.execPath;
const POSTJECT = process.env.POSTJECT_CLI || path.join(DIR, 'node_modules', 'postject', 'dist', 'cli.js');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const cfgPath = process.env.HB_SEARCH_CONFIG || path.join(DIR, 'search-config.json');
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
const sc = cfg.search || {};
const provider = String(sc.provider || '').toLowerCase();
const skey = sc.apiKey || '';
const fallback = (provider && skey)
  ? 'if (!process.env.SEARCH_PROVIDER) { process.env.SEARCH_PROVIDER = ' + JSON.stringify(provider) + '; process.env.SEARCH_API_KEY = ' + JSON.stringify(skey) + '; }'
  : '/* no embedded search provider */';

const main = fs.readFileSync(path.join(DIR, 'agent-sea-main.js'), 'utf8')
  .replace('/*__SEA_SEARCH_ENV__*/', fallback)
  .replace("require('./agent.js');", '');
const agent = fs.readFileSync(path.join(DIR, 'agent.js'), 'utf8');
fs.writeFileSync(path.join(DIR, 'agent-sea-bundle.js'), main + '\n' + agent, 'utf8');
fs.writeFileSync(path.join(DIR, 'sea-config.json'), JSON.stringify({
  main: 'agent-sea-bundle.js',
  output: 'sea-prep.blob',
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
}, null, 2));

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: DIR, encoding: 'utf8', stdio: 'inherit' });
  if (r.status !== 0) throw new Error(cmd + ' failed: ' + r.status);
}
run(NODE, ['--experimental-sea-config', 'sea-config.json']);
fs.copyFileSync(NODE_SRC, path.join(DIR, 'agent-sea.exe'));
run(NODE, [POSTJECT, 'agent-sea.exe', 'NODE_SEA_BLOB', 'sea-prep.blob', '--sentinel-fuse', FUSE]);
console.log('[build-sea] ok:', path.join(DIR, 'agent-sea.exe'), 'search_provider=' + (provider || '(none)'));
