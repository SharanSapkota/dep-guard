'use strict';
// The Python reader: command + requirements files -> exact packages, plus facts about them.
const fs = require('node:fs');
const path = require('node:path');
const { analyse } = require('./command');
const versions = require('./versions');
const requirements = require('./requirements');
const environment = require('./environment');
const uv = require('./uv');
const poetry = require('./poetry');
const { lookup } = require('./registry');
const { expand } = require('../walk');
const { majorKey } = require('../../version');

const NEW_PACKAGE_DAYS = 30;
const NEW_VERSION_DAYS = 3;
const MAX_LOOKUPS = 100;

function findVenv(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.venv', 'pyvenv.cfg'))) return path.join(dir, '.venv');
    if (dir === path.dirname(dir)) return null;
  }
}

/** `options` are alternatives: the newest release that fits any of them wins. */
function pickRelease(info, options, settings) {
  return options.map((clauses) => pickOne(info, clauses, settings)).filter(Boolean).sort(versions.compare).pop();
}

function pickOne(info, clauses, { allowPre, python }) {
  const all = Object.keys(info.releases);
  const fitsPython = (v) => {
    const wanted = python && info.releases[v].requiresPython && versions.parseSpec(info.releases[v].requiresPython);
    return !wanted || versions.satisfies(python, wanted);
  };
  const usable = all.filter(fitsPython);
  const chosen = versions.pick(usable.filter((v) => !info.releases[v].yanked), clauses, allowPre);
  // pip installs a yanked release only when it is asked for exactly.
  if (chosen || !clauses.some((c) => c.op === '==' || c.op === '===')) return chosen;
  return versions.pick(usable, clauses, true);
}

