'use strict';
// Sample bundles were written for 2026-12-07. Rules look back a few days, so the checks move every date (not birthDate) by the days since then.
const WRITTEN = Date.UTC(2026, 11, 7), DAY = 86400000;
const current = (text, now = Date.now()) => {
  const shift = Math.floor((now - WRITTEN) / DAY) * DAY;
  return text.replace(/"(onsetDateTime|effectiveDateTime)"(\s*:\s*)"(\d{4}-\d{2}-\d{2})/g,
    (m, key, sep, day) => `"${key}"${sep}"${new Date(Date.parse(day) + shift).toISOString().slice(0, 10)}`);
};
module.exports = { current };
