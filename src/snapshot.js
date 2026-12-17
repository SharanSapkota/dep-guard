'use strict';
// Remembers the package files before a tool runs, so changes can be spotted afterwards.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { dataDir } = require('./checker/http');
const project = require('./readers/node/project');
const uv = require('./readers/python/uv');
const poetry = require('./readers/python/poetry');

const FILES = ['package.json', 'package-lock.json'];
const PYTHON_FILES = /^(requirements[\w.-]*\.txt|pyproject\.toml|uv\.lock|poetry\.lock)$/i;
const isPythonFile = (file) => PYTHON_FILES.test(path.basename(file))
  || (path.basename(path.dirname(file)) === 'requirements' && file.endsWith('.txt'));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const hashOf = (file) => {
  try { return sha(fs.readFileSync(file)); } catch { return null; }
};

function pythonFiles(dir) {
  const list = (d) => { try { return fs.readdirSync(d).map((f) => path.join(d, f)); } catch { return []; } };
  return [...list(dir), ...list(path.join(dir, 'requirements'))].filter(isPythonFile).sort();
}

function capture(dir) {
  const hashes = FILES.map((f) => hashOf(path.join(dir, f)));
  const python = Object.fromEntries(pythonFiles(dir).map((f) => [f, hashOf(f)]));
  let deps = {};
  try { deps = project.dependencies(JSON.parse(fs.readFileSync(path.join(dir, FILES[0]), 'utf8'))); } catch { /* none */ }
  const locked = {};
  for (const [file, reader] of [['uv.lock', uv], ['poetry.lock', poetry]]) {
    try {
      for (const e of reader.lockEntries(uv.readToml(path.join(dir, file)))) if (e.kind === 'public') locked[e.name] = e.version;
    } catch { /* no readable lockfile */ }
  }
  return { dir, hashes, deps, python, locked };
}

function watchedDirs(input, extra = []) {
  const file = input.tool_input && input.tool_input.file_path;
  if (file) return FILES.includes(path.basename(file)) || isPythonFile(file) ? [path.dirname(file)] : [];
  const roots = [input.cwd, ...extra].filter(Boolean).map((d) => project.load(d).root);
  return [...new Set([...roots, ...extra])];
}

const fileFor = (input, env) => path.join(dataDir(env), 'state', `${sha(`${input.session_id}/${input.tool_use_id}`)}.json`);

function save(input, dirs, env) {
  if (!dirs.length) return;
  const file = fileFor(input, env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(dirs.map(capture)), { mode: 0o600 });
}

/** The directories whose package files differ from the saved snapshot. */
function changes(input, env) {
  const file = fileFor(input, env);
  let before;
  try { before = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  fs.rmSync(file, { force: true });
  return before
    .map((b) => ({ before: b, after: capture(b.dir) }))
    .map((c) => ({
      ...c,
      node: c.before.hashes.join() !== c.after.hashes.join(),
      changed: Object.keys(c.after.python).filter((f) => c.before.python[f] !== c.after.python[f]),
    }))
    .filter((c) => c.node || c.changed.length);
}

module.exports = { watchedDirs, save, changes };
