'use strict';
// The Node reader: command + project files -> exact packages, plus facts about them.
const { analyse } = require('./command');
const semver = require('./semver');
const project = require('./project');
const { lookup } = require('./registry');
const { majorKey } = require('../../version');

const NEW_PACKAGE_DAYS = 30;
const NEW_VERSION_DAYS = 3;
const NAME = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

function parseSpec(text) {
  const at = text.indexOf('@', 1);
  let name = at === -1 ? text : text.slice(0, at);
  let range = at === -1 ? '' : text.slice(at + 1);
  if (range.startsWith('npm:')) return parseSpec(range.slice(4)); // alias: check the real package
  if (!NAME.test(name) || /[:/\\]/.test(range) || /\.(tgz|tar\.gz|tar)$/i.test(text)) return null;
  return { name, range: range.trim() };
}

function pickVersion(info, range) {
  if (range === '' || range === '*') return info.tags.latest;
  if (Object.hasOwn(info.tags, range)) return info.tags[range];
  if (semver.parse(range)) return Object.keys(info.versions).find((v) => semver.compare(v, range) === 0);
  if (!semver.parseRange(range)) return undefined;
  const latest = info.tags.latest;
  if (latest && semver.satisfies(latest, range) && !info.versions[latest]) return latest;
  const matches = Object.keys(info.versions).filter((v) => semver.satisfies(v, range)).sort(semver.compare);
  const current = matches.filter((v) => !info.versions[v]);
  return (current.length ? current : matches).pop();
}

/** The major version the project uses now, or null. */
function currentVersion(proj, name) {
  const entry = proj.entries.find((e) => e.top && e.name === name);
  if (entry && semver.parse(entry.version)) return entry.version;
  const m = /(\d+)(\.\d+)?/.exec(project.dependencies(proj.manifest)[name] || '');
  return m ? `${m[1]}${m[2] || '.0'}.0` : null;
}

