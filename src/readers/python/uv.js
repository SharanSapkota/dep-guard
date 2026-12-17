'use strict';
// Reads a uv project: pyproject.toml, uv.lock and uv's index settings. Never writes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const toml = require('../toml');
const { parseRequirement, normalise } = require('./requirements');
const { PUBLIC } = require('./environment');

const LIMIT = 10 * 1024 * 1024;

function readToml(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  if (text.length > LIMIT) throw new Error('too large');
  return toml.parse(text);
}

function findRoot(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'uv.lock'))) return dir;
    if (dir === path.dirname(dir)) break;
  }
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'pyproject.toml'))) return dir;
    if (dir === path.dirname(dir)) return path.resolve(from);
  }
}

/** uv.lock packages: kind is 'public', 'local' (your own code) or 'other'. */
function lockEntries(lock) {
  return ((lock && lock.package) || []).map((p) => {
    const source = p.source || {};
    const kind = source.virtual !== undefined || source.editable !== undefined ? 'local'
      : source.registry && PUBLIC.test(source.registry) ? 'public' : 'other';
    return { name: normalise(String(p.name)), version: p.version && String(p.version), kind };
  });
}

/** Direct dependencies listed in pyproject.toml. */
function declared(pyproject) {
  const project = (pyproject && pyproject.project) || {};
  const uv = (pyproject && pyproject.tool && pyproject.tool.uv) || {};
  const lines = [
    ...(project.dependencies || []),
    ...Object.values(project['optional-dependencies'] || {}).flat(),
    ...Object.values((pyproject && pyproject['dependency-groups']) || {}).flat(),
    ...(uv['dev-dependencies'] || []),
  ].filter((line) => typeof line === 'string'); // {include-group = ...} entries are covered by their own group
  const elsewhere = new Set(Object.keys(uv.sources || {}).map(normalise));
  return lines.map((line) => {
    const requirement = parseRequirement(line);
    if (!requirement || elsewhere.has(requirement.name)) return { line, name: requirement && requirement.name, spec: '', external: true };
    return { line, ...requirement };
  });
}

function load(dir) {
  const root = findRoot(dir);
  const out = { root, pyproject: null, lock: null, entries: [], declared: [], problems: [] };
  try { out.pyproject = readToml(path.join(root, 'pyproject.toml')); } catch { out.problems.push('pyproject.toml could not be read'); }
  try { out.lock = readToml(path.join(root, 'uv.lock')); } catch { out.problems.push('uv.lock could not be read'); }
  try {
    out.entries = lockEntries(out.lock);
    out.declared = declared(out.pyproject);
  } catch {
    out.problems.push('pyproject.toml or uv.lock has an unexpected layout');
  }
  return out;
}

function customIndex(env, project) {
  const bad = (url) => typeof url === 'string' && url && !PUBLIC.test(url.replace(/^[\w-]+=/, ''));
  if ([env.UV_INDEX_URL, env.UV_DEFAULT_INDEX, env.UV_FIND_LINKS].some(bad)) return true;
  if ([env.UV_INDEX, env.UV_EXTRA_INDEX_URL].some((list) => String(list || '').split(/\s+/).some(bad))) return true;
  const check = (s) => Boolean(s) && [
    s['index-url'], ...[].concat(s['extra-index-url'] || [], s['find-links'] || []),
    ...[].concat(s.index || []).map((entry) => entry.url),
  ].some(bad);
  const home = env.HOME || os.homedir();
  const settings = [project.pyproject && project.pyproject.tool && project.pyproject.tool.uv];
  for (const file of [path.join(project.root, 'uv.toml'), path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'uv/uv.toml'), '/etc/uv/uv.toml']) {
    try { settings.push(readToml(file)); } catch { return true; } // unreadable settings: do not guess
  }
  return settings.some((s) => s && (check(s) || check(s.pip)));
}

module.exports = { load, lockEntries, customIndex, readToml };
