'use strict';
// When package files changed, run npm audit and npm outdated and report to Claude.
const { execFile } = require('node:child_process');
const path = require('node:path');
const { clean } = require('./decision/decide');
const { majorKey } = require('./version');
const snapshot = require('./snapshot');
const { pythonReport } = require('./python-audit');

// Fixed arguments only: nothing from a package or a command goes into these.
const AUDIT = ['audit', '--json', '--fetch-retries=0'];
const OUTDATED = ['outdated', '--json', '--prefer-online', '--fetch-retries=0'];

function runNpm(args, cwd) {
  const windows = process.platform === 'win32';
  const file = windows ? process.execPath : 'npm';
  const argv = windows ? [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args] : args;
  return new Promise((resolve) => {
    execFile(file, argv, { cwd, timeout: 25000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout) => {
      resolve({ code: err ? err.code : 0, killed: Boolean(err && err.killed), stdout });
    });
  });
}

function parseOutput(result) {
  if (result.killed) return { failed: 'timed out' };
  let data;
  try { data = JSON.parse(result.stdout || (result.code === 0 ? '{}' : '')); } catch { return { failed: 'gave no readable result' }; }
  if (data.error) return { failed: clean(data.message || data.error.summary || data.error.code || 'npm reported an error', 200) };
  return { data };
}

function auditReport(result) {
  const { data, failed } = parseOutput(result);
  if (failed || !data.metadata || !data.metadata.vulnerabilities) {
    return [`npm audit FAILED (${failed || 'unexpected output'}). Vulnerabilities are unknown; do not treat this as safe.`];
  }
  const c = data.metadata.vulnerabilities;
  const lines = [`npm audit: ${c.critical} critical, ${c.high} high, ${c.moderate} moderate, ${c.low} low.`];
  const rank = { critical: 4, high: 3, moderate: 2, low: 1, info: 0 };
  const list = Object.values(data.vulnerabilities || {}).sort((a, b) => rank[b.severity] - rank[a.severity]);
  for (const v of list.slice(0, 15)) {
    const fix = v.fixAvailable;
    const how = !fix ? 'no fix available'
      : fix === true ? 'fix available without a major change'
        : `fix: ${clean(fix.name)}@${clean(fix.version, 30)}${fix.isSemVerMajor ? ' (MAJOR upgrade: ask the user first)' : ''}`;
    lines.push(`- ${clean(v.name)} (${v.severity}, ${v.isDirect ? 'direct' : 'indirect'}): ${how}`);
  }
  if (list.length > 15) lines.push(`- ...and ${list.length - 15} more`);
  return lines;
}

function outdatedReport(result) {
  const { data, failed } = parseOutput(result);
  if (failed) return [`npm outdated FAILED (${failed}). It is unknown which packages are out of date.`];
  const rows = Object.entries(data);
  const lines = [`npm outdated: ${rows.length} package(s) behind.`];
  for (const [name, value] of rows.slice(0, 15)) {
    const v = Array.isArray(value) ? value[0] : value;
    const major = v.latest && majorKey(v.latest) !== majorKey(v.current || v.wanted) ? ' (latest is a MAJOR upgrade)' : '';
    lines.push(`- ${clean(name)}: current ${v.current || 'not installed'}, wanted ${v.wanted}, latest ${v.latest}${major}`);
  }
  if (rows.length > 15) lines.push(`- ...and ${rows.length - 15} more`);
  return lines;
}

function majorEdits(before, after) {
  const first = (range) => { const m = /(\d+)(\.\d+)?/.exec(range || ''); return m && majorKey(`${m[1]}${m[2] || '.0'}`); };
  return Object.keys(after.deps)
    .filter((n) => before.deps[n] && first(before.deps[n]) && first(after.deps[n]) && first(before.deps[n]) !== first(after.deps[n]))
    .map((n) => `package.json changed the major version of ${clean(n)}: ${clean(before.deps[n], 30)} -> ${clean(after.deps[n], 30)}. Confirm the user agreed to this.`);
}

function stale(before, after) {
  return before.hashes[0] !== after.hashes[0] && before.hashes[1] === after.hashes[1]
    ? ['The lockfile did not change, so npm audit does NOT cover new entries in package.json until they are installed.']
    : [];
}

async function run(input, { env = process.env, npm = runNpm, ...network } = {}) {
  const changed = snapshot.changes(input, env);
  if (!changed.length) return null;
  const sections = await Promise.all(changed.slice(0, 3).map(async ({ before, after, node, changed }) => {
    const lines = [`dep-guard: package files changed in ${after.dir}`];
    if (node) {
      const [audit, outdated] = await Promise.all([npm(AUDIT, after.dir), npm(OUTDATED, after.dir)]);
      lines.push(...majorEdits(before, after), ...stale(before, after), ...auditReport(audit), ...outdatedReport(outdated));
    }
    if (changed.length) lines.push(...await pythonReport(changed, { ...network, previous: before.locked }));
    return lines.join('\n');
  }));
  const message = sections.join('\n\n');
  return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: message } };
}

module.exports = { run, auditReport, outdatedReport };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (d) => { raw += d; });
  process.stdin.on('end', async () => {
    let out;
    try {
      out = await run(JSON.parse(raw));
    } catch (err) {
      out = { systemMessage: `dep-guard: the audit after this change failed (${String(err.message).slice(0, 200)}).` };
    }
    if (out) process.stdout.write(JSON.stringify(out));
  });
}
