'use strict';
// Launcher for agent.cmd: injects configured general-purpose search API credentials
// (same env contract as local-bench/server.js) without hardcoding any secret in .cmd.
// Falls back to free engines automatically when no provider/key is configured.
const path = require('path');
const { spawnSync } = require('child_process');

const cfgPath = process.env.HB_SEARCH_CONFIG || path.join(__dirname, 'search-config.json');
let env = { ...process.env };
try {
  const cfg = require(cfgPath);
  const sc = cfg.search || {};
  const provider = String(sc.provider || '').toLowerCase();
  const skey = sc.apiKey || '';
  if (provider && skey) {
    env.SEARCH_PROVIDER = provider;
    env.SEARCH_API_KEY = skey;
  } else {
    delete env.SEARCH_PROVIDER;
    delete env.SEARCH_API_KEY;
  }
  if (sc.braveApiKey) env.BRAVE_SEARCH_API_KEY = sc.braveApiKey;
  else delete env.BRAVE_SEARCH_API_KEY;
} catch (e) {
  // Config unavailable: keep free-engine fallback.
}

const child = spawnSync(process.execPath, [path.join(__dirname, 'agent.js'), ...process.argv.slice(2)], {
  cwd: process.cwd(),
  env,
  stdio: 'inherit',
  windowsHide: true,
});
process.exit(child.status == null ? 1 : child.status);
