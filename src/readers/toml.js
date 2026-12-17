'use strict';
// A small TOML reader for pyproject.toml and lockfiles. Throws on anything it does not understand.
// Numbers and dates are not needed here and are returned as numbers or plain strings.
const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

function parse(source) {
  const s = String(source);
  let i = 0;
  const root = Object.create(null);
  let table = root;
  const fail = () => { throw new Error(`bad TOML near line ${s.slice(0, i).split('\n').length}`); };

  function skip(newlines) {
    for (;;) {
      if (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || (newlines && s[i] === '\n')) i++;
      else if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; } else return;
    }
  }
  function string() {
    const q = s[i];
    const long = s.startsWith(q.repeat(3), i);
    i += long ? 3 : 1;
    if (long && s[i] === '\r') i++;
    if (long && s[i] === '\n') i++;
    let out = '';
    for (;;) {
      if (i >= s.length || (!long && s[i] === '\n')) fail();
      if (long ? s.startsWith(q.repeat(3), i) && s[i + 3] !== q : s[i] === q) break;
      if (q === '"' && s[i] === '\\') {
        const c = s[++i];
        if (c === 'u' || c === 'U') {
          const n = c === 'u' ? 4 : 8;
          out += String.fromCodePoint(parseInt(s.slice(i + 1, i + 1 + n), 16));
          i += n + 1;
        } else if (Object.hasOwn(ESCAPES, c)) { out += ESCAPES[c]; i++; }
        else if (long && /\s/.test(c)) { while (/\s/.test(s[i])) i++; } // line-ending backslash
        else fail();
      } else out += s[i++];
    }
    i += long ? 3 : 1;
    return out;
  }
  function key() {
    const parts = [];
    for (;;) {
      skip();
      if (s[i] === '"' || s[i] === "'") parts.push(string());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i, i + 200));
        if (!m) fail();
        parts.push(m[0]);
        i += m[0].length;
      }
      skip();
      if (s[i] !== '.') return parts;
      i++;
    }
  }
  function descend(from, parts) {
    let at = from;
    for (const part of parts) {
      if (at[part] === undefined) at[part] = Object.create(null);
      at = Array.isArray(at[part]) ? at[part][at[part].length - 1] : at[part];
      if (typeof at !== 'object') fail();
    }
    return at;
  }
  function assign(into) {
    const parts = key();
    if (s[i] !== '=') fail();
    i++;
    skip();
    descend(into, parts.slice(0, -1))[parts[parts.length - 1]] = value();
  }
  function value() {
    if (s[i] === '"' || s[i] === "'") return string();
    if (s[i] === '[') {
      i++;
      const list = [];
      for (;;) {
        skip(true);
        if (s[i] === ']') { i++; return list; }
        list.push(value());
        skip(true);
        if (s[i] === ',') i++;
        else if (s[i] !== ']') fail();
      }
    }
    if (s[i] === '{') {
      i++;
      const obj = Object.create(null);
      for (;;) {
        skip(true);
        if (s[i] === '}') { i++; return obj; }
        assign(obj);
        skip(true);
        if (s[i] === ',') i++;
        else if (s[i] !== '}') fail();
      }
    }
    let end = i;
    while (end < s.length && !',]}\n#'.includes(s[end])) end++;
    const word = s.slice(i, end).trim();
    i = end;
    if (word === 'true' || word === 'false') return word === 'true';
    if (/^[+-]?[\d_]+(\.[\d_]+)?([eE][+-]?\d+)?$/.test(word)) return Number(word.replace(/_/g, ''));
    if (/^\d{4}-\d\d-\d\d|^\d\d:\d\d|^0[xob]|^[+-]?(inf|nan)$/.test(word)) return word;
    return fail();
  }

  while (i < s.length) {
    skip(true);
    if (i >= s.length) break;
    if (s[i] === '[') {
      const array = s[i + 1] === '[';
      i += array ? 2 : 1;
      const parts = key();
      if (!s.startsWith(array ? ']]' : ']', i)) fail();
      i += array ? 2 : 1;
      if (array) {
        const parent = descend(root, parts.slice(0, -1));
        const name = parts[parts.length - 1];
        table = Object.create(null);
        (parent[name] || (parent[name] = [])).push(table);
      } else table = descend(root, parts);
    } else assign(table);
    skip();
    if (i < s.length && s[i] !== '\n') fail();
  }
  return root;
}

module.exports = { parse };
