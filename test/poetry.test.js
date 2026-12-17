'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const pre = require('../src/pre-tool');
const post = require('../src/post-tool');
const { constraint } = require('../src/readers/python/poetry');
const { fakeFetch, tempProject } = require('./fake');

const pyproject = (deps, extra = '') => `[project]
name = "demo"
version = "0.1.0"
requires-python = ">=3.12"
dependencies = [${deps.map((d) => JSON.stringify(d)).join(', ')}]
${extra}
[build-system]
requires = ["poetry-core>=2.0.0,<3.0.0"]
build-backend = "poetry.core.masonry.api"
`;

const lock = (packages) => `${Object.entries(packages).map(([name, value]) => {
  const [version, source] = [].concat(value);
  return `[[package]]\nname = "${name}"\nversion = "${version}"\noptional = false\ngroups = ["main"]\nfiles = [\n    {file = "a.whl", hash = "sha256:00"},\n]\n${source ? `\n[package.source]\n${source}\n` : ''}`;
}).join('\n')}
[metadata]
lock-version = "2.1"
python-versions = ">=3.12"
`;

const empty = { 'pyproject.toml': pyproject([]) };
const onDjango3 = { 'pyproject.toml': pyproject(['django (>=3,<6)']), 'poetry.lock': lock({ django: '3.2.0' }) };

