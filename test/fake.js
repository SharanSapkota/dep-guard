'use strict';
// A pretend npm registry and OSV database, so tests need no internet.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OLD = '2015-01-01T00:00:00Z';

function pkg(name, versions, { created = OLD, published = OLD, deprecated = {} } = {}) {
  return {
    name,
    'dist-tags': { latest: versions[versions.length - 1] },
    versions: Object.fromEntries(versions.map((v) => [v, deprecated[v] ? { deprecated: deprecated[v] } : {}])),
    time: { created, ...Object.fromEntries(versions.map((v) => [v, published])) },
  };
}

const PACKAGES = {
  ms: pkg('ms', ['1.0.0', '2.1.3']),
  lodash: pkg('lodash', ['4.17.4', '4.17.21']),
  minimist: pkg('minimist', ['0.0.8', '1.2.8']),
  oldlib: pkg('oldlib', ['1.0.0'], { deprecated: { '1.0.0': 'no longer maintained' } }),
  newborn: pkg('newborn', ['1.0.0'], { created: new Date(Date.now() - 5 * 86400000).toISOString() }),
  '@scope/safe': pkg('@scope/safe', ['3.0.0']),
  '@scope/bad': pkg('@scope/bad', ['1.0.0']),
  evil: pkg('evil', ['1.0.0']),
};

function py(versions, { created = OLD, published = OLD, yanked = {}, requires = {}, classifiers = [] } = {}) {
  const file = (v) => ({ upload_time_iso_8601: v === versions[0] ? created : published, packagetype: 'bdist_wheel', yanked: v in yanked, yanked_reason: yanked[v] || null, requires_python: requires[v] || null });
  return { info: { classifiers }, releases: Object.fromEntries(versions.map((v) => [v, [file(v)]])) };
}

const PYPI = {
  requests: py(['2.19.0', '2.32.3']),
  django: py(['3.2.0', '4.2.16', '5.1.4']),
  'typing-extensions': py(['4.12.2']),
  modern: py(['1.0.0', '2.0.0'], { requires: { '2.0.0': '>=3.99' } }),
  pulled: py(['1.0.0', '1.0.1'], { yanked: { '1.0.1': 'broke everything' } }),
  abandoned: py(['1.0.0'], { classifiers: ['Development Status :: 7 - Inactive'] }),
  fresh: py(['0.1.0'], { created: new Date(Date.now() - 2 * 86400000).toISOString() }),
  evilpy: py(['1.0.0']),
  twice: py(['1.0.0']),
};

const VULNS = {
  'GHSA-py': { id: 'GHSA-py', summary: 'SQL injection', database_specific: { severity: 'CRITICAL' },
    affected: [{ package: { name: 'Django', ecosystem: 'PyPI' }, ranges: [{ type: 'GIT', events: [{ fixed: 'abc123' }] }, { type: 'ECOSYSTEM', events: [{ fixed: '4.2.16' }] }] }] },
  'PYSEC-1': { id: 'PYSEC-1', aliases: ['GHSA-py'], summary: 'Same SQL injection' },
  'PYSEC-2': { id: 'PYSEC-2', aliases: ['GHSA-linked'] },
  'GHSA-linked': { id: 'GHSA-linked', database_specific: { severity: 'LOW' } },
  'GHSA-high': { id: 'GHSA-high', summary: 'Prototype pollution', database_specific: { severity: 'HIGH' },
    affected: [{ package: { name: 'lodash', ecosystem: 'npm' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '4.17.21' }] }] }] },
  'GHSA-mod': { id: 'GHSA-mod', summary: 'Regex slowness', database_specific: { severity: 'MODERATE' } },
  'GHSA-low': { id: 'GHSA-low', summary: 'Minor leak', database_specific: { severity: 'LOW' } },
  'GHSA-none': { id: 'GHSA-none', summary: 'Unrated problem' },
  'GHSA-scoped': { id: 'GHSA-scoped', summary: 'Remote code execution', database_specific: { severity: 'CRITICAL' } },
  'MAL-1': { id: 'MAL-1', summary: 'Malicious code in evil' },
};

const AFFECTED = {
  'django@3.2.0': ['GHSA-py', 'PYSEC-1'],
  'twice@1.0.0': ['PYSEC-2'],
  'evilpy@1.0.0': ['MAL-1'],
  'lodash@4.17.4': ['GHSA-high'],
  'ms@1.0.0': ['GHSA-mod'],
  'minimist@1.2.8': ['GHSA-low'],
  'minimist@0.0.8': ['GHSA-none'],
  '@scope/bad@1.0.0': ['GHSA-scoped'],
  'evil@1.0.0': ['MAL-1'],
  'gone-malware@undefined': ['MAL-1'],
};

const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

function fakeFetch(calls = []) {
  return async (url, options = {}) => {
    calls.push({ url, body: options.body });
    const u = new URL(url);
    if (u.host === 'registry.npmjs.org') {
      const name = decodeURIComponent(u.pathname.slice(1));
      const doc = Object.hasOwn(PACKAGES, name) ? PACKAGES[name] : null;
      return doc ? reply(200, doc) : reply(404, {});
    }
    if (u.host === 'pypi.org') {
      const name = u.pathname.split('/')[2];
      return Object.hasOwn(PYPI, name) ? reply(200, PYPI[name]) : reply(404, {});
    }
    if (u.pathname === '/v1/querybatch') {
      const { queries } = JSON.parse(options.body);
      return reply(200, { results: queries.map((q) => ({ vulns: (AFFECTED[`${q.package.name}@${q.version}`] || []).map((id) => ({ id })) })) });
    }
    const vuln = VULNS[u.pathname.split('/').pop()];
    return vuln ? reply(200, vuln) : reply(404, {});
  };
}

function tempProject(manifest, lock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-test-'));
  if (manifest) fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
  if (lock) {
    const packages = { '': {} };
    for (const [name, version] of Object.entries(lock)) packages[`node_modules/${name}`] = { version };
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
  }
  return dir;
}

module.exports = { fakeFetch, reply, tempProject };

// Loaded with `node --require` to run the real hook script against the fake network.
if (module.parent && module.parent.id === 'internal/preload') globalThis.fetch = fakeFetch();
