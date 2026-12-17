'use strict';
// Finds the pip, uv and poetry commands inside a shell command.
const path = require('node:path');
const { walk, HARMLESS, expand } = require('../walk');

const PIP = /^pip(\d+(\.\d+)*)?$/;
const PYTHON = /^(python|pypy)(\d+(\.\d+)*)?$|^py$/;
const SHORT_VALUE = new Set(['r', 'c', 'e', 't', 'i', 'f', 'C', 'p', 'P']);
const LONG_VALUE = new Set(['--requirement', '--constraint', '--editable', '--target', '--index-url', '--extra-index-url', '--find-links',
  '--config-settings', '--platform', '--python-version', '--only-binary', '--no-binary', '--prefix', '--root', '--src', '--progress-bar',
  '--upgrade-strategy', '--global-option', '--proxy', '--retries', '--timeout', '--trusted-host', '--cert', '--client-cert', '--cache-dir',
  '--log', '--report', '--implementation', '--abi', '--python', '--exists-action', '--use-feature', '--use-deprecated', '--group',
  // uv
  '--index', '--default-index', '--upgrade-package', '--overrides', '--excludes', '--extra', '--index-strategy', '--keyring-provider',
  '--resolution', '--prerelease', '--exclude-newer', '--link-mode', '--directory', '--project', '--config-file', '--cache-dir', '--color']);
const ALIAS = { '--requirement': 'r', '--constraint': 'c', '--editable': 'e', '--index-url': 'i', '--find-links': 'f', '--upgrade': 'U' };

function parsePip(args, inv) {
  let verb = null;
  let flagsDone = false;
  const option = (name, value) => {
    const key = ALIAS[name] || name.replace(/^-(?=[^-])/, '');
    if (key === 'r') inv.requirements.push(value);
    else if (key === 'c') inv.constraints.push(value);
    else if (key === 'e') inv.editable.push(value);
    else if (key === 'i' || key === 'f' || ['--extra-index-url', '--index', '--default-index'].includes(key)) inv.indexes.push(value);
    else if (key === 'U' || key === '--force-reinstall' || key === 'P' || key === '--upgrade-package') inv.upgrade = true;
    else if ((key === 'p' || key === '--python') && value && /\/bin\/python[\d.]*$/.test(value.value)) inv.venv = path.dirname(path.dirname(expand(inv.dir, value.value)));
    else if (key === '--pre') inv.pre = true;
    else if (key === '--python-version') inv.pythonVersion = value;
  };

  for (let i = 0; i < args.length; i++) {
    const { value, dynamic } = args[i];
    const next = () => (args[i + 1] ? args[++i] : { value: '', dynamic: false });
    if (!flagsDone && value === '--') { flagsDone = true; continue; }
    if (!flagsDone && value.startsWith('--')) {
      const eq = value.indexOf('=');
      const name = eq === -1 ? value : value.slice(0, eq);
      let arg = eq === -1 ? undefined : { value: value.slice(eq + 1), dynamic };
      if (arg === undefined && LONG_VALUE.has(name)) arg = next();
      option(name, arg);
    } else if (!flagsDone && value.startsWith('-') && value.length > 1) {
      // Short options can be joined: -qU, -rfile.txt
      for (let j = 1; j < value.length; j++) {
        const letter = value[j];
        if (SHORT_VALUE.has(letter)) {
          option(`-${letter}`, j + 1 < value.length ? { value: value.slice(j + 1), dynamic } : next());
          break;
        }
        option(`-${letter}`);
      }
    } else if (verb === null) {
      verb = value;
    } else {
      inv.specs.push({ value, dynamic });
    }
  }
  return verb === 'install' ? inv : null;
}

// Options that take a value, for "uv add", "uv sync" and "uv run".
const UV_VALUE = new Set([...LONG_VALUE, '--requirements', '--constraints', '--marker', '--optional', '--group', '--bounds', '--rev', '--tag', '--branch',
  '--package', '--script', '--no-install-package', '--upgrade-group', '--python', '--allow-insecure-host', '--with', '--with-requirements',
  '--with-editable', '--env-file', '--no-group', '--only-group', '--no-extra', '--python-preference', '--refresh-package', '--reinstall-package']);
