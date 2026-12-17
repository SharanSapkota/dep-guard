'use strict';
// Reads package.json, the lockfile and .npmrc. Never writes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PUBLIC = /^https?:\/\/registry\.(npmjs\.org|yarnpkg\.com)(\/|$)/;

function findUp(from, names) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    for (const name of names) if (fs.existsSync(path.join(dir, name))) return path.join(dir, name);
    if (dir === path.dirname(dir)) return null;
  }
}

function readJson(file) {
  return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function lockEntries(lock) {
  const entries = [];
  if (lock && lock.packages) {
    for (const [key, e] of Object.entries(lock.packages)) {
      const at = key.lastIndexOf('node_modules/');
      if (at === -1 || e.link) continue;
      entries.push({ name: e.name || key.slice(at + 13), version: e.version, resolved: e.resolved, deprecated: e.deprecated, top: key === `node_modules/${key.slice(at + 13)}`, inBundle: e.inBundle });
    }
  } else if (lock && lock.dependencies) {
    (function walk(deps, top) {
      for (const [name, e] of Object.entries(deps)) {
        entries.push({ name, version: e.version, resolved: e.resolved, top });
        if (e.dependencies) walk(e.dependencies, false);
      }
    })(lock.dependencies, true);
  }
  return entries;
}

function load(dir) {
  const manifestFile = findUp(dir, ['package.json']);
  const root = manifestFile ? path.dirname(manifestFile) : dir;
  const lockFile = findUp(root, ['npm-shrinkwrap.json', 'package-lock.json']);
  const project = { root, manifest: null, lock: null, entries: [], problems: [] };
  try { project.manifest = readJson(manifestFile); } catch { project.problems.push('package.json could not be read'); }
  try { project.lock = readJson(lockFile); } catch { project.problems.push('the lockfile could not be read'); }
  project.entries = lockEntries(project.lock);
  return project;
}

function dependencies(manifest) {
  const m = manifest || {};
  return Object.assign(Object.create(null), m.dependencies, m.devDependencies, m.optionalDependencies);
}

/** Which scopes (or '' for everything) come from somewhere other than the public registry. */
function privateRegistries(root, env) {
  const scopes = new Set();
  const note = (scope, url) => { if (url && !PUBLIC.test(url)) scopes.add(scope); };
  for (const file of [path.join(env.HOME || os.homedir(), '.npmrc'), path.join(root, '.npmrc')]) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:(@[^:\s]+):)?registry\s*=\s*["']?([^"'\s]+)/.exec(line);
      if (m) note(m[1] || '', m[2]);
    }
  }
  note('', env.npm_config_registry);
  return scopes;
}

module.exports = { load, dependencies, privateRegistries, PUBLIC };
