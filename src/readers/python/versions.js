'use strict';
// Python's version rules (PEP 440). Anything unrecognised returns null, meaning "not checked".
const PATTERN = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(alpha|a|beta|b|preview|pre|rc|c)[-_.]?(\d*))?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d*))?(?:[-_.]?(dev)[-_.]?(\d*))?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/i;
const PRE = { alpha: 0, a: 0, beta: 1, b: 1, preview: 2, pre: 2, rc: 2, c: 2 };

function parse(text) {
  const m = PATTERN.exec(String(text).trim());
  if (!m) return null;
  return {
    epoch: Number(m[1] || 0),
    release: m[2].split('.').map(Number),
    pre: m[3] ? [PRE[m[3].toLowerCase()], Number(m[4] || 0)] : null,
    post: m[5] !== undefined ? Number(m[5]) : m[6] ? Number(m[7] || 0) : null,
    dev: m[8] ? Number(m[9] || 0) : null,
    local: m[10] ? m[10].toLowerCase() : null,
  };
}

function compareRelease(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d;
  }
  return 0;
}

function compare(a, b) {
  const x = parse(a), y = parse(b);
  const base = x.epoch - y.epoch || compareRelease(x.release, y.release);
  if (base) return base;
  // 1.0.dev1 < 1.0a1 < 1.0rc1 < 1.0 < 1.0.post1
  const preKey = (v) => (v.pre ? v.pre : v.post === null && v.dev !== null ? [-1, 0] : [3, 0]);
  const p = preKey(x), q = preKey(y);
  return p[0] - q[0] || p[1] - q[1]
    || (x.post ?? -1) - (y.post ?? -1)
    || (x.dev ?? Infinity) - (y.dev ?? Infinity) || 0;
}

const isPrerelease = (v) => { const p = parse(v); return Boolean(p && (p.pre || p.dev !== null)); };

/** "==1.*,!=1.3" -> list of clauses, or null. */
function parseSpec(spec) {
  const clauses = [];
  for (const part of String(spec).replace(/^\s*\((.*)\)\s*$/, '$1').split(',')) {
    if (!part.trim()) continue;
    const m = /^\s*(===|==|!=|~=|>=|<=|>|<)\s*(\S+)\s*$/.exec(part);
    if (!m) return null;
    let [, op, version] = m;
    let wildcard = false;
    if (version.endsWith('.*')) {
      if (op !== '==' && op !== '!=') return null;
      wildcard = true;
      version = version.slice(0, -2);
    }
    const parsed = parse(version);
    if (op !== '===' && !parsed) return null;
    if (op === '~=' && parsed.release.length < 2) return null;
    clauses.push({ op, version, wildcard, parsed });
  }
  return clauses;
}

function matches(version, c) {
  const v = parse(version);
  if (c.op === '===') return version === c.version;
  const sameRelease = v.epoch === c.parsed.epoch && compareRelease(v.release, c.parsed.release) === 0;
  const prefix = (n) => v.epoch === c.parsed.epoch && c.parsed.release.slice(0, n).every((x, i) => (v.release[i] || 0) === x);
  // A local label (+cpu) only counts when the clause names one.
  const bare = c.parsed.local ? version : version.split('+')[0];
  if (c.op === '==' || c.op === '!=') {
    const equal = c.wildcard
      ? prefix(c.parsed.release.length)
      : compare(bare, c.version) === 0 && (!c.parsed.local || v.local === c.parsed.local);
    return c.op === '==' ? equal : !equal;
  }
  const d = compare(bare, c.version);
  if (c.op === '>=') return d >= 0;
  if (c.op === '<=') return d <= 0;
  if (c.op === '~=') return d >= 0 && prefix(c.parsed.release.length - 1);
  if (c.op === '>') return d > 0 && !(sameRelease && v.post !== null && c.parsed.post === null);
  return d < 0 && !(sameRelease && isPrerelease(version) && !isPrerelease(c.version));
}

/** The highest version pip would pick from `versions`, or undefined. */
function pick(versions, clauses, allowPre = false) {
  const fits = versions.filter((v) => parse(v) && clauses.every((c) => matches(v, c)));
  const named = clauses.some((c) => c.op !== '!=' && isPrerelease(c.version));
  const stable = fits.filter((v) => !isPrerelease(v));
  const pool = allowPre || named || !stable.length ? fits : stable;
  return pool.sort(compare).pop();
}

/** Whether one known version fits. Prereleases already chosen are accepted. */
const satisfies = (version, clauses) => Boolean(parse(version)) && clauses.every((c) => matches(version, c));

module.exports = { parse, compare, parseSpec, pick, satisfies, isPrerelease };
