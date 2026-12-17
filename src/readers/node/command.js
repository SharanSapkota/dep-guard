'use strict';
// Finds the npm commands inside a shell command.
const path = require('node:path');
const { walk, HARMLESS } = require('../walk');

const INSTALL = new Set(['install', 'i', 'add', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'install-test', 'it']);
const UPDATE = new Set(['update', 'up', 'upgrade', 'udpate']);
const CI = new Set(['ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean', 'install-ci-test', 'cit']);
const VALUE_FLAGS = new Set(['--prefix', '-C', '--registry', '--workspace', '-w', '--tag', '--omit', '--include', '--cache',
  '--userconfig', '--globalconfig', '--loglevel', '--before', '--install-strategy', '--otp', '--script-shell', '--location', '--audit-level']);

const kind = (verb) => (INSTALL.has(verb) ? 'install' : UPDATE.has(verb) ? 'update' : CI.has(verb) ? 'ci' : null);

function parseNpm(args, inv) {
  const positional = [];
  let flagsDone = false;
  for (let i = 0; i < args.length; i++) {
    const { value, dynamic } = args[i];
    if (!flagsDone && value === '--') { flagsDone = true; continue; }
    if (!flagsDone && value.startsWith('-') && value.length > 1) {
      const eq = value.indexOf('=');
      const name = eq === -1 ? value : value.slice(0, eq);
      let arg = eq === -1 ? undefined : value.slice(eq + 1);
      if (arg === undefined && VALUE_FLAGS.has(name) && args[i + 1]) arg = args[++i].value;
      if (name === '--prefix' || name === '-C') inv.dir = path.resolve(inv.dir, arg || '.');
      if (name === '--registry') inv.registry = arg;
      if (name === '--force' || name === '-f') inv.force = true;
      if (name === '-g' || name === '--global' || (name === '--location' && arg === 'global')) inv.global = true;
      continue;
    }
    positional.push({ value, dynamic });
  }
  const verb = positional.length ? positional[0].value : '';
  if (verb === 'audit') return positional.some((p) => p.value === 'fix') && inv.force ? { ...inv, verb: 'force-fix', specs: [] } : null;
  const k = kind(verb);
  return k ? { ...inv, verb: k, specs: positional.slice(1) } : null;
}

function visit({ head, words, rest, assignments, fromStdin, dir, dirKnown }) {
  const base = { dir, dirKnown, specs: [] };
  if (head === 'npm') {
    const registry = assignments.find(([n]) => /^npm_config_(?:@[^:]+:)?registry$/i.test(n));
    return parseNpm(rest, { ...base, registry: registry && registry[1], fromStdin });
  }
  if (HARMLESS.has(head)) return null;
  const at = words.findIndex((w, i) => i > 0 && path.basename(w.value) === 'npm');
  const hidden = (at !== -1 && words[at + 1] && kind(words[at + 1].value))
    || (words[0].dynamic && /npm/i.test(words[0].value) && rest[0] && kind(rest[0].value));
  return hidden ? { ...base, verb: 'unreadable' } : null;
}

const analyse = (command, dir) => walk(command, dir, visit);

module.exports = { analyse };
