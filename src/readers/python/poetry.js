'use strict';
// Poetry: reads pyproject.toml and poetry.lock, and works out what a poetry command will install.
const fs = require('node:fs');
const path = require('node:path');
const { parseRequirement, normalise } = require('./requirements');
const versions = require('./versions');
const { PUBLIC } = require('./environment');
const { readToml } = require('./uv');

/** "^1.2 || ~2.0" -> ['>=1.2,<2', '>=2.0,<2.1'] (any of them may match), or null. */
function constraint(text) {
  const alternatives = [];
  for (const part of String(text).split(/\|\|?/)) {
    const tokens = part.trim().replace(/(\^|~=|~|===|==|!=|>=|<=|>|<|=)\s+/g, '$1').split(/[\s,]+/).filter(Boolean);
    const clauses = [];
    for (const token of tokens) {
      if (token === '*') continue;
      const m = /^(\^|~(?!=)|~=|===|==|!=|>=|<=|>|<|=)?v?(.+)$/.exec(token);
      const [, op = '==', version] = m;
      if (op === '^' || op === '~') {
        const parsed = versions.parse(version);
        if (!parsed) return null;
        const r = parsed.release;
        let at = op === '~' ? Math.min(1, r.length - 1) : r.findIndex((n) => n !== 0);
        if (at === -1) at = r.length - 1;
        clauses.push(`>=${version}`, `<${[...r.slice(0, at), r[at] + 1].join('.')}`);
      } else clauses.push(`${op === '=' ? '==' : op}${version}`);
    }
    const spec = clauses.join(',');
    if (!versions.parseSpec(spec)) return null;
    alternatives.push(spec);
  }
  return alternatives;
}

/** One argument of "poetry add". null when it is not a registry package. */
function parseAdd(word) {
  const text = String(word).trim();
  if (/\s@\s|:\/\/|git\+|[/\\]|^\./.test(text)) return null;
  const joined = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?(?:@|:)(.+)$/.exec(text);
  if (joined) {
    const latest = joined[3] === 'latest';
    const any = latest ? [''] : constraint(joined[3]);
    return any && { name: normalise(joined[1]), any, latest };
  }
  const requirement = parseRequirement(text);
  if (!requirement) return null;
  const any = requirement.spec ? constraint(requirement.spec.replace(/^\((.*)\)$/, '$1')) : [''];
  return any && { name: requirement.name, any, bare: !requirement.spec };
}

function findRoot(from) {
  for (const marker of ['poetry.lock', 'pyproject.toml']) {
    for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, marker))) return dir;
      if (dir === path.dirname(dir)) break;
    }
  }
  return path.resolve(from);
}

/** poetry.lock packages: kind is 'public', 'local' (your own code) or 'other'. */
function lockEntries(lock) {
  return ((lock && lock.package) || []).map((p) => {
    const source = p.source;
    let kind = 'public';
    if (source && source.type === 'directory' && p.develop) kind = 'local';
    else if (source && !(source.type === 'legacy' && PUBLIC.test(source.url))) kind = 'other';
    return { name: normalise(String(p.name)), version: p.version && String(p.version), kind };
  });
}

