'use strict';
// Splits a shell command into simple commands. Nothing is ever executed or expanded.
// Returns [{ words: [{ value, dynamic }], depth, heredocs: [string] }]
function split(command) {
  const out = [];
  const nested = []; // text inside $(...) and backticks, which the shell also runs
  let words = [], heredocs = [], pending = [];
  let word = null, depth = 0, skipNext = false, heredocNext = null;
  let i = 0;
  const s = String(command);

  const open = () => (word || (word = { value: '', dynamic: false }));
  function endWord() {
    if (!word) return;
    if (heredocNext) { pending.push({ tag: word.value, strip: heredocNext.strip, owner: heredocs }); heredocNext = null; }
    else if (skipNext) skipNext = false;
    else words.push(word);
    word = null;
  }
  function endCommand() {
    endWord();
    if (words.length) out.push({ words, depth, heredocs });
    words = []; heredocs = []; skipNext = false;
  }
  function substitution(closer) {
    let level = 1, inner = '';
    for (; i < s.length; i++) {
      if (closer === ')' && s[i] === '(') level++;
      if (s[i] === closer && --level === 0) break;
      inner += s[i];
    }
    i++;
    nested.push(inner);
    open().dynamic = true;
  }
  function dollar() {
    if (s[i + 1] === '(') { i += 2; substitution(')'); return true; }
    if (s[i] === '`') { i += 1; substitution('`'); return true; }
    return false;
  }
  function readHeredocs() {
    for (const h of pending) {
      const body = [];
      while (i < s.length) {
        let end = s.indexOf('\n', i);
        if (end === -1) end = s.length;
        const line = s.slice(i, end);
        i = end + 1;
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.tag) break;
        body.push(line);
      }
      h.owner.push(body.join('\n'));
    }
    pending = [];
  }

  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      open().value += s.slice(i + 1, end === -1 ? s.length : end);
      i = end === -1 ? s.length : end + 1;
    } else if (c === '"') {
      open(); i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && '"\\$`\n'.includes(s[i + 1])) { word.value += s[i + 1]; i += 2; }
        else if ((s[i] === '$' && s[i + 1] === '(') || s[i] === '`') dollar();
        else { if (s[i] === '$') word.dynamic = true; word.value += s[i++]; }
      }
      i++;
    } else if (c === '\\') {
      if (s[i + 1] !== '\n') open().value += s[i + 1] || '';
      i += 2;
    } else if ((c === '$' && s[i + 1] === '(') || c === '`') {
      dollar();
    } else if (c === '#' && !word) {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (c === ' ' || c === '\t') {
      endWord(); i++;
    } else if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
      endWord(); i += 2;
      const strip = s[i] === '-';
      if (strip) i++;
      heredocNext = { strip };
    } else if (c === '<' || c === '>' || (c === '&' && s[i + 1] === '>')) {
      if (word && /^\d+$/.test(word.value)) word = null;
      endWord();
      while (i < s.length && '<>&|'.includes(s[i])) i++;
      skipNext = true;
    } else if (';&|\n()'.includes(c)) {
      endCommand(); i++;
      if (c === '(') depth++;
      if (c === ')') depth = Math.max(0, depth - 1);
      if (c === '\n' && pending.length) readHeredocs();
    } else {
      if (c === '$' || c === '*' || c === '?') open().dynamic = true;
      open().value += c;
      i++;
    }
  }
  endCommand();
  for (const inner of nested) out.push(...split(inner).map((cmd) => ({ ...cmd, depth: cmd.depth + 1 })));
  return out;
}

module.exports = { split };
