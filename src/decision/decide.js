'use strict';
// The rules: allow, ask or block. No file or network access.
const { majorKey } = require('../version');

const MAX_LINES = 15;

// Advisory and registry text is written by strangers: flatten and shorten it.
const clean = (s, max = 100) => String(s).replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, max);
const label = (x) => clean(x.version ? `${x.name}@${x.version}` : x.name, 90);

const ASK_FACTS = {
  missing: (f) => `${label(f)} does not exist on the public registry${f.detail ? ` (${clean(f.detail)})` : ''}. Check the spelling.`,
  deprecated: (f) => `${label(f)} is deprecated. Publisher's message: "${clean(f.detail)}"`,
  yanked: (f) => `${label(f)} was withdrawn (yanked) by its publisher.${f.detail ? ` Reason: "${clean(f.detail)}"` : ''}`,
  'new-package': (f) => `${label(f)} is a very new package (first published ${f.detail} days ago).`,
  'new-version': (f) => `${label(f)} is a very new version (published ${f.detail} days ago).`,
  'major-upgrade': (f) => `${label(f)} is a MAJOR upgrade from ${clean(f.detail)}. It needs your OK.`,
  'force-fix': () => '"npm audit fix --force" can install breaking major versions. It needs your OK.',
  unchecked: (f) => `NOT CHECKED: ${clean(f.detail, 160)}`,
};
const NOTE_FACTS = {
  'deprecated-indirect': (f) => `${label(f)} (indirect) is deprecated.`,
  info: (f) => clean(f.detail, 160),
};

function describe(v) {
  const kind = v.malware ? 'MALWARE report' : `${v.severity} severity`;
  let line = `${label(v)}: ${kind} ${v.id}${v.summary ? ` - ${clean(v.summary)}` : ''}`;
  if (!v.malware && v.fixed.length) {
    const fixes = v.fixed.slice(0, 3).map((f) => (v.version && majorKey(f) !== majorKey(v.version) ? `${clean(f, 30)} (major)` : clean(f, 30)));
    line += ` [fixed in ${fixes.join(', ')}]`;
  }
  return line;
}

const blocks = (v) => v.malware || v.severity === 'CRITICAL' || v.severity === 'HIGH';
const asks = (v) => v.severity === 'MODERATE' || v.severity === 'UNKNOWN';
const order = { CRITICAL: 4, HIGH: 3, UNKNOWN: 2, MODERATE: 1, LOW: 0 };

function list(lines) {
  const unique = [...new Set(lines)];
  const shown = unique.slice(0, MAX_LINES).map((l) => `- ${l}`);
  if (unique.length > MAX_LINES) shown.push(`- ...and ${unique.length - MAX_LINES} more`);
  return shown.join('\n');
}

/** returns { decision: 'block'|'ask'|'allow', message } */
function decide({ findings = [], facts = [], errors = [] }) {
  const sorted = [...findings].sort((a, b) => (b.malware - a.malware) || (order[b.severity] - order[a.severity]));
  const blocking = sorted.filter(blocks).map(describe);
  const asking = [
    ...errors.map((e) => `NOT CHECKED: the lookup failed (${clean(e, 160)}).`),
    ...facts.filter((f) => ASK_FACTS[f.type]).map((f) => ASK_FACTS[f.type](f)),
    ...sorted.filter((v) => !blocks(v) && asks(v)).map(describe),
  ];
  const notes = [
    ...sorted.filter((v) => !blocks(v) && !asks(v)).map(describe),
    ...facts.filter((f) => NOTE_FACTS[f.type]).map((f) => NOTE_FACTS[f.type](f)),
  ];
  const unchecked = errors.length > 0 || facts.some((f) => f.type === 'unchecked');

  if (blocking.length) {
    const rest = asking.length ? `\nAlso:\n${list(asking)}` : '';
    return { decision: 'block', message: `dep-guard BLOCKED this command:\n${list(blocking)}${rest}\nChoose a fixed version. Prefer a patch or minor update.` };
  }
  if (asking.length) {
    const head = unchecked
      ? 'dep-guard could NOT complete the safety check, so this is not known to be safe. Run it anyway?'
      : 'dep-guard needs your OK before this runs:';
    return { decision: 'ask', message: `${head}\n${list([...asking, ...notes])}` };
  }
  return { decision: 'allow', message: notes.length ? `dep-guard notes:\n${list(notes)}` : '' };
}

module.exports = { decide, clean, describe };