/** Direct dependencies, from both the standard tables and Poetry's own. */
function declared(pyproject) {
  const project = (pyproject && pyproject.project) || {};
  const poetry = (pyproject && pyproject.tool && pyproject.tool.poetry) || {};
  const out = new Map();
  const set = (name, any, line, external) => {
    // A Poetry table refines a standard entry, for example by naming a Git source.
    if (out.has(name) && !external) return;
    out.set(name, { name, any: external ? [''] : any, spec: !external && any.length === 1 ? any[0] : '', line, external });
  };
  const lines = [
    ...(project.dependencies || []),
    ...Object.values(project['optional-dependencies'] || {}).flat(),
    ...Object.values((pyproject && pyproject['dependency-groups']) || {}).flat(),
  ].filter((line) => typeof line === 'string');
  for (const line of lines) {
    const requirement = parseRequirement(line);
    const any = requirement && (requirement.spec ? constraint(requirement.spec.replace(/^\((.*)\)$/, '$1')) : ['']);
    if (any) set(requirement.name, any, line, false);
    else set(normalise(line.split(/[\s@[(<>=!~;]/)[0]), [''], line, true);
  }
  const tables = [poetry.dependencies, poetry['dev-dependencies'], ...Object.values(poetry.group || {}).map((g) => g.dependencies)];
  for (const table of tables) {
    for (const [name, value] of Object.entries(table || {})) {
      if (name === 'python') continue;
      for (const item of [].concat(value)) {
        const detail = typeof item === 'string' ? { version: item } : item;
        const elsewhere = ['git', 'path', 'url', 'file'].some((k) => detail[k]) || (detail.source && normalise(detail.source) !== 'pypi');
        const any = detail.version ? constraint(detail.version) : [''];
        set(normalise(name), any || [''], `${name} = ${detail.version || '...'}`, Boolean(elsewhere) || !any);
      }
    }
  }
  return [...out.values()];
}

/** The oldest Python the project supports: poetry only picks releases that work there. */
function pythonFloor(pyproject) {
  const project = (pyproject && pyproject.project) || {};
  const poetry = (pyproject && pyproject.tool && pyproject.tool.poetry) || {};
  const wanted = project['requires-python'] || (poetry.dependencies && poetry.dependencies.python);
  const any = typeof wanted === 'string' && constraint(wanted);
  const m = any && /(?:>=|==|~=)(\d+(?:\.\d+)*)/.exec(any[0]);
  return m ? m[1] : null;
}

function load(dir) {
  const root = findRoot(dir);
  const out = { root, pyproject: null, lock: null, entries: [], declared: [], problems: [] };
  try { out.pyproject = readToml(path.join(root, 'pyproject.toml')); } catch { out.problems.push('pyproject.toml could not be read'); }
  try { out.lock = readToml(path.join(root, 'poetry.lock')); } catch { out.problems.push('poetry.lock could not be read'); }
  try {
    out.entries = lockEntries(out.lock);
    out.declared = declared(out.pyproject);
  } catch {
    out.problems.push('pyproject.toml or poetry.lock has an unexpected layout');
  }
  return out;
}

function customSource(project) {
  const tool = project.pyproject && project.pyproject.tool;
  return [].concat((tool && tool.poetry && tool.poetry.source) || []).some((s) => s.url && !PUBLIC.test(s.url));
}

/** Turns one poetry command into packages to check. */
function plan(inv, { add, unchecked, want, dirs }) {
  // "poetry self add" installs into Poetry itself, so the project does not matter.
  const project = inv.verb === 'self' ? { root: inv.dir, entries: [], declared: [], problems: [] } : load(inv.projectDir);
  dirs.add(project.root);
  project.problems.forEach(unchecked);
  const locked = new Map(project.entries.filter((e) => e.version).map((e) => [e.name, e.version]));
  const declaredByName = new Map(project.declared.map((d) => [d.name, d]));
  const custom = customSource(project) || inv.indexes.some((w) => w.value.toLowerCase() !== 'pypi');
  const python = pythonFloor(project.pyproject);
  const lookUp = (name, any) => {
    if (custom) unchecked(`a custom package source is configured, so ${name} was not looked up`);
    else want({ name, any, current: locked.get(name) || null, pre: inv.pre, pythonVersion: python });
  };
  if (inv.fromStdin) unchecked('package names are passed in through xargs');
  if (!inv.dirKnown) unchecked('the folder this runs in depends on a shell variable');
  for (const word of inv.editable) unchecked(`"${word.value}" is not a registry package`);

  if (inv.verb === 'add' || inv.verb === 'self') {
    for (const word of inv.specs) {
      if (word.dynamic) { unchecked(`"${word.value}" depends on a shell variable or wildcard`); continue; }
      const spec = parseAdd(word.value);
      if (!spec) { unchecked(`"${word.value}" is a file, folder, URL or Git source, or has a version dep-guard does not understand`); continue; }
      // Poetry skips a bare name that is already a dependency.
      if (spec.bare && declaredByName.has(spec.name)) continue;
      lookUp(spec.name, spec.any);
    }
    return;
  }

  if (inv.verb === 'update') {
    if (!inv.specs.length) { unchecked('a bare "poetry update" picks new versions that are not known in advance'); return; }
    for (const word of inv.specs) {
      const own = !word.dynamic && declaredByName.get(normalise(word.value));
      if (!own || own.external) unchecked(`cannot tell which version "poetry update ${word.value}" will install`);
      else lookUp(own.name, own.any);
    }
    return;
  }

  // install and sync: the lockfile is what gets installed (poetry refuses an outdated one).
  if (project.lock) {
    const skipped = project.entries.filter((e) => e.kind === 'other' || (e.kind === 'public' && !versions.parse(e.version || '')));
    if (skipped.length) unchecked(`${skipped.length} locked package(s) are not from the public index: ${skipped.slice(0, 4).map((e) => e.name).join(', ')}`);
    for (const e of project.entries) if (e.kind === 'public' && versions.parse(e.version || '')) add(e.name, e.version);
    return;
  }
  for (const d of project.declared) {
    if (d.external) unchecked(`"${d.line}" is not a registry package`);
    else lookUp(d.name, d.any);
  }
}

module.exports = { plan, load, lockEntries, constraint, parseAdd };
