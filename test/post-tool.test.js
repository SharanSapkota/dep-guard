'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const pre = require('../src/pre-tool');
const post = require('../src/post-tool');
const { fakeFetch, tempProject } = require('./fake');

const AUDIT = { code: 1, stdout: JSON.stringify({
  metadata: { vulnerabilities: { critical: 0, high: 1, moderate: 0, low: 0 } },
  vulnerabilities: { lodash: { name: 'lodash', severity: 'high', isDirect: true, fixAvailable: { name: 'lodash', version: '5.0.0', isSemVerMajor: true } } },
}) };
const OUTDATED = { code: 1, stdout: JSON.stringify({ ms: { current: '1.0.0', wanted: '1.0.0', latest: '2.1.3' } }) };
const npm = async (args) => (args[0] === 'audit' ? AUDIT : OUTDATED);

async function around(change, { runner = npm, tool = { command: 'true' } } = {}) {
  const dir = tempProject({ dependencies: { ms: '^1.0.0' } });
  const data = tempProject();
  const env = { HOME: data, CLAUDE_PLUGIN_DATA: data };
  const input = { session_id: 's', tool_use_id: 'u', cwd: dir, hook_event_name: 'PostToolUse', tool_input: tool.file ? { file_path: path.join(dir, tool.file) } : tool };
  await pre.run(input, { env, fetch: fakeFetch(), cacheDir: null });
  change(dir);
  const out = await post.run(input, { env, npm: runner });
  return out && out.hookSpecificOutput.additionalContext;
}

const edit = (dir) => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { ms: '^2.0.0' } }));

test('reports audit and outdated after package.json changes', async () => {
  const text = await around(edit);
  assert.match(text, /1 high/);
  assert.match(text, /lodash \(high, direct\).*MAJOR upgrade: ask the user first/);
  assert.match(text, /ms: current 1\.0\.0.*latest 2\.1\.3 \(latest is a MAJOR upgrade\)/);
  assert.match(text, /changed the major version of ms/);
  assert.match(text, /does NOT cover new entries/);
});

test('works for Edit and Write too, and for a new lockfile', async () => {
  assert.match(await around(edit, { tool: { file: 'package.json' } }), /npm audit/);
  assert.match(await around((d) => fs.writeFileSync(path.join(d, 'package-lock.json'), '{}')), /npm audit/);
});

test('says nothing when package files did not change', async () => {
  assert.equal(await around(() => {}), null);
});

test('a failed audit is reported as failed, never as clean', async () => {
  const broken = [
    { code: 1, stdout: JSON.stringify({ message: 'request failed, ECONNREFUSED', error: {} }) },
    { code: 1, stdout: '' },
    { code: null, killed: true, stdout: '' },
  ];
  for (const result of broken) {
    const text = await around(edit, { runner: async () => result });
    assert.match(text, /npm audit FAILED/);
    assert.match(text, /npm outdated FAILED/);
    assert.doesNotMatch(text, /0 critical/);
  }
});
