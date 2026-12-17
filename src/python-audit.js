'use strict';
// After a requirements file, pyproject.toml, uv.lock or poetry.lock changes: what npm audit and npm outdated do, for pinned Python packages.
const fs = require('node:fs');
const path = require('node:path');
const { createHttp } = require('./checker/http');
const { checkPackages } = require('./checker/osv');
const { describe, clean } = require('./decision/decide');
const requirements = require('./readers/python/requirements');
const versions = require('./readers/python/versions');
const { lookup } = require('./readers/python/registry');
const uv = require('./readers/python/uv');
const poetry = require('./readers/python/poetry');
const { majorKey } = require('./version');

const MAX_OUTDATED = 30;
const LOCKS = { 'uv.lock': uv, 'poetry.lock': poetry };

/** Which tool owns this pyproject.toml. */
function readerFor(dir) {
  const has = (f) => fs.existsSync(path.join(dir, f));
  if (has('uv.lock')) return uv;
  if (has('poetry.lock')) return poetry;
  const project = uv.load(dir).pyproject;
  return project && project.tool && project.tool.poetry ? poetry : uv;
}

async function pythonReport(files, options = {}) {
  const getJson = createHttp({ deadlineMs: 40000, ...options });
  const pins = new Map();
  const problems = [];
  let unpinned = 0, custom = false;
  const notes = [];
  const direct = new Set();
  const pin = (name, version) => pins.set(`${name}@${version}`, { ecosystem: 'PyPI', name, version });
  const lockChanged = files.some((f) => Object.hasOwn(LOCKS, path.basename(f)));
  for (const file of files) {
    const base = path.basename(file);
    if (Object.hasOwn(LOCKS, base) || base === 'pyproject.toml') {
      const reader = LOCKS[base] || readerFor(path.dirname(file));
      const lockName = reader === poetry ? 'poetry.lock' : 'uv.lock';
      const project = reader.load(path.dirname(file));
      problems.push(...project.problems);
      project.declared.forEach((d) => direct.add(d.name));
      if (base === 'pyproject.toml' && project.lock) {
        if (!lockChanged) notes.push(`${lockName} did not change, so new entries in pyproject.toml are NOT CHECKED until they are locked.`);
        continue;
      }
      if (base === 'pyproject.toml') {
        custom = custom || (reader === uv && uv.customIndex(options.env || process.env, project));
        for (const d of project.declared) {
          const version = !d.external && requirements.pinned(d.spec);
          if (version) pin(d.name, version);
          else unpinned++;
        }
        continue;
      }
      for (const e of project.entries) {
        if (e.kind === 'public' && versions.parse(e.version || '')) pin(e.name, e.version);
        else if (e.kind === 'other') problems.push(`${e.name} is not from the public index`);
      }
      for (const name of direct) {
        const old = options.previous && options.previous[name];
        const now = project.entries.find((e) => e.name === name);
        if (old && now && now.version && majorKey(old) !== majorKey(now.version)) {
          notes.push(`${lockName} changed the major version of ${name}: ${clean(old, 30)} -> ${clean(now.version, 30)}. Confirm the user agreed to this.`);
        }
      }
      continue;
    }
    const read = requirements.readFile(file);
    problems.push(...read.problems);
    custom = custom || read.indexes.length > 0;
    for (const e of read.entries) {
      const version = requirements.pinned(e.spec);
      if (version) pin(e.name, version);
      else unpinned++;
    }
  }
  const names = [...new Set(files.map((f) => path.basename(f)))].join(', ');
  if (custom) return [`Python check of ${names}: NOT CHECKED, a custom package index is in use.`];
  if (!pins.size && !unpinned && !problems.length) return notes;

  const packages = [...pins.values()];
  const { findings, errors } = await checkPackages(getJson, packages);
  const lines = [`Python check of ${names}: ${packages.length} pinned package(s), ${findings.length} known problem(s).`];
  if (errors.length) lines.push(`Vulnerability check FAILED (${clean(errors[0], 160)}). Do not treat this as safe.`);
  const order = { CRITICAL: 4, HIGH: 3, UNKNOWN: 2, MODERATE: 1, LOW: 0 };
  findings.sort((a, b) => (b.malware - a.malware) || (order[b.severity] - order[a.severity]));
  lines.splice(0, 0, ...notes);
  lines.push(...findings.slice(0, 15).map((f) => `- ${describe(f)}`));
  if (findings.length > 15) lines.push(`- ...and ${findings.length - 15} more`);
  if (unpinned) lines.push(`${unpinned} package(s) without an exact "==" version were NOT CHECKED.`);
  for (const problem of problems.slice(0, 5)) lines.push(`NOT CHECKED: ${clean(problem, 160)}`);

  const behind = [];
  let failed = 0;
  const directFirst = [...packages].sort((a, b) => direct.has(b.name) - direct.has(a.name));
  await Promise.all(directFirst.slice(0, MAX_OUTDATED).map(async ({ name, version }) => {
    try {
      const info = await lookup(getJson, name);
      const all = info ? Object.keys(info.releases).filter((v) => !info.releases[v].yanked) : [];
      const latest = versions.pick(all, []);
      if (latest && versions.parse(version) && versions.compare(latest, version) > 0) {
        behind.push(`- ${name}: current ${clean(version, 30)}, latest ${clean(latest, 30)}${majorKey(latest) !== majorKey(version) ? ' (latest is a MAJOR upgrade)' : ''}`);
      }
    } catch {
      failed++;
    }
  }));
  lines.push(`Outdated: ${behind.length} package(s) behind.`, ...behind.sort().slice(0, 15));
  if (failed) lines.push(`Could not check ${failed} package(s) for newer versions.`);
  if (packages.length > MAX_OUTDATED) lines.push(`Only the first ${MAX_OUTDATED} were checked for newer versions.`);
  return lines;
}

module.exports = { pythonReport };