function project(files) {
  const dir = tempProject();
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

async function check(command, { files = empty, fetch = fakeFetch() } = {}) {
  const data = tempProject();
  const out = await pre.run(
    { session_id: 's', tool_use_id: 't', cwd: project(files), tool_input: { command } },
    { env: { HOME: data, CLAUDE_PLUGIN_DATA: data }, fetch, cacheDir: null, python: '3.13.0' },
  );
  const h = (out && out.hookSpecificOutput) || {};
  return { decision: h.permissionDecision || 'allow', text: h.permissionDecisionReason || h.additionalContext || '', out };
}

test('poetry add: safe, vulnerable, fake and several packages', async () => {
  assert.equal((await check('poetry add requests')).decision, 'allow');
  assert.equal((await check('poetry add django@3.2.0')).decision, 'deny');
  assert.match((await check('poetry add not-a-real-package-xyz')).text, /does not exist/);
  const several = await check('poetry add requests "django==3.2.0" abandoned');
  assert.equal(several.decision, 'deny');
  assert.match(several.text, /abandoned@1\.0\.0 is deprecated/);
});

test('poetry: every way of writing a version and of calling it', async () => {
  for (const command of [
    'poetry add django@3.2.0',
    'poetry add django:3.2.0',
    'poetry add "django (==3.2.0)"',
    'poetry add "django<4"',
    'poetry add django@~3.2',
    'poetry add django@^3.2',
    'poetry add -G dev django@3.2.0',
    'poetry add --group=dev --lock django@3.2.0',
    'poetry -C . add django@3.2.0',
    'python3 -m poetry add django@3.2.0',
    'poetry self add django@3.2.0',
    'cd . && poetry --no-interaction add django@3.2.0',
  ]) assert.equal((await check(command)).decision, 'deny', command);
});

test('poetry: no internet asks and says it was not checked', async () => {
  const offline = async () => { throw new TypeError('fetch failed'); };
  for (const command of ['poetry add requests', 'poetry install', 'poetry update django']) {
    const r = await check(command, { files: onDjango3, fetch: offline });
    assert.equal(r.decision, 'ask', command);
    assert.match(r.text, /could NOT complete/, command);
  }
});

test('poetry add follows poetry: bare existing names are skipped, @latest upgrades', async () => {
  assert.equal((await check('poetry add django', { files: onDjango3 })).decision, 'allow');
  assert.match((await check('poetry add django@latest', { files: onDjango3 })).text, /django@5\.1\.4 is a MAJOR upgrade from 3\.2\.0/);
  assert.match((await check('poetry add "django>=4"', { files: onDjango3 })).text, /MAJOR upgrade/);
  assert.match((await check('poetry update django', { files: onDjango3 })).text, /django@5\.1\.4 is a MAJOR upgrade/);
  assert.match((await check('poetry update', { files: onDjango3 })).text, /not known in advance/);
  assert.match((await check('poetry update somethingelse', { files: onDjango3 })).text, /NOT CHECKED/);
});

test('poetry only picks releases that work on the oldest Python the project supports', async () => {
  // modern 2.0.0 needs Python 3.99, so 1.0.0 is chosen.
  const r = await check('poetry add modern');
  assert.equal(r.decision, 'allow');
});

test('poetry install and sync check the lockfile', async () => {
  for (const command of ['poetry install', 'poetry sync', 'poetry install --no-root --with dev']) {
    assert.equal((await check(command, { files: onDjango3 })).decision, 'deny', command);
  }
  const noLock = { 'pyproject.toml': pyproject([], '\n[tool.poetry.dependencies]\npython = "^3.12"\ndjango = "3.2.0"\n\n[tool.poetry.group.dev.dependencies]\nrequests = { version = "^2.0", extras = ["socks"] }\n') };
  assert.equal((await check('poetry install', { files: noLock })).decision, 'deny');
});

test('poetry: what cannot be read or looked up is never reported as fine', async () => {
  const gitLock = { 'pyproject.toml': pyproject(['six @ git+https://example.com/six']), 'poetry.lock': lock({ six: ['1.0.0', 'type = "git"\nurl = "https://example.com/six"'] }) };
  for (const [command, files] of [
    ['poetry add ./lib', empty],
    ['poetry add git+https://example.com/six.git', empty],
    ['poetry add $PKG', empty],
    ['poetry add "django@banana"', empty],
    ['poetry install', gitLock],
    ['poetry install', { 'pyproject.toml': '[broken', 'poetry.lock': lock({}) }],
    ['poetry run pip install requests', empty],
    ['docker run img poetry add requests', empty],
  ]) {
    const r = await check(command, { files });
    assert.equal(r.decision, 'ask', command);
    assert.match(r.text, /NOT CHECKED/, command);
  }
});

test('poetry: with a custom source, names are not sent anywhere', async () => {
  const source = '\n[[tool.poetry.source]]\nname = "work"\nurl = "https://pypi.example.com/simple"\n';
  for (const [command, files] of [
    ['poetry add secret', { 'pyproject.toml': pyproject([], source) }],
    ['poetry add --source work secret', empty],
    ['poetry install', { 'pyproject.toml': pyproject(['secret']), 'poetry.lock': lock({ secret: ['1.0', 'type = "legacy"\nurl = "https://pypi.example.com/simple"'] }) }],
  ]) {
    const calls = [];
    const r = await check(command, { files, fetch: fakeFetch(calls) });
    assert.equal(r.decision, 'ask', command);
    assert.equal(calls.length, 0, command);
  }
});

test('poetry: unrelated commands stay quiet', async () => {
  for (const command of ['poetry --version', 'poetry lock', 'poetry run pytest', 'poetry remove django', 'poetry show --outdated', 'poetry self update']) {
    assert.equal((await check(command, { files: onDjango3 })).out, null, command);
  }
});

test('poetry version syntax', () => {
  assert.deepEqual(constraint('^1.2.3'), ['>=1.2.3,<2']);
  assert.deepEqual(constraint('^0.2'), ['>=0.2,<0.3']);
  assert.deepEqual(constraint('~1.2 || 3.*'), ['>=1.2,<1.3', '==3.*']);
  assert.equal(constraint('banana'), null);
});

test('after poetry.lock changes: reports problems, outdated packages and major changes', async () => {
  const dir = project({ 'pyproject.toml': pyproject(['django']), 'poetry.lock': lock({ django: '4.2.16' }) });
  const data = tempProject();
  const env = { HOME: data, CLAUDE_PLUGIN_DATA: data };
  const input = { session_id: 's', tool_use_id: 'u', cwd: dir, hook_event_name: 'PostToolUse', tool_input: { command: 'true' } };
  const fetch = fakeFetch();
  await pre.run(input, { env, fetch, cacheDir: null });
  fs.writeFileSync(path.join(dir, 'poetry.lock'), lock({ django: '3.2.0' }));
  const text = (await post.run(input, { env, fetch, cacheDir: null })).hookSpecificOutput.additionalContext;
  assert.match(text, /1 pinned package\(s\), 1 known problem/);
  assert.match(text, /django: current 3\.2\.0, latest 5\.1\.4/);
  assert.match(text, /poetry\.lock changed the major version of django: 4\.2\.16 -> 3\.2\.0/);
});
