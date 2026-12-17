'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { run } = require('../src/pre-tool');
const { fakeFetch, reply, tempProject } = require('./fake');

async function check(command, { fetch = fakeFetch(), manifest = { name: 't' }, lock, cwd, deadlineMs } = {}) {
  const dir = cwd || tempProject(manifest, lock);
  const data = tempProject();
  const out = await run(
    { session_id: 's', tool_use_id: 't', cwd: dir, tool_name: 'Bash', tool_input: { command } },
    { env: { HOME: data, CLAUDE_PLUGIN_DATA: data }, fetch, cacheDir: null, deadlineMs },
  );
  const h = (out && out.hookSpecificOutput) || {};
  return { decision: h.permissionDecision || 'allow', text: h.permissionDecisionReason || h.additionalContext || '', out };
}

test('safe package is allowed, without claiming it is safe', async () => {
  const r = await check('npm install ms');
  assert.equal(r.decision, 'allow');
  assert.match(r.text, /no known problems found.*not a guarantee/);
});

test('vulnerable package (high) is blocked and names the fix', async () => {
  const r = await check('npm i lodash@4.17.4');
  assert.equal(r.decision, 'deny');
  assert.match(r.text, /lodash@4\.17\.4: HIGH.*GHSA-high.*fixed in 4\.17\.21/);
});

test('moderate and unrated vulnerabilities ask; low only notes', async () => {
  assert.equal((await check('npm add ms@1.0.0')).decision, 'ask');
  assert.equal((await check('npm add minimist@0.0.8')).decision, 'ask');
  const low = await check('npm add minimist@1.2.8');
  assert.equal(low.decision, 'allow');
  assert.match(low.text, /LOW/);
});

test('malware is blocked, even when the package was removed from the registry', async () => {
  assert.match((await check('npm i evil')).text, /MALWARE/);
  const gone = await check('npm i gone-malware');
  assert.equal(gone.decision, 'deny');
});

test('fake package warns that it does not exist', async () => {
  const r = await check('npm install definitely-not-real-xyz');
  assert.equal(r.decision, 'ask');
  assert.match(r.text, /definitely-not-real-xyz does not exist/);
});

test('version that does not exist warns', async () => {
  assert.match((await check('npm i ms@9.9.9')).text, /does not exist/);
});

test('deprecated and very new packages warn', async () => {
  assert.match((await check('npm i oldlib')).text, /deprecated/);
  assert.match((await check('npm i newborn')).text, /very new package/);
});

test('no internet: asks and says it was not checked', async () => {
  const offline = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };
  const r = await check('npm install ms lodash', { fetch: offline });
  assert.equal(r.decision, 'ask');
  assert.match(r.text, /could NOT complete.*not known to be safe/);
  assert.match(r.text, /ENOTFOUND/);
  assert.doesNotMatch(r.text, /no known problems/);
});

test('timeout, bad response, server error and malformed results all ask', async () => {
  const cases = {
    'timed out': async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); },
    'bad response': async () => reply(200, '<html>'),
    'HTTP 500': async () => reply(500, 'oops'),
    'short result list': async (url, o) => (url.includes('querybatch') ? reply(200, { results: [] }) : fakeFetch()(url, o)),
    'missing details': async (url, o) => (url.includes('/vulns/') ? reply(500, '') : fakeFetch()(url, o)),
  };
  for (const [label, fetch] of Object.entries(cases)) {
    const r = await check('npm i lodash@4.17.4', { fetch });
    assert.equal(r.decision, 'ask', label);
    assert.match(r.text, /NOT complete/, label);
  }
  const late = await check('npm i ms', { deadlineMs: 0 });
  assert.match(late.text, /ran out of time/);
});

test('several packages in one command: all are checked and the worst wins', async () => {
  const r = await check('npm install ms lodash@4.17.4 oldlib');
  assert.equal(r.decision, 'deny');
  assert.match(r.text, /lodash/);
  assert.match(r.text, /oldlib/);
});

test('chained and wrapped commands are all found', async () => {
  for (const command of [
    'npm i ms && npm i lodash@4.17.4',
    'cd . && sudo npm add lodash@4.17.4 -D',
    'bash -c "npm i lodash@4.17.4"',
    'FOO=1 npm --loglevel silent i lodash@4.17.4 2>&1 | tail -1',
    'echo $(npm i lodash@4.17.4)',
  ]) assert.equal((await check(command)).decision, 'deny', command);
});

