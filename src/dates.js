'use strict';
/*
 * "What is today?" on this computer's clock and time zone. This is the only place that should answer it:
 * toISOString() is UTC, which is already tomorrow during a US evening.
 * (Arithmetic on YYYY-MM-DD strings elsewhere uses UTC on purpose, so DST can't shift a day.)
 */
const pad = n => String(n).padStart(2, '0');

/** Local calendar date as YYYY-MM-DD. */
const todayStr = (now = new Date()) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
/** Local calendar month as YYYY-MM. */
const thisMonthStr = now => todayStr(now).slice(0, 7);

module.exports = { todayStr, thisMonthStr };
