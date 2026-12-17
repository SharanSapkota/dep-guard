'use strict';
// Below 1.0.0 a minor bump can break things, so it counts as major.
function majorKey(v) {
  const [a, b] = String(v).split('.');
  return a === '0' ? `0.${b}` : a;
}

module.exports = { majorKey };