test('scoped packages, with and without versions', async () => {
  assert.equal((await check('npm i @scope/safe')).decision, 'allow');
  assert.equal((await check('npm i @scope/safe@^3')).decision, 'allow');
  const r = await check('npm i @scope/safe @scope/bad@1.0.0');
  assert.equal(r.decision, 'deny');
  assert.match(r.text, /@scope\/bad@1\.0\.0: CRITICAL/);
});

test('what cannot be read or looked up is never reported as fine', async () => {
  for (const command of [
    'npm i $PKG',
    'npm i ./local-folder',
    'npm i github:user/repo',
    'echo x | xargs npm i',
    'npm i --registry https://npm.example.com ms',
    'npm update',
  ]) {
    const r = await check(command);
    assert.equal(r.decision, 'ask', command);
    assert.match(r.text, /NOT CHECKED/, command);
  }
});

test('private registry names are not sent anywhere', async () => {
  const calls = [];
  const dir = tempProject({ name: 't' });
  require('node:fs').writeFileSync(path.join(dir, '.npmrc'), '@scope:registry=https://npm.example.com/\n');
  const r = await check('npm i @scope/secret', { cwd: dir, fetch: fakeFetch(calls) });
  assert.equal(r.decision, 'ask');
  assert.equal(calls.length, 0);
});

test('major upgrades and "audit fix --force" ask', async () => {
  const major = await check('npm i ms@2', { manifest: { dependencies: { ms: '^1.0.0' } }, lock: { ms: '1.0.0' } });
  assert.match(major.text, /MAJOR upgrade from 1\.0\.0/);
  assert.equal((await check('npm audit fix --force')).decision, 'ask');
  assert.equal((await check('npm audit fix')).decision, 'allow');
});

test('a bare name already in package.json stays on its range, as npm does', async () => {
  const r = await check('npm i ms', { manifest: { dependencies: { ms: '^1.0.0' } }, lock: { ms: '1.0.0' } });
  assert.match(r.text, /ms@1\.0\.0: MODERATE/);
});

test('bare install and ci check the lockfile, and package.json entries not yet locked', async () => {
  const manifest = { dependencies: { lodash: '^4' } };
  assert.equal((await check('npm ci', { manifest, lock: { lodash: '4.17.4' } })).decision, 'deny');
  assert.equal((await check('npm install', { manifest, lock: { lodash: '4.17.4' } })).decision, 'deny');
  assert.equal((await check('npm install', { manifest: { dependencies: { evil: '1.0.0' } } })).decision, 'deny');
});

test('unrelated commands cause no output and no network traffic', async () => {
  const calls = [];
  for (const command of ['ls -la', 'echo "npm install evil"', 'git commit -m "npm i evil"', 'npm test', 'cat <<EOF > a\nnpm i evil\nEOF']) {
    const r = await check(command, { fetch: fakeFetch(calls) });
    assert.equal(r.out, null, command);
  }
  assert.equal(calls.length, 0);
});

test('the real hook script reads stdin and prints a decision', () => {
  const dir = tempProject({ name: 't' });
  const data = tempProject();
  const stdout = execFileSync(process.execPath, ['--require', path.join(__dirname, 'fake.js'), path.join(__dirname, '../src/pre-tool.js')], {
    input: JSON.stringify({ session_id: 's', tool_use_id: 't', cwd: dir, tool_input: { command: 'npm i lodash@4.17.4' } }),
    env: { ...process.env, HOME: data, CLAUDE_PLUGIN_DATA: data },
  });
  assert.equal(JSON.parse(stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('a malicious version that was pulled from npm is still blocked', async () => {
  const r = await check('npm i ms@0.0.1', { fetch: async (url, o) => {
    if (url.includes('querybatch')) return reply(200, { results: [{ vulns: [{ id: 'MAL-1' }] }] });
    return fakeFetch()(url, o);
  } });
  assert.equal(r.decision, 'deny');
  assert.match(r.text, /MALWARE/);
});

test('a package named like an object property is handled normally', async () => {
  assert.match((await check('npm i constructor')).text, /constructor does not exist/);
});
