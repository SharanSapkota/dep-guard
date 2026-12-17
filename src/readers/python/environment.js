'use strict';
// What the machine tells us: custom indexes, installed versions, the Python version.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalise } = require('./requirements');

const PUBLIC = /^["']?https?:\/\/(pypi\.org|pypi\.python\.org)(\/|["']?$)/;

function hasCustomIndex(env, venv) {
  const home = env.HOME || os.homedir();
  if ([env.PIP_INDEX_URL, env.PIP_EXTRA_INDEX_URL, env.PIP_FIND_LINKS].some((u) => u && !PUBLIC.test(u))) return true;
  const files = [env.PIP_CONFIG_FILE, '/etc/pip.conf', path.join(home, '.pip/pip.conf'), path.join(home, '.config/pip/pip.conf'),
    path.join(home, 'Library/Application Support/pip/pip.conf'), venv && path.join(venv, 'pip.conf')];
  return files.filter(Boolean).some((file) => {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
    return text.split(/\r?\n/).some((line) => {
      const m = /^\s*(index-url|extra-index-url|find-links)\s*[=:]\s*(\S*)/.exec(line);
      return m && !PUBLIC.test(m[2]);
    });
  });
}

/** name -> installed version, for a virtual environment we know about. */
function installed(venv) {
  const found = new Map();
  if (!venv) return found;
  let sites = [path.join(venv, 'Lib/site-packages')];
  try { sites = sites.concat(fs.readdirSync(path.join(venv, 'lib')).map((d) => path.join(venv, 'lib', d, 'site-packages'))); } catch { /* none */ }
  for (const site of sites) {
    let names = [];
    try { names = fs.readdirSync(site); } catch { continue; }
    for (const entry of names) {
      const m = /^(.+?)-([^-]+)\.dist-info$/.exec(entry);
      if (m) found.set(normalise(m[1]), m[2]);
    }
  }
  return found;
}

function pythonVersion(venv) {
  if (venv) {
    try {
      const m = /^version(?:_info)?\s*=\s*(\d+\.\d+(\.\d+)?)/m.exec(fs.readFileSync(path.join(venv, 'pyvenv.cfg'), 'utf8'));
      if (m) return m[1];
    } catch { /* fall through */ }
  }
  try {
    // Fixed arguments, no shell.
    const m = /(\d+\.\d+\.\d+)/.exec(execFileSync('python3', ['--version'], { timeout: 3000, encoding: 'utf8' }));
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

module.exports = { hasCustomIndex, installed, pythonVersion, PUBLIC };
