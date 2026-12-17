'use strict';
// Reads requirements files and requirement lines. Never writes, never runs anything.
const fs = require('node:fs');
const path = require('node:path');

const NAME = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*(.*)$/;
const normalise = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');

/** "requests[socks]>=2,<3 ; python_version > '3'" -> { name, spec } or null. */
function parseRequirement(text) {
  const line = String(text).split(';')[0].trim();
  if (!line || /[/\\]|^\.|:\/\/|@|\$\{|\.(whl|tar\.gz|zip|tar\.bz2)$/i.test(line)) return null;
  const m = NAME.exec(line);
  if (!m) return null;
  const spec = m[3].trim();
  if (spec && !/^[(=!~<>]/.test(spec)) return null;
  return { name: normalise(m[1]), spec };
}

/** Returns { entries: [{name, spec}], indexes: [url], problems: [text], files: [path] } */
function readFile(file, out = { entries: [], constraints: [], indexes: [], problems: [], files: [] }, asConstraint = false) {
  const full = path.resolve(file);
  if (out.files.includes(full)) return out;
  out.files.push(full);
  let text;
  try {
    if (fs.statSync(full).size > 2 * 1024 * 1024) throw new Error('too large');
    text = fs.readFileSync(full, 'utf8');
  } catch {
    out.problems.push(`the file ${path.basename(full)} could not be read`);
    return out;
  }
  for (let line of text.replace(/\\\r?\n/g, '').split(/\r?\n/)) {
    line = line.replace(/(^|\s)#.*$/, '').replace(/\s--(hash|config-settings|global-option)[= ]\S+/g, '').trim();
    if (!line) continue;
    const option = /^(-r|--requirement|-c|--constraint|-i|--index-url|--extra-index-url|-f|--find-links|-e|--editable)(?:\s*=\s*|\s*)(.*)$/.exec(line);
    if (option) {
      const [, flag, value] = option;
      if (flag === '-r' || flag === '--requirement') readFile(path.resolve(path.dirname(full), value), out, asConstraint);
      else if (flag === '-c' || flag === '--constraint') readFile(path.resolve(path.dirname(full), value), out, true);
      else if (flag === '-e' || flag === '--editable') out.problems.push(`editable install "${value}" is not a registry package`);
      else out.indexes.push(value);
    } else if (!line.startsWith('-')) {
      const req = parseRequirement(line);
      if (req) (asConstraint ? out.constraints : out.entries).push(req);
      else out.problems.push(`"${line}" is not a registry package`);
    }
  }
  return out;
}

/** The exact version of a "==1.2.3" requirement, or null. */
function pinned(spec) {
  const m = /^===?\s*([^\s,*]+)$/.exec(spec);
  return m ? m[1] : null;
}

module.exports = { parseRequirement, readFile, pinned, normalise };
