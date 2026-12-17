'use strict';
// The part of npm's version rules this plugin needs. Unrecognised ranges return null,
// which callers treat as "not checked".
const VERSION = /^[v=\s]*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const PARTIAL = /^[v=]*(\d+|[xX*])(?:\.(\d+|[xX*])(?:\.(\d+|[xX*])(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?)?)?$/;

function parse(v) {
  const m = VERSION.exec(String(v).trim());
  return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : null;
}

function compare(a, b) {
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

function partial(text) {
  const m = PARTIAL.exec(text);
  if (!m) return null;
  const n = [];
  for (const part of m.slice(1, 4)) {
    if (part === undefined || /[xX*]/.test(part)) break;
    n.push(Number(part));
  }
  return { n, pre: n.length === 3 && m[4] ? `-${m[4]}` : '' };
}

const full = (n, pre = '') => `${n[0] || 0}.${n[1] || 0}.${n[2] || 0}${pre}`;
const bump = (n, at) => full([...n.slice(0, at), (n[at] || 0) + 1]);

function comparators(token) {
  const m = /^(\^|~>?|>=|<=|>|<|=)?(.*)$/.exec(token);
  const op = m[1] || '';
  const p = partial(m[2]);
  if (!p) return null;
  const len = p.n.length;
  const low = full(p.n, p.pre);
  if (len === 0) return op === '<' || op === '>' ? [['<', '0.0.0-0']] : [];
  if (op === '^') {
    let at = p.n.findIndex((x) => x !== 0);
    if (at === -1) at = len - 1;
    return [['>=', low], ['<', bump(p.n, at)]];
  }
  if (op === '~' || op === '~>') return [['>=', low], ['<', bump(p.n, len === 1 ? 0 : 1)]];
  if (op === '' || op === '=') {
    return len === 3 ? [['=', low]] : [['>=', low], ['<', bump(p.n, len - 1)]];
  }
  if (len === 3) return [[op, low]];
  if (op === '>') return [['>=', bump(p.n, len - 1)]];
  if (op === '<=') return [['<', bump(p.n, len - 1)]];
  return [[op, low]];
}

/** A list of alternatives, each a list of [op, version]. null if not understood. */
function parseRange(range) {
  const alternatives = [];
  for (const part of String(range).trim().split('||')) {
    const text = part.trim().replace(/(\^|~>?|>=|<=|>|<|=)\s+/g, '$1');
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
    const tokens = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : text.split(/\s+/).filter(Boolean);
    const set = [];
    for (const t of tokens) {
      const c = comparators(t);
      if (!c) return null;
      set.push(...c);
    }
    alternatives.push(set);
  }
  return alternatives;
}

function satisfies(version, range) {
  const v = parse(version);
  const alternatives = parseRange(range);
  if (!v || !alternatives) return false;
  return alternatives.some((set) => {
    const ok = set.every(([op, target]) => {
      const d = compare(version, target);
      return op === '=' ? d === 0 : op === '>' ? d > 0 : op === '>=' ? d >= 0 : op === '<' ? d < 0 : d <= 0;
    });
    // A prerelease only matches when the range names a prerelease of the same release.
    return ok && (!v.pre.length || set.some(([, t]) => parse(t).pre.length && full(parse(t).n) === full(v.n)));
  });
}

module.exports = { parse, compare, parseRange, satisfies };
