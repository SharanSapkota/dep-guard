'use strict';
// The shared checker: what does OSV know about these packages? No opinions here.
const API = 'https://api.osv.dev/v1';
const RANK = { CRITICAL: 4, HIGH: 3, MODERATE: 2, MEDIUM: 2, LOW: 1 };

function batchShape(expected) {
  return (d) => {
    if (!Array.isArray(d.results) || d.results.length !== expected) throw new Error('shape');
    for (const r of d.results) {
      if (!r || typeof r !== 'object' || (r.vulns && !Array.isArray(r.vulns))) throw new Error('shape');
    }
    return d;
  };
}

async function queryIds(getJson, queries) {
  const ids = queries.map(() => []);
  let pending = queries.map((q, i) => ({ q, i }));
  for (let page = 0; pending.length; page++) {
    if (page === 10) throw new Error('api.osv.dev: too many result pages');
    const next = [];
    for (let at = 0; at < pending.length; at += 1000) {
      const chunk = pending.slice(at, at + 1000);
      const body = JSON.stringify({ queries: chunk.map((c) => c.q) });
      const { status, data } = await getJson(`${API}/querybatch`, { body, transform: batchShape(chunk.length) });
      if (status !== 200) throw new Error(`api.osv.dev: HTTP ${status}`);
      data.results.forEach((r, n) => {
        const { q, i } = chunk[n];
        for (const v of r.vulns || []) ids[i].push(String(v.id));
        if (r.next_page_token) next.push({ i, q: { ...q, page_token: r.next_page_token } });
      });
    }
    pending = next;
  }
  return ids;
}

const canonical = (p, name) => (p === 'PyPI' ? String(name).toLowerCase().replace(/[-_.]+/g, '-') : name);

function fixedVersions(detail, pkg) {
  const out = new Set();
  for (const a of detail.affected || []) {
    if (!a.package || a.package.ecosystem !== pkg.ecosystem || canonical(pkg.ecosystem, a.package.name) !== pkg.name) continue;
    for (const range of a.ranges || []) {
      if (range.type === 'GIT') continue;
      for (const e of range.events || []) if (e.fixed) out.add(String(e.fixed));
    }
  }
  return [...out];
}

const rating = (d) => {
  const word = String((d && d.database_specific && d.database_specific.severity) || '').toUpperCase();
  return !RANK[word] ? 'UNKNOWN' : word === 'MEDIUM' ? 'MODERATE' : word;
};

/** Reports that share an id or alias describe the same problem. */
function groups(ids, details) {
  const out = [];
  for (const id of ids) {
    const d = details.get(id);
    const names = new Set([id, ...((d && d.aliases) || [])]);
    const same = out.filter((g) => [...names].some((n) => g.names.has(n)));
    const group = { ids: [id], names };
    for (const g of same) {
      group.ids.unshift(...g.ids);
      g.names.forEach((n) => group.names.add(n));
      out.splice(out.indexOf(g), 1);
    }
    out.push(group);
  }
  return out;
}

/**
 * packages: [{ ecosystem, name, version|null }]
 * returns { findings: [...], errors: [string] }. Any error means the result is incomplete.
 */
async function checkPackages(getJson, packages) {
  const findings = [];
  const errors = [];
  if (!packages.length) return { findings, errors };

  let ids;
  try {
    ids = await queryIds(getJson, packages.map((p) => ({
      package: { name: p.name, ecosystem: p.ecosystem },
      ...(p.version ? { version: p.version } : {}),
    })));
  } catch (err) {
    return { findings, errors: [err.message] };
  }

  const details = new Map();
  async function fetchDetails(wanted) {
    let cursor = 0;
    async function worker() {
      while (cursor < wanted.length) {
        const id = wanted[cursor++];
        try {
          const { status, data } = await getJson(`${API}/vulns/${encodeURIComponent(id)}`, {
            transform: (d) => { if (d.id !== id) throw new Error('shape'); return d; },
          });
          if (status !== 200) throw new Error(`api.osv.dev: no details for ${id}`);
          details.set(id, data);
        } catch (err) {
          errors.push(err.message);
        }
      }
    }
    await Promise.all(Array.from({ length: 24 }, worker));
  }
  await fetchDetails([...new Set(ids.flat())]);

  // An unrated report may point to a rated GitHub report that the query did not return.
  const linked = [...details.values()]
    .filter((d) => rating(d) === 'UNKNOWN')
    .flatMap((d) => (d.aliases || []).filter((a) => a.startsWith('GHSA-') && !details.has(a)));
  const before = errors.length;
  await fetchDetails([...new Set(linked)]);
  errors.length = before; // a missing extra rating just leaves it UNKNOWN, which asks

  packages.forEach((pkg, i) => {
    for (const group of groups([...new Set(ids[i])], details)) {
      const known = [...group.names].map((n) => details.get(n)).filter(Boolean);
      const live = known.filter((d) => !d.withdrawn);
      if (known.length && !live.length) continue;
      const malware = [...group.names].some((n) => n.startsWith('MAL-'));
      // Without a version, OSV returns every old advisory. Only malware reports still apply then.
      if (!pkg.version && !malware) continue;
      const severity = live.map(rating).sort((a, b) => (RANK[b] || 0) - (RANK[a] || 0))[0] || 'UNKNOWN';
      const id = group.ids.find((x) => x.startsWith(malware ? 'MAL-' : 'GHSA-')) || group.ids[0];
      findings.push({
        name: pkg.name,
        version: pkg.version,
        id,
        malware,
        severity,
        summary: live.map((d) => d.summary).find(Boolean) || '',
        fixed: [...new Set(live.flatMap((d) => fixedVersions(d, pkg)))],
      });
    }
  });
  return { findings, errors: [...new Set(errors)] };
}

module.exports = { checkPackages };