async function read(command, cwd, { getJson, env = process.env, now = Date.now, python } = {}) {
  const invocations = analyse(command, cwd);
  const packages = new Map();
  const facts = [];
  const unchecked = (detail) => facts.push({ type: 'unchecked', detail });
  const add = (name, version) => packages.set(`${name}@${version}`, { ecosystem: 'PyPI', name, version });
  const wanted = [];
  const dirs = new Set();

  for (const inv of invocations) {
    if (inv.unreadable) { unchecked('a pip command is wrapped in a way dep-guard cannot read'); continue; }
    dirs.add(inv.dir);
    if (inv.tool === 'poetry') {
      poetry.plan(inv, {
        add,
        unchecked,
        dirs,
        want: ({ any, ...w }) => wanted.push({ ...w, options: any.map(versions.parseSpec), spec: any.length === 1 ? any[0] : any.join(' || '), keeps: null, venv: null }),
      });
      continue;
    }
    const project = inv.tool === 'uv' ? uv.load(inv.projectDir) : null;
    if (project) dirs.add(project.root);
    // uv uses the project's .venv without it being activated.
    const venv = inv.venv || env.VIRTUAL_ENV || (inv.tool === 'uv' ? findVenv(inv.projectDir) : null);
    // "uv add" and "uv sync" work from the lockfile; pip works from what is installed.
    const locked = Boolean(inv.verb);
    const here = (word) => expand(inv.dir, word);
    const have = locked ? new Map() : environment.installed(venv);
    if (locked) for (const e of project.entries) {
      if (e.version && (!have.has(e.name) || versions.compare(e.version, have.get(e.name)) > 0)) have.set(e.name, e.version);
    }
    const entries = [];
    const constraints = [];
    const indexes = inv.indexes.map((w) => (w.dynamic ? '' : w.value));
    if (inv.fromStdin) unchecked('package names are passed in through xargs');
    if (!inv.dirKnown && (inv.requirements.length || inv.constraints.length)) unchecked('the folder this runs in depends on a shell variable');

    for (const [list, asConstraint] of [[inv.requirements, false], [inv.constraints, true]]) {
      for (const word of list) {
        if (word.dynamic || /:\/\//.test(word.value)) { unchecked(`the requirements file "${word.value}" cannot be read in advance`); continue; }
        const file = requirements.readFile(here(word.value), undefined, asConstraint);
        entries.push(...file.entries.map((e) => ({ ...e, fromFile: true })));
        constraints.push(...file.constraints);
        indexes.push(...file.indexes);
        file.problems.forEach(unchecked);
        file.files.forEach((f) => dirs.add(path.dirname(f)));
      }
    }
    if (entries.some((e) => e.fromFile)) facts.push({ type: 'info', detail: 'Only the packages listed in the requirements file were checked, not what they depend on.' });
    for (const word of inv.editable) unchecked(`editable install "${word.value}" is not a registry package`);
    for (const word of inv.specs) {
      if (word.dynamic) { unchecked(`"${word.value}" depends on a shell variable or wildcard`); continue; }
      const req = requirements.parseRequirement(word.value);
      if (req) entries.push(req);
      else unchecked(`"${word.value}" is a file, folder, URL or Git source, not a registry package`);
    }

    if (inv.verb === 'sync') {
      if (inv.upgrade) unchecked('upgrading picks new versions that are not known in advance');
      project.problems.forEach(unchecked);
      const skipped = project.entries.filter((e) => e.kind === 'other' || (e.kind === 'public' && !versions.parse(e.version || '')));
      if (skipped.length) unchecked(`${skipped.length} locked package(s) are not from the public index: ${skipped.slice(0, 4).map((e) => e.name).join(', ')}`);
      for (const e of project.entries) if (e.kind === 'public' && versions.parse(e.version || '')) add(e.name, e.version);
      if (inv.frozen) continue;
      // Anything in pyproject.toml that the lockfile does not cover yet.
      for (const d of project.declared) {
        const clauses = versions.parseSpec(d.spec);
        const covered = project.entries.some((e) => e.name === d.name && (d.external || (clauses && e.version && versions.satisfies(e.version, clauses))));
        if (covered) continue;
        if (d.external) unchecked(`"${d.line}" is not a registry package`);
        else entries.push({ name: d.name, spec: d.spec, fromFile: true });
      }
    }

    const custom = inv.tool === 'uv' ? uv.customIndex(env, project) : environment.hasCustomIndex(env, venv);
    if (indexes.some((u) => !environment.PUBLIC.test(u)) || custom) {
      if (entries.length) unchecked(`a custom package index is configured, so ${entries.length} package(s) were not looked up`);
      continue;
    }

    // What the project pins today, to notice major upgrades.
    const pins = new Map();
    for (const e of requirements.readFile(path.join(inv.dir, 'requirements.txt')).entries) {
      if (requirements.pinned(e.spec)) pins.set(e.name, requirements.pinned(e.spec));
    }

    for (const e of entries) {
      const extra = constraints.filter((c) => c.name === e.name).map((c) => c.spec);
      const spec = [e.spec, ...extra].filter(Boolean).join(',');
      const clauses = versions.parseSpec(spec);
      if (!clauses) { unchecked(`did not understand the version "${spec}" of ${e.name}`); continue; }
      const current = have.get(e.name) || pins.get(e.name) || null;
      // Without -U, pip keeps an installed version that already fits.
      const keeps = !inv.upgrade && have.has(e.name) && versions.satisfies(have.get(e.name), clauses);
      wanted.push({ name: e.name, options: [clauses], spec, current, keeps: keeps ? have.get(e.name) : null, pre: inv.pre, venv, pythonVersion: inv.pythonVersion });
    }
  }

  // Long pinned files are checked against OSV only, without asking PyPI about each one.
  if (wanted.length > MAX_LOOKUPS) {
    let skipped = 0;
    for (const w of wanted.splice(0)) {
      const exact = w.keeps || requirements.pinned(w.spec);
      if (exact) add(w.name, exact);
      else if (wanted.length < MAX_LOOKUPS) wanted.push(w);
      else skipped++;
    }
    facts.push({ type: 'info', detail: 'Too many packages to look up each on PyPI: pinned ones were checked against OSV only.' });
    if (skipped) unchecked(`${skipped} unpinned package(s) were left out because there are too many`);
  }

  const pythons = new Map();
  const pythonFor = (w) => {
    if (w.pythonVersion) return w.pythonVersion;
    if (!pythons.has(w.venv)) pythons.set(w.venv, python || environment.pythonVersion(w.venv));
    return pythons.get(w.venv);
  };

  let cursor = 0;
  async function worker() {
    while (cursor < wanted.length) {
      const w = wanted[cursor++];
      const { name } = w;
      const exact = w.keeps || requirements.pinned(w.spec);
      let info;
      try {
        info = await lookup(getJson, name);
      } catch (err) {
        unchecked(`could not look up ${name} (${err.message})`);
        if (exact) add(name, exact);
        continue;
      }
      if (!info) {
        facts.push({ type: 'missing', name });
        add(name, null);
        continue;
      }
      const version = w.keeps || pickRelease(info, w.options, { allowPre: w.pre, python: pythonFor(w) });
      const release = version && (info.releases[version] || Object.entries(info.releases).find(([v]) => versions.parse(v) && versions.compare(v, version) === 0)?.[1]);
      if (!release) {
        facts.push({ type: 'missing', name, version: w.spec || undefined, detail: 'no published version matches' });
        if (exact) add(name, exact);
        continue;
      }
      add(name, version);
      const age = (t) => Math.floor((now() - Date.parse(t)) / 86400000);
      const born = age(Object.values(info.releases).map((r) => r.time).filter(Boolean).sort()[0]);
      const published = age(release.time);
      if (!w.keeps) {
        if (Number.isNaN(born) || Number.isNaN(published)) unchecked(`PyPI gave no publish date for ${name}`);
        else if (born < NEW_PACKAGE_DAYS) facts.push({ type: 'new-package', name, version, detail: born });
        else if (published < NEW_VERSION_DAYS) facts.push({ type: 'new-version', name, version, detail: published });
      }
      if (release.yanked) facts.push({ type: 'yanked', name, version, detail: release.reason });
      if (info.inactive) facts.push({ type: 'deprecated', name, version, detail: 'marked Inactive by its authors' });
      if (release.sourceOnly) facts.push({ type: 'info', detail: `${name} ${version} is source-only: it runs its own code while installing.` });
      if (w.current && versions.parse(w.current) && majorKey(version) !== majorKey(w.current) && versions.compare(version, w.current) > 0) {
        facts.push({ type: 'major-upgrade', name, version, detail: w.current });
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));

  return { packages: [...packages.values()], facts, dirs: [...dirs], relevant: invocations.length > 0 };
}

module.exports = { read };
