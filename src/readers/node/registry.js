'use strict';
// Looks a package up on the public npm registry.
function summarise(doc) {
  if (!doc.name || !doc.versions || typeof doc.versions !== 'object') throw new Error('shape');
  const versions = {};
  for (const [v, info] of Object.entries(doc.versions)) versions[v] = info.deprecated ? String(info.deprecated) : '';
  return { tags: doc['dist-tags'] || {}, versions, time: doc.time || {} };
}

/** null when the package does not exist. Throws when we could not find out. */
async function lookup(getJson, name) {
  const url = `https://registry.npmjs.org/${name.replace('/', '%2F')}`;
  const { status, data } = await getJson(url, { transform: summarise });
  return status === 404 ? null : data;
}

module.exports = { lookup };
