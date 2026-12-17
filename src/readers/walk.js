'use strict';
// Walks a shell command the way the shell would: cd, wrappers, bash -c, virtualenv activation.
// Shared by the readers; each one decides what to do with a simple command.
const os = require('node:os');
const path = require('node:path');
const { split } = require('./shell');

const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', '}']);
const WRAPPERS = { sudo: ['-u', '-g'], env: ['-u'], nohup: [], time: [], command: [], exec: [], nice: ['-n'], timeout: ['-s', '-k'], stdbuf: [], corepack: [], xargs: ['-I', '-n', '-P'] };
const HARMLESS = new Set(['echo', 'printf', 'grep', 'rg', 'git', 'man', 'which', 'type', 'cat']);
const ASSIGNMENT = /^([A-Za-z_][\w@:/.-]*?)\+?=(.*)$/;

const expand = (dir, target) => path.resolve(dir, target.replace(/^~(?=$|\/)/, os.homedir()));

/** visit({ head, words, rest, assignments, fromStdin, dir, dirKnown, venv }) returns an item or null. */
function walk(command, startDir, visit, depthLeft = 3) {
  const found = [];
  let dir = startDir, dirKnown = true, venv = null;
  const stack = [];
  const recurse = (text) => { if (depthLeft > 0) found.push(...walk(text, dir, visit, depthLeft - 1)); };

  for (const cmd of split(command)) {
    // Leaving a subshell undoes any cd made inside it.
    while (stack.length && stack[stack.length - 1].depth > cmd.depth) ({ dir, dirKnown } = stack.pop());
    while (stack.length < cmd.depth) stack.push({ depth: stack.length + 1, dir, dirKnown });

    const words = cmd.words.slice();
    const assignments = [];
    let fromStdin = false;
    for (;;) {
      const w = words[0];
      if (!w) break;
      const name = path.basename(w.value);
      const assigned = ASSIGNMENT.exec(w.value);
      if (KEYWORDS.has(w.value)) words.shift();
      else if (assigned) { assignments.push([assigned[1], assigned[2]]); words.shift(); }
      else if (Object.hasOwn(WRAPPERS, name)) {
        words.shift();
        if (name === 'xargs') fromStdin = true;
        while (words[0] && words[0].value.startsWith('-')) {
          const flag = words.shift().value;
          if (WRAPPERS[name].includes(flag)) words.shift();
        }
        if (name === 'timeout') words.shift();
      } else break;
    }
    if (!words.length) continue;

    const head = path.basename(words[0].value);
    const rest = words.slice(1);
    if (head === 'cd' || head === 'pushd') {
      const target = rest.find((w) => !w.value.startsWith('-'));
      if (target && target.dynamic) dirKnown = false;
      else dir = expand(dir, target ? target.value : os.homedir());
    } else if (head === 'source' || words[0].value === '.') {
      const script = rest[0] && !rest[0].dynamic && rest[0].value;
      if (script && /(^|\/)bin\/activate$/.test(script)) venv = path.dirname(path.dirname(expand(dir, script)));
    } else if (['bash', 'sh', 'zsh'].includes(head)) {
      const at = rest.findIndex((w) => /^-[a-z]*c$/.test(w.value));
      if (at !== -1 && rest[at + 1]) recurse(rest[at + 1].value);
      cmd.heredocs.forEach(recurse);
    } else if (head === 'eval') {
      recurse(rest.map((w) => w.value).join(' '));
    } else {
      const item = visit({ head, words, rest, assignments, fromStdin, dir, dirKnown, venv });
      if (item) found.push(item);
    }
  }
  return found;
}

module.exports = { walk, HARMLESS, expand };
