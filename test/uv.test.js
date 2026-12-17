'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const pre = require('../src/pre-tool');
const post = require('../src/post-tool');
const toml = require('../src/readers/toml');
const { fakeFetch, tempProject } = require('./fake');

const PYPI = 'https://pypi.org/simple';

const pyproject = (deps, extra = '') => `[project]
name = "demo"
version = "0.1.0"
requires-python = ">=3.12"
dependencies = [${deps.map((d) => JSON.stringify(d)).join(', ')}]
${extra}`;

const lock = (packages) => `version = 1
requires-python = ">=3.12"

[[package]]
name = "demo"
version = "0.1.0"
source = { virtual = "." }
${Object.entries(packages).map(([name, value]) => {
    const [version, source = `{ registry = "${PYPI}" }`] = [].concat(value);
    return `\n[[package]]\nname = "${name}"\nversion = "${version}"\nsource = ${source}\nwheels = [\n    { url = "https://example.invalid/a.whl", size = 1 },\n]\n`;
  }).join('')}`;

function project(files) {
  const dir = tempProject();
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

async function check(command, { files = {}, fetch = fakeFetch(), env = {}, sub = '.' } = {}) {
  const dir = project(files);
  const data = tempProject();
  const out = await pre.run(
    { session_id: 's', tool_use_id: 't', cwd: path.join(dir, sub), tool_input: { command } },
    { env: { HOME: data, CLAUDE_PLUGIN_DATA: data, ...env }, fetch, cacheDir: null, python: '3.13.0' },
  );
  const h = (out && out.hookSpecificOutput) || {};
  return { decision: h.permissionDecision || 'allow', text: h.permissionDecisionReason || h.additionalContext || '', out };
}

const empty = { 'pyproject.toml': pyproject([]) };
const onDjango3 = { 'pyproject.toml': pyproject(['django>=3']), 'uv.lock': lock({ django: '3.2.0' }) };

test('uv add: safe, vulnerable, fake and several packages', async () => {
  assert.equal((await check('uv add requests', { files: empty })).decision, 'allow');
  assert.equal((await check('uv add django==3.2.0', { files: empty })).decision, 'deny');
  assert.match((await check('uv add not-a-real-package-xyz', { files: empty })).text, /does not exist/);
  const several = await check('uv add requests "django==3.2.0" abandoned', { files: empty });
  assert.equal(several.decision, 'deny');
  assert.match(several.text, /abandoned@1\.0\.0 is deprecated/);
});

test('uv: every way of calling it is recognised', async () => {
  for (const command of [
    'uv add django==3.2.0',
    'uv add --dev django==3.2.0',
    'uv add --group lint --python 3.13 django==3.2.0',
    'uv --quiet --directory . add django==3.2.0',
    'python3 -m uv add django==3.2.0',
    'uv pip install django==3.2.0',
    'uv pip install -U "django==3.2.0"',
    'uv run --with django==3.2.0 python app.py',
    'uv run --with "requests,django==3.2.0" pytest',
    'cd . && sudo uv add django==3.2.0',
  ]) assert.equal((await check(command, { files: empty })).decision, 'deny', command);
});

test('uv: no internet asks and says it was not checked', async () => {
  const offline = async () => { throw new TypeError('fetch failed'); };
  for (const command of ['uv add requests', 'uv pip install requests', 'uv sync']) {
    const r = await check(command, { files: onDjango3, fetch: offline });
    assert.equal(r.decision, 'ask', command);
    assert.match(r.text, /could NOT complete/, command);
    assert.doesNotMatch(r.text, /no known problems/);
  }
});

test('uv add keeps the locked version like uv does, and major upgrades ask', async () => {
  assert.match((await check('uv add django', { files: onDjango3 })).text, /django@3\.2\.0/);
  assert.match((await check('uv add django', { files: onDjango3, sub: '.' })).text, /BLOCKED/);
  const upgrade = await check('uv add -U django', { files: onDjango3 });
  assert.match(upgrade.text, /django@5\.1\.4 is a MAJOR upgrade from 3\.2\.0/);
  assert.match((await check('uv add "django>=4"', { files: onDjango3 })).text, /MAJOR upgrade/);
});

test('uv sync checks the lockfile and dependencies not locked yet', async () => {
  assert.equal((await check('uv sync', { files: onDjango3 })).decision, 'deny');
  assert.equal((await check('uv sync --frozen', { files: onDjango3 })).decision, 'deny');
  fs.mkdirSync(path.join(project(onDjango3), 'src'));
  const edited = { 'pyproject.toml': pyproject(['requests', 'evilpy']), 'uv.lock': lock({ requests: '2.32.3' }) };
  assert.match((await check('uv sync', { files: edited })).text, /evilpy.*MALWARE/);
  assert.equal((await check('uv sync --frozen', { files: edited })).decision, 'allow');
  const groups = { 'pyproject.toml': pyproject([], '\n[dependency-groups]\ndev = ["django==3.2.0", { include-group = "x" }]\n') };
  assert.equal((await check('uv sync', { files: groups })).decision, 'deny');
  assert.match((await check('uv sync --upgrade', { files: onDjango3 })).text, /not known in advance/);
});

test('uv: requirements files and pip sync', async () => {
  const files = { ...empty, 'r.txt': 'django==3.2.0\n' };
  for (const command of ['uv pip install -r r.txt', 'uv pip sync r.txt', 'uv add -r r.txt', 'uv run --with-requirements r.txt x.py']) {
    assert.equal((await check(command, { files })).decision, 'deny', command);
  }
});

test('uv: what cannot be read or looked up is never reported as fine', async () => {
  const gitLock = { 'pyproject.toml': pyproject(['six'], '\n[tool.uv.sources]\nsix = { git = "https://example.com/six" }\n'), 'uv.lock': lock({ six: ['1.0.0', '{ git = "https://example.com/six" }'] }) };
  for (const [command, files] of [
    ['uv add ./lib', empty],
    ['uv add "six @ git+https://example.com/six"', empty],
    ['uv add $PKG', empty],
    ['uv sync', gitLock],
    ['uv sync', { 'pyproject.toml': '[project\nbroken' }],
    ['uv run pip install requests', empty],
    ['docker run img uv add requests', empty],
  ]) {
    const r = await check(command, { files });
    assert.equal(r.decision, 'ask', command);
    assert.match(r.text, /NOT CHECKED/, command);
  }
});

test('uv: with a custom index, names are not sent anywhere', async () => {
  const index = '\n[[tool.uv.index]]\nname = "work"\nurl = "https://pypi.example.com/simple"\n';
  for (const [command, options] of [
    ['uv add --index https://pypi.example.com/simple secret', { files: empty }],
    ['uv add --index work=https://pypi.example.com/simple secret', { files: empty }],
    ['uv add secret', { files: { 'pyproject.toml': pyproject([], index) } }],
    ['uv pip install secret', { files: { 'uv.toml': 'index-url = "https://pypi.example.com/simple"\n' } }],
    ['UV_INDEX_URL=https://pypi.example.com uv add secret', { files: empty }],
    ['uv add secret', { files: empty, env: { UV_DEFAULT_INDEX: 'https://pypi.example.com' } }],
    ['uv sync', { files: { 'pyproject.toml': pyproject(['secret']), 'uv.lock': lock({ secret: ['1.0', '{ registry = "https://pypi.example.com/simple" }'] }) } }],
  ]) {
    const calls = [];
    const r = await check(command, { ...options, fetch: fakeFetch(calls) });
    assert.equal(r.decision, 'ask', command);
    assert.equal(calls.length, 0, command);
  }
});

test('uv: unrelated commands stay quiet', async () => {
  for (const command of ['uv --version', 'uv lock', 'uv run pytest', 'uv run python -c "print(1)" --with django==3.2.0', 'uv remove django', 'uv venv']) {
    assert.equal((await check(command, { files: onDjango3 })).out, null, command);
  }
});

async function afterChange(before, after) {
  const dir = project(before);
  const data = tempProject();
  const env = { HOME: data, CLAUDE_PLUGIN_DATA: data };
  const input = { session_id: 's', tool_use_id: 'u', cwd: dir, hook_event_name: 'PostToolUse', tool_input: { command: 'true' } };
  const fetch = fakeFetch();
  await pre.run(input, { env, fetch, cacheDir: null });
  for (const [name, text] of Object.entries(after)) fs.writeFileSync(path.join(dir, name), text);
  const out = await post.run(input, { env, fetch, cacheDir: null });
  return out && out.hookSpecificOutput.additionalContext;
}

test('after uv.lock changes: reports problems, outdated packages and major changes', async () => {
  const before = { 'pyproject.toml': pyproject(['django']), 'uv.lock': lock({ django: '4.2.16' }) };
  const text = await afterChange(before, { 'uv.lock': lock({ django: '3.2.0', requests: '2.32.3' }) });
  assert.match(text, /2 pinned package\(s\), 1 known problem/);
  assert.match(text, /CRITICAL.*GHSA-py/);
  assert.match(text, /django: current 3\.2\.0, latest 5\.1\.4/);
  assert.match(text, /changed the major version of django: 4\.2\.16 -> 3\.2\.0/);
});

test('after only pyproject.toml changes: says new entries are not checked yet', async () => {
  const text = await afterChange(onDjango3, { 'pyproject.toml': pyproject(['django>=3', 'evilpy']) });
  assert.match(text, /NOT CHECKED until they are locked/);
});

test('the TOML reader rejects what it does not understand', () => {
  assert.equal(toml.parse('a = "x" # c\n[t]\nb = [1,\n 2]\n').t.b.length, 2);
  for (const bad of ['a = ', 'a = "unterminated', '[t', 'a = 1 2', 'a = nope']) assert.throws(() => toml.parse(bad), /bad TOML/, bad);
});
