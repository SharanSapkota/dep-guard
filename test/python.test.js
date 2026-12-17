'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const pre = require('../src/pre-tool');
const post = require('../src/post-tool');
const { fakeFetch, tempProject } = require('./fake');

function project(files = {}) {
  const dir = tempProject();
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

async function check(command, { files, fetch = fakeFetch(), env = {} } = {}) {
  const dir = project(files);
  const data = tempProject();
  const out = await pre.run(
    { session_id: 's', tool_use_id: 't', cwd: dir, tool_input: { command } },
    { env: { HOME: data, CLAUDE_PLUGIN_DATA: data, ...env }, fetch, cacheDir: null, python: '3.13.0' },
  );
  const h = (out && out.hookSpecificOutput) || {};
  return { decision: h.permissionDecision || 'allow', text: h.permissionDecisionReason || h.additionalContext || '', out };
}

test('pip: safe package is allowed', async () => {
  const r = await check('pip install requests');
  assert.equal(r.decision, 'allow');
  assert.match(r.text, /no known problems found for 1/);
});

test('pip: vulnerable package is blocked once, with the best rating and fix', async () => {
  const r = await check('pip install django==3.2.0');
  assert.equal(r.decision, 'deny');
  assert.match(r.text, /django@3\.2\.0: CRITICAL severity GHSA-py.*fixed in 4\.2\.16 \(major\)/);
  assert.doesNotMatch(r.text, /PYSEC-1|abc123|UNKNOWN/);
});

test('pip: an unrated report takes the rating of the report it links to', async () => {
  const r = await check('pip install twice');
  assert.equal(r.decision, 'allow');
  assert.match(r.text, /LOW/);
});

test('pip: fake package warns, malware is blocked', async () => {
  assert.match((await check('pip install reqeusts-not-real')).text, /reqeusts-not-real does not exist/);
  assert.match((await check('pip install evilpy')).text, /MALWARE/);
});

test('pip: no internet asks and says it was not checked', async () => {
  const offline = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };
  const r = await check('pip install requests django==3.2.0', { fetch: offline });
  assert.equal(r.decision, 'ask');
  assert.match(r.text, /could NOT complete/);
  assert.doesNotMatch(r.text, /no known problems/);
});

test('pip: several packages in one command, all checked', async () => {
  const r = await check('pip install requests "django==3.2.0" abandoned');
  assert.equal(r.decision, 'deny');
  assert.match(r.text, /django/);
  assert.match(r.text, /abandoned@1\.0\.0 is deprecated/);
});

test('pip: extras, odd spellings and version ranges (the Python side of scoped names)', async () => {
  const calls = [];
  const r = await check('pip install "Typing_Extensions>=4,<5" "requests[socks]~=2.32"', { fetch: fakeFetch(calls) });
  assert.equal(r.decision, 'allow');
  assert.ok(calls.some((c) => c.url === 'https://pypi.org/pypi/typing-extensions/json'));
  assert.equal((await check('pip install "Django<4"')).decision, 'deny');
});

test('pip: every way of calling it is recognised', async () => {
  for (const command of [
    'pip3 install django==3.2.0',
    'pip3.13 install -U django==3.2.0',
    'python -m pip install django==3.2.0',
    'python3 -I -m pip --quiet install django==3.2.0',
    '.venv/bin/pip install django==3.2.0',
    '.venv/bin/python -m pip install django==3.2.0',
    'source .venv/bin/activate && pip install django==3.2.0',
    'cd . && sudo pip install --no-cache-dir django==3.2.0',
    'bash -c "pip install django==3.2.0"',
  ]) assert.equal((await check(command)).decision, 'deny', command);
});

test('pip: -r reads requirements files, including nested ones and constraints', async () => {
  const files = {
    'requirements.txt': '# app\n-r more/base.txt\nrequests==2.32.3  # pinned\n',
    'more/base.txt': 'django \\\n  ==3.2.0 --hash=sha256:abc\n',
  };
  for (const command of ['pip install -r requirements.txt', 'pip install -qrrequirements.txt', 'python -m pip install --requirement=requirements.txt']) {
    const r = await check(command, { files });
    assert.equal(r.decision, 'deny', command);
    assert.match(r.text, /django@3\.2\.0/);
  }
  const constrained = await check('pip install -c limits.txt django', { files: { 'limits.txt': 'django==3.2.0\nevilpy==1.0.0\n' } });
  assert.match(constrained.text, /django@3\.2\.0/);
  assert.doesNotMatch(constrained.text, /evilpy/); // constraints do not install anything
});

