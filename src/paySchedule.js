'use strict';
// Paydays and the 10-month pay calendar.

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parse = s => new Date(`${s}T00:00:00Z`);
const addDays = (s, n) => { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
const lastDayOfMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12

function payMonths(settings) {
  return new Set(String(settings.pay_months || '').split(',').map(s => parseInt(s, 10)).filter(n => n >= 1 && n <= 12));
}

/** Expected paydays in [from, to] (inclusive, YYYY-MM-DD), skipping months with no paycheck (summer). */
function expectedPaydays(settings, from, to) {
  const months = payMonths(settings);
  const freq = settings.pay_frequency || 'monthly';
  const out = [];
  if (freq === 'biweekly') {
    const anchor = /^\d{4}-\d{2}-\d{2}$/.test(settings.pay_day) ? settings.pay_day : from;
    const diff = Math.round((parse(from) - parse(anchor)) / 86400000);
    let d = addDays(anchor, Math.ceil(diff / 14) * 14);
    for (; d <= to; d = addDays(d, 14)) if (months.has(parse(d).getUTCMonth() + 1)) out.push(d);
    return out;
  }
  const days = String(settings.pay_day || '31').split(',').map(s => parseInt(s, 10)).filter(n => n >= 1 && n <= 31);
  if (freq === 'semimonthly' && days.length < 2) days.push(15);
  const useDays = freq === 'semimonthly' ? days.slice(0, 2) : days.slice(0, 1);
  let y = parse(from).getUTCFullYear(), m = parse(from).getUTCMonth() + 1;
  const endY = parse(to).getUTCFullYear(), endM = parse(to).getUTCMonth() + 1;
  while (y < endY || (y === endY && m <= endM)) {
    if (months.has(m)) {
      for (const day of useDays.sort((a, b) => a - b)) {
        const d = `${y}-${pad(m)}-${pad(Math.min(day, lastDayOfMonth(y, m)))}`;
        if (d >= from && d <= to) out.push(d);
      }
    }
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

/** Typical gap between paychecks, in days. */
function payCycleDays(settings) {
  return { biweekly: 14, semimonthly: 15 }[settings.pay_frequency] || 30;
}

module.exports = { expectedPaydays, payMonths, payCycleDays, addDays, ymd };
