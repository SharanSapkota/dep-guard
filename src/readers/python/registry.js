'use strict';
// Looks a package up on PyPI.
const INACTIVE = 'Development Status :: 7 - Inactive';

function summarise(doc) {
  if (!doc.info || !doc.releases || typeof doc.releases !== 'object') throw new Error('shape');
  const releases = {};
  for (const [version, files] of Object.entries(doc.releases)) {
    if (!files.length) continue; // nothing to install
    const times = files.map((f) => f.upload_time_iso_8601).filter(Boolean).sort();
    releases[version] = {
      time: times[0],
      yanked: files.every((f) => f.yanked),
      reason: (files.find((f) => f.yanked_reason) || {}).yanked_reason || '',
      requiresPython: (files.find((f) => f.requires_python) || {}).requires_python || '',
      sourceOnly: files.every((f) => f.packagetype === 'sdist'),
    };
  }
  return { releases, inactive: (doc.info.classifiers || []).includes(INACTIVE) };
}

/** null when the package does not exist. Throws when we could not find out. */
async function lookup(getJson, name) {
  const { status, data } = await getJson(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, { transform: summarise });
  return status === 404 ? null : data;
}

module.exports = { lookup };
