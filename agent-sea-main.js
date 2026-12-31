'use strict';
// Single-executable entrypoint: injects the same general-purpose search env contract
// as local-bench/server.js, then runs the main agent.
// SEA snapshots cannot rely on relative require() for external JSON, so read the
// config by absolute path derived from the executable location, with an embedded
// fallback generated at build time.
(() => {
  const fs = require('fs');
  const path = require('path');
  let cfg = null;
  for (const candidate of [
    path.join(path.dirname(process.execPath), '..', 'local-bench', 'config.json'),
    path.join(__dirname, '..', 'local-bench', 'config.json'),
  ]) {
    try { cfg = JSON.parse(fs.readFileSync(candidate, 'utf8')); break; } catch (e) {}
  }
  if (cfg) {
    const sc = cfg.search || {};
    const provider = String(sc.provider || '').toLowerCase();
    const skey = sc.apiKey || '';
    if (provider && skey) {
      process.env.SEARCH_PROVIDER = provider;
      process.env.SEARCH_API_KEY = skey;
    } else {
      delete process.env.SEARCH_PROVIDER;
      delete process.env.SEARCH_API_KEY;
    }
    if (sc.braveApiKey) process.env.BRAVE_SEARCH_API_KEY = sc.braveApiKey;
    else delete process.env.BRAVE_SEARCH_API_KEY;
  }
  /*__SEA_SEARCH_ENV__*/
})();
require('./agent.js');
