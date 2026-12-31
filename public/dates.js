'use strict';
/*
 * "What is today?" in the browser's time zone. This is the only place that should answer it:
 * toISOString() is UTC, which is already tomorrow during a US evening.
 * (Arithmetic on YYYY-MM-DD strings in app.js uses UTC on purpose, so DST can't shift a day.)
 */
const pad2 = n => String(n).padStart(2, '0');
const localDate = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const today = () => localDate(new Date());
const thisMonth = () => today().slice(0, 7);

/** SQLite datetime('now') values are UTC "YYYY-MM-DD HH:MM:SS"; show them in local time, same format. */
function localStamp(utc) {
  if (!utc) return '';
  const d = new Date(`${utc.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? utc : `${localDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

if (typeof module !== 'undefined') module.exports = { today, thisMonth, localStamp }; // for the tests