async function read(command, cwd, { getJson, env = process.env, now = Date.now } = {}) {
  const invocations = analyse(command, cwd);
  const packages = new Map();
  const facts = [];
  const unchecked = (detail) => facts.push({ type: 'unchecked', detail });
  const add = (name, version) => packages.set(`${name}@${version}`, { ecosystem: 'npm', name, version });
  const wanted = []; // packages that need a registry lookup
  const dirs = new Set();

  for (const inv of invocations) {
    if (inv.verb === 'unreadable') { unchecked('an npm command is wrapped in a way dep-guard cannot read'); continue; }
    if (inv.verb === 'force-fix') { facts.push({ type: 'force-fix' }); dirs.add(inv.dir); continue; }
    const proj = project.load(inv.dir);
    dirs.add(proj.root);
    const privateScopes = project.privateRegistries(proj.root, env);
    const isPrivate = (name) => privateScopes.has('') || privateScopes.has(name.split('/')[0]) || (inv.registry && !project.PUBLIC.test(inv.registry));
    const declared = inv.global ? {} : project.dependencies(proj.manifest);
    const want = (name, range, how) => {
      if (isPrivate(name)) unchecked(`${name} comes from a private or custom registry`);
      else wanted.push({ name, range, how, current: inv.global ? null : currentVersion(proj, name) });
    };
    if (inv.fromStdin) unchecked('package names are passed in through xargs');

    if (inv.specs.length) {
      if (!inv.dirKnown) unchecked('the folder this runs in depends on a shell variable');
      for (const word of inv.specs) {
        if (word.dynamic) { unchecked(`"${word.value}" depends on a shell variable or wildcard`); continue; }
        const spec = parseSpec(word.value);
        if (!spec) { unchecked(`"${word.value}" is a file, folder, URL or Git source, not a registry package`); continue; }
        const locked = proj.entries.find((e) => e.top && e.name === spec.name);
        if (inv.verb === 'update') {
          if (!declared[spec.name]) unchecked(`cannot tell which version "npm update ${spec.name}" will install`);
          else want(spec.name, declared[spec.name], 'update');
        } else if (!spec.range && declared[spec.name]) {
          // npm keeps the range already in package.json, and the locked version if it fits.
          if (locked && semver.satisfies(locked.version, declared[spec.name])) want(spec.name, locked.version, 'install');
          else want(spec.name, declared[spec.name], 'install');
        } else want(spec.name, spec.range, 'install');
      }
      continue;
    }

    if (inv.verb === 'update') { unchecked('a bare "npm update" picks new versions that are not known in advance'); continue; }
    if (!inv.dirKnown) { unchecked('the folder this runs in depends on a shell variable'); continue; }
    proj.problems.forEach(unchecked);

    // Bare install / ci: everything in the lockfile...
    const skipped = [];
    for (const e of proj.entries) {
      if (e.inBundle && !e.version) continue;
      if (isPrivate(e.name) || (e.resolved && !project.PUBLIC.test(e.resolved)) || !semver.parse(e.version)) skipped.push(e.name);
      else {
        add(e.name, e.version);
        if (e.deprecated) facts.push({ type: declared[e.name] && e.top ? 'deprecated' : 'deprecated-indirect', name: e.name, version: e.version, detail: e.deprecated });
      }
    }
    if (skipped.length) unchecked(`${skipped.length} locked package(s) are not from the public registry: ${skipped.slice(0, 4).join(', ')}`);
    if (inv.verb === 'ci') continue;

    // ...plus anything in package.json that the lockfile does not cover yet.
    let unlocked = 0;
    for (const [name, range] of Object.entries(declared)) {
      const locked = proj.entries.find((e) => e.top && e.name === name);
      const isLink = proj.lock && proj.lock.packages && proj.lock.packages[`node_modules/${name}`]?.link;
      if (isLink || (locked && (!semver.parseRange(range) || semver.satisfies(locked.version, range)))) continue;
      const spec = parseSpec(`${name}@${range}`);
      if (!spec) { unchecked(`${name} in package.json is not a registry package`); continue; }
      unlocked++;
      want(spec.name, spec.range, 'install');
    }
    if (unlocked) facts.push({ type: 'info', detail: 'Dependencies of packages not yet in the lockfile were not checked in advance.' });
  }

  if (wanted.length > 100) {
    unchecked(`${wanted.length} packages are not in a lockfile, too many to look up one by one`);
    wanted.length = 0;
  }

  let cursor = 0;
  async function worker() {
    while (cursor < wanted.length) {
      const { name, range, how, current } = wanted[cursor++];
      let info;
      try {
        info = await lookup(getJson, name);
      } catch (err) {
        unchecked(`could not look up ${name} (${err.message})`);
        if (semver.parse(range)) add(name, range);
        continue;
      }
      if (!info) {
        facts.push({ type: 'missing', name });
        add(name, null); // removed malware still has an OSV report
        continue;
      }
      const version = pickVersion(info, range);
      if (!version) {
        if (range && !semver.parseRange(range)) unchecked(`did not understand the version "${range}" of ${name}`);
        else facts.push({ type: 'missing', name, version: range, detail: 'no published version matches' });
        if (semver.parse(range)) add(name, range);
        continue;
      }
      add(name, version);
      const age = (t) => Math.floor((now() - Date.parse(t)) / 86400000);
      const born = age(info.time.created);
      const published = age(info.time[version]);
      if (Number.isNaN(born) || Number.isNaN(published)) unchecked(`the registry gave no publish date for ${name}`);
      else if (born < NEW_PACKAGE_DAYS) facts.push({ type: 'new-package', name, version, detail: born });
      else if (published < NEW_VERSION_DAYS) facts.push({ type: 'new-version', name, version, detail: published });
      if (info.versions[version]) facts.push({ type: 'deprecated', name, version, detail: info.versions[version] });
      if (current && how === 'install' && majorKey(version) !== majorKey(current) && semver.compare(version, current) > 0) {
        facts.push({ type: 'major-upgrade', name, version, detail: current });
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));

  return { packages: [...packages.values()], facts, dirs: [...dirs], relevant: invocations.length > 0 };
}

module.exports = { read };