const UV_SHORT_VALUE = new Set(['r', 'c', 'm', 'i', 'f', 'p', 'P', 'C', 'w']);
const UV_GLOBAL_VALUE = new Set(['--directory', '--project', '--cache-dir', '--config-file', '--color', '--python', '-p', '--python-preference', '--allow-insecure-host']);

function parseUv(args, inv) {
  inv.tool = 'uv';
  inv.projectDir = inv.dir;
  const setDirectory = (name, value) => {
    if (!value) return;
    if (name === '--directory') inv.dir = inv.projectDir = expand(inv.dir, value.value);
    if (name === '--project') inv.projectDir = expand(inv.dir, value.value);
  };
  let i = 0;
  const readOption = () => {
    const { value, dynamic } = args[i];
    const eq = value.indexOf('=');
    const long = value.startsWith('--');
    const name = long ? (eq === -1 ? value : value.slice(0, eq)) : value.slice(0, 2);
    let arg;
    if (long && eq !== -1) arg = { value: value.slice(eq + 1), dynamic };
    else if (!long && value.length > 2) arg = { value: value.slice(2), dynamic };
    else if (long ? UV_VALUE.has(name) : UV_SHORT_VALUE.has(name.slice(1))) arg = args[++i];
    setDirectory(name, arg);
    return [name, arg];
  };

  // uv [global options] <command>
  for (; i < args.length && args[i].value.startsWith('-'); i++) {
    const name = args[i].value.split('=')[0];
    if (args[i].value.includes('=')) setDirectory(name, { value: args[i].value.slice(name.length + 1) });
    else if (UV_GLOBAL_VALUE.has(name)) setDirectory(name, args[++i]);
  }
  const command = args[i] && args[i].value;
  i++;

  if (command === 'pip') {
    const rest = args.slice(i);
    const at = rest.findIndex((w) => w.value === 'install' || w.value === 'sync');
    if (at === -1) return null;
    if (rest[at].value === 'install') return parsePip(rest, inv);
    // "uv pip sync a.txt b.txt": the arguments are requirements files.
    const parsed = parsePip([{ value: 'install' }, ...rest.slice(0, at), ...rest.slice(at + 1)], inv);
    parsed.requirements.push(...parsed.specs.splice(0));
    return parsed;
  }
  if (!['add', 'sync', 'run'].includes(command)) return null;
  inv.verb = command;

  const withs = [];
  for (; i < args.length; i++) {
    const { value } = args[i];
    if (value === '--' && command !== 'run') continue;
    if (value.startsWith('-') && value.length > 1 && value !== '--') {
      const [name, arg] = readOption();
      if (name === '-U' || name === '--upgrade' || name === '-P' || name === '--upgrade-package' || name === '--upgrade-group') inv.upgrade = true;
      else if (name === '--frozen' || name === '--locked') inv.frozen = true;
      else if (['--index', '--default-index', '-i', '--index-url', '--extra-index-url', '-f', '--find-links'].includes(name) && arg) inv.indexes.push({ value: arg.value.replace(/^[\w-]+=/, ''), dynamic: arg.dynamic });
      else if ((name === '-r' || name === '--requirements' || name === '--with-requirements') && arg) inv.requirements.push(arg);
      else if ((name === '-c' || name === '--constraints') && arg) inv.constraints.push(arg);
      else if ((name === '--with' || name === '-w') && arg) withs.push(...arg.value.split(',').map((v) => ({ value: v, dynamic: arg.dynamic })));
      else if (name === '--with-editable' && arg) inv.editable.push(arg);
      else if (name === '--pre') inv.pre = true;
    } else if (command === 'run') {
      break; // the rest belongs to the program being run
    } else {
      inv.specs.push(args[i]);
    }
  }
  if (command !== 'run') return inv;
  if (args.slice(i).some((w, n, all) => /^pip[\d.]*$/.test(path.basename(w.value)) && all[n + 1] && all[n + 1].value === 'install')) {
    return { unreadable: true, dir: inv.dir, specs: [], requirements: [] };
  }
  inv.specs = withs;
  return withs.length || inv.requirements.length || inv.editable.length ? inv : null;
}

const POETRY_VALUE = new Set(['-G', '--group', '-E', '--extras', '--optional', '--python', '--platform', '--markers', '--source', '-P', '--project', '-C', '--directory', '--with', '--without', '--only']);

