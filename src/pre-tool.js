'use strict';
const { createHttp } = require('./checker/http');
const { checkPackages } = require('./checker/osv');
const { decide } = require('./decision/decide');
const node = require('./readers/node');
const python = require('./readers/python');
const snapshot = require('./snapshot');

function output(decision, message) {
  if (decision === 'allow') {
    return message ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: message }, systemMessage: message } : null;
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision === 'block' ? 'deny' : 'ask',
      permissionDecisionReason: message,
    },
    ...(decision === 'block' ? { systemMessage: message } : {}),
  };
}

/** Returns the JSON to print, or null to stay out of the way. */
async function run(input, options = {}) {
  const env = options.env || process.env;
  const command = input.tool_input && input.tool_input.command;
  let result = null, dirs = [];
  if (typeof command === 'string') {
    try {
      const getJson = createHttp(options);
      const context = { getJson, env, now: options.now, python: options.python };
      const read = await Promise.all([node.read(command, input.cwd, context), python.read(command, input.cwd, context)]);
      const found = {
        packages: read.flatMap((r) => r.packages),
        facts: read.flatMap((r) => r.facts),
        dirs: read.flatMap((r) => r.dirs),
        relevant: read.some((r) => r.relevant),
      };
      dirs = found.dirs;
      if (found.relevant) {
        const checked = await checkPackages(getJson, found.packages);
        const verdict = decide({ findings: checked.findings, errors: checked.errors, facts: found.facts });
        if (verdict.decision === 'allow' && !verdict.message && found.packages.length) {
          verdict.message = `dep-guard: no known problems found for ${found.packages.length} package(s). This is not a guarantee.`;
        }
        result = output(verdict.decision, verdict.message);
      }
    } catch (err) {
      // Only interrupt commands that could be installs; leave the rest of Bash alone.
      if (/npm|pip/.test(command)) {
        result = output('ask', `dep-guard failed, so this command was NOT checked (${String(err.message).slice(0, 200)}). Run it anyway?`);
      }
    }
  }
  try { snapshot.save(input, snapshot.watchedDirs(input, dirs), env); } catch { /* the audit afterwards is best effort */ }
  return result;
}

module.exports = { run };

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (d) => { raw += d; });
  process.stdin.on('end', async () => {
    let out;
    try {
      out = await run(JSON.parse(raw));
    } catch {
      out = output('ask', 'dep-guard could not read this request, so it was NOT checked. Run it anyway?');
    }
    if (out) process.stdout.write(JSON.stringify(out));
  });
}
