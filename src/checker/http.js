'use strict';
// JSON over HTTPS with a per-request timeout, an overall deadline and a file cache.
// Only answers that pass `transform` are cached. Errors and 404s never are.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TTL_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_BYTES = 100 * 1024 * 1024;

function dataDir(env = process.env) {
  return env.CLAUDE_PLUGIN_DATA
    || path.join(os.tmpdir(), `dep-guard-${process.getuid ? process.getuid() : 'user'}`);
}

function createHttp({ fetch = globalThis.fetch, cacheDir = path.join(dataDir(), 'cache'), deadlineMs = 20000, now = Date.now } = {}) {
  const deadline = now() + deadlineMs;

  return async function getJson(url, { body, transform = (d) => d } = {}) {
    const key = crypto.createHash('sha256').update(`${url}\n${body || ''}`).digest('hex');
    const file = cacheDir && path.join(cacheDir, `${key}.json`);
    if (file) {
      try {
        const hit = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (now() - hit.at < TTL_MS) return { status: 200, data: hit.data };
      } catch { /* no usable cache entry */ }
    }

    const timeout = Math.min(REQUEST_TIMEOUT_MS, deadline - now());
    if (timeout <= 0) throw new Error('ran out of time');
    let res, text;
    try {
      res = await fetch(url, {
        method: body ? 'POST' : 'GET',
        body,
        headers: { accept: 'application/json', 'user-agent': 'dep-guard' },
        signal: AbortSignal.timeout(timeout),
      });
      if (res.status === 404) return { status: 404 };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      text = await res.text();
    } catch (err) {
      const why = err.name === 'TimeoutError' ? 'timed out' : (err.cause && err.cause.code) || err.message;
      throw new Error(`${new URL(url).host}: ${why}`);
    }
    if (text.length > MAX_BYTES) throw new Error(`${new URL(url).host}: response too large`);

    let data;
    try {
      data = transform(JSON.parse(text));
    } catch {
      throw new Error(`${new URL(url).host}: bad response`);
    }
    if (file) {
      try {
        fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify({ at: now(), data }), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch { /* caching is optional */ }
    }
    return { status: 200, data };
  };
}

module.exports = { createHttp, dataDir };