test('pip: withdrawn, very new and too-new-for-this-Python releases', async () => {
  assert.match((await check('pip install pulled==1.0.1')).text, /withdrawn \(yanked\).*broke everything/);
  assert.equal((await check('pip install pulled')).decision, 'allow'); // pip skips the yanked one
  assert.match((await check('pip install fresh')).text, /very new package/);
  assert.equal((await check('pip install modern')).decision, 'allow');
  assert.match((await check('pip install modern==2.0.0')).text, /does not exist/);
});

test('pip: installed versions count, and major upgrades ask', async () => {
  const files = { '.venv/lib/python3.13/site-packages/django-3.2.0.dist-info/METADATA': '' };
  const env = { VIRTUAL_ENV: '.venv' };
  const dir = project(files);
  const kept = await check('pip install django', { files, env: { VIRTUAL_ENV: path.join(dir, '.venv') } });
  assert.match(kept.text, /django@3\.2\.0/);
  const upgraded = await check('pip install -U django', { files, env: { VIRTUAL_ENV: path.join(dir, '.venv') } });
  assert.match(upgraded.text, /django@5\.1\.4 is a MAJOR upgrade from 3\.2\.0/);
  const pinned = await check('pip install django==5.1.4', { files: { 'requirements.txt': 'django==4.2.16\n' }, env });
  assert.match(pinned.text, /MAJOR upgrade from 4\.2\.16/);
});

test('pip: what cannot be read or looked up is never reported as fine', async () => {
  for (const command of [
    'pip install .',
    'pip install -e ./lib',
    'pip install git+https://example.com/x.git',
    'pip install https://example.com/x.whl',
    'pip install "requests @ https://example.com/x.tar.gz"',
    'pip install $PKG',
    'pip install -r missing.txt',
    'poetry run pip install requests',
  ]) {
    const r = await check(command);
    assert.equal(r.decision, 'ask', command);
    assert.match(r.text, /NOT CHECKED/, command);
  }
});

test('pip: with a custom index, names are not sent anywhere', async () => {
  for (const [command, options] of [
    ['pip install --index-url https://pypi.example.com/simple secret', {}],
    ['pip install -i https://pypi.example.com/simple secret', {}],
    ['PIP_EXTRA_INDEX_URL=https://pypi.example.com pip install secret', {}],
    ['pip install -r r.txt', { files: { 'r.txt': '--extra-index-url https://pypi.example.com\nsecret\n' } }],
    ['pip install secret', { env: { PIP_INDEX_URL: 'https://pypi.example.com' } }],
  ]) {
    const calls = [];
    const r = await check(command, { ...options, fetch: fakeFetch(calls) });
    assert.equal(r.decision, 'ask', command);
    assert.equal(calls.length, 0, command);
  }
});

test('pip: unrelated commands stay quiet', async () => {
  for (const command of ['pip list', 'pip --version', 'python script.py install', 'echo pip install evilpy', 'python -m pytest']) {
    assert.equal((await check(command)).out, null, command);
  }
});

async function afterChange(before, after, fetch = fakeFetch()) {
  const dir = project(before);
  const data = tempProject();
  const env = { HOME: data, CLAUDE_PLUGIN_DATA: data };
  const input = { session_id: 's', tool_use_id: 'u', cwd: dir, hook_event_name: 'PostToolUse', tool_input: { command: 'true' } };
  await pre.run(input, { env, fetch, cacheDir: null });
  for (const [name, text] of Object.entries(after)) fs.writeFileSync(path.join(dir, name), text);
  const npm = async () => { throw new Error('npm must not run for Python files'); };
  const out = await post.run(input, { env, npm, fetch, cacheDir: null });
  return out && out.hookSpecificOutput.additionalContext;
}

test('after requirements.txt changes: reports problems and outdated packages', async () => {
  const text = await afterChange({ 'requirements.txt': '' }, { 'requirements.txt': 'django==3.2.0\nrequests\n' });
  assert.match(text, /1 pinned package\(s\), 1 known problem/);
  assert.match(text, /CRITICAL.*GHSA-py/);
  assert.match(text, /1 package\(s\) without an exact "==" version were NOT CHECKED/);
  assert.match(text, /django: current 3\.2\.0, latest 5\.1\.4 \(latest is a MAJOR upgrade\)/);
});

test('after requirements.txt changes with no internet: says the check failed', async () => {
  const offline = async () => { throw new TypeError('fetch failed'); };
  const text = await afterChange({}, { 'requirements-dev.txt': 'django==3.2.0\n' }, offline);
  assert.match(text, /FAILED.*Do not treat this as safe/);
  assert.match(text, /Could not check 1 package/);
});