function parsePoetry(args, inv) {
  inv.tool = 'poetry';
  inv.projectDir = inv.dir;
  let command = null;
  for (let i = 0; i < args.length; i++) {
    const { value } = args[i];
    if (value.startsWith('-') && value.length > 1) {
      const [name, inline] = value.split(/=(.*)/);
      const arg = inline !== undefined ? { value: inline, dynamic: args[i].dynamic } : POETRY_VALUE.has(name) ? args[++i] : undefined;
      if ((name === '-C' || name === '--directory') && arg) inv.dir = inv.projectDir = expand(inv.dir, arg.value);
      else if ((name === '-P' || name === '--project') && arg) inv.projectDir = expand(inv.dir, arg.value);
      else if (name === '--source' && arg) inv.indexes.push(arg);
      else if (name === '--allow-prereleases') inv.pre = true;
      continue;
    }
    if (command === null) command = value;
    else if (command === 'self' && !inv.verb) { if (value !== 'add') return null; inv.verb = 'self'; }
    else inv.specs.push(args[i]);
    if (command === 'run') {
      const after = args.slice(i + 1);
      const installs = after.some((w, n) => after[n + 1] && ((/^pip[\d.]*$/.test(path.basename(w.value)) && after[n + 1].value === 'install') || (/^(uv|poetry)$/.test(w.value) && after[n + 1].value === 'add')));
      return installs ? { unreadable: true, dir: inv.dir, specs: [], requirements: [] } : null;
    }
  }
  if (['add', 'install', 'update', 'sync'].includes(command)) inv.verb = command;
  return inv.verb ? inv : null;
}

function visit({ head, words, rest, assignments, fromStdin, dir, dirKnown, venv }) {
  const inv = {
    dir, dirKnown, fromStdin, venv, specs: [], requirements: [], constraints: [], editable: [], indexes: [],
  };
  for (const [name, value] of assignments) {
    if (!/^(PIP|UV)_(INDEX_URL|EXTRA_INDEX_URL|FIND_LINKS|DEFAULT_INDEX|INDEX)$/.test(name)) continue;
    for (const url of value.split(/\s+/).filter(Boolean)) inv.indexes.push({ value: url.replace(/^[\w-]+=/, ''), dynamic: false });
  }
  const fromBin = () => {
    const program = words[0].value;
    if (program.includes('/') && path.basename(path.dirname(program)) === 'bin') inv.venv = path.dirname(path.dirname(expand(dir, program)));
  };

  if (PIP.test(head)) { fromBin(); return parsePip(rest, inv); }
  if (head === 'uv') return parseUv(rest, inv);
  if (head === 'poetry') return parsePoetry(rest, inv);
  if (PYTHON.test(head)) {
    if (rest[0] && rest[0].value === '-m' && rest[1] && rest[1].value === 'uv') return parseUv(rest.slice(2), inv);
    if (rest[0] && rest[0].value === '-m' && rest[1] && rest[1].value === 'poetry') return parsePoetry(rest.slice(2), inv);
    const at = rest.findIndex((w) => w.value === '-m' || w.value === '-mpip');
    if (at === -1) return null;
    const after = rest[at].value === '-mpip' ? rest.slice(at + 1) : rest[at + 1] && rest[at + 1].value === 'pip' ? rest.slice(at + 2) : null;
    if (!after) return null;
    fromBin();
    return parsePip(after, inv);
  }
  if (HARMLESS.has(head)) return null;
  // pip behind something we do not read: uv, poetry run, docker exec, ssh...
  const isPip = (w) => PIP.test(path.basename(w.value));
  const hidden = words.some((w, i) => {
    const next = words[i + 1] && words[i + 1].value;
    if (!next || (i === 0 && !w.dynamic)) return false;
    return ((isPip(w) || (w.dynamic && /pip/i.test(w.value))) && next === 'install') || (path.basename(w.value) === 'uv' && ['add', 'sync', 'pip'].includes(next))
      || (path.basename(w.value) === 'poetry' && ['add', 'install', 'update', 'sync'].includes(next));
  });
  return hidden ? { unreadable: true, dir, specs: [], requirements: [] } : null;
}

const analyse = (command, dir) => walk(command, dir, visit);

module.exports = { analyse };
