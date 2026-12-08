'use strict';
const crypto = require('crypto');

/** RFC 4180-ish CSV parser: quoted fields, escaped quotes, CRLF, BOM. */
function parseCsv(text) {
  text = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
      } else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.map(r => r.map(s => s.trim())).filter(r => r.some(c => c !== ''));
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = n => String(n).padStart(2, '0');
function iso(y, m, d) {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Parse a bank date. format: auto | MDY | DMY | YMD. Returns YYYY-MM-DD or null. */
function parseDate(s, format = 'auto') {
  s = String(s || '').trim();
  if (!s) return null;
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return iso(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/))) return iso(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) {
    const [a, b, y] = [+m[1], +m[2], +m[3]];
    return format === 'DMY' ? iso(y, b, a) : iso(y, a, b);
  }
  if ((m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/))) {
    const mo = MONTHS[m[1].toLowerCase()];
    return mo ? iso(+m[3], mo, +m[2]) : null;
  }
  if ((m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})/))) {
    const mo = MONTHS[m[2].toLowerCase()];
    return mo ? iso(+m[3], mo, +m[1]) : null;
  }
  return null;
}

/** "$1,234.56", "(12.34)", "-12.34", "12.34 CR", "12.34-" -> number, or null if blank/unparseable. */
function parseAmount(s) {
  s = String(s ?? '').trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/\s*DR$/i.test(s)) { neg = true; s = s.replace(/\s*DR$/i, ''); }
  s = s.replace(/\s*CR$/i, '');
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (s.startsWith('+')) s = s.slice(1);
  s = s.replace(/[$,\s]/g, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (!/^\d*\.?\d+$/.test(s)) return null;
  const n = parseFloat(s);
  return Math.round((neg ? -n : n) * 100) / 100;
}

/** The header row is the first row followed by a row containing a parseable date. Handles banks that put summary lines on top. */
function detectHeaderRow(rows) {
  const hasDate = r => r && r.some(c => parseDate(c));
  for (let i = 0; i < Math.min(rows.length - 1, 30); i++) {
    // A header has no dates itself, and the next row (and the one after, if any) do.
    if (rows[i].length >= 3 && !hasDate(rows[i]) && hasDate(rows[i + 1]) && (i + 2 >= rows.length || hasDate(rows[i + 2]))) return i;
  }
  return 0;
}

const headerSignature = headers => headers.map(h => h.toLowerCase().replace(/[^a-z0-9]/g, '')).join('|');

function findCol(headers, patterns) {
  const lower = headers.map(h => h.toLowerCase());
  for (const p of patterns) {
    const i = lower.findIndex(h => p.test(h));
    if (i >= 0) return i;
  }
  return -1;
}

/** Best guess at a column mapping from header names. Column values are header indexes. */
function suggestMapping(headers) {
  const date = findCol(headers, [/^(transaction|trans\.?|posted|posting)?\s*date$/, /^date/, /date/]);
  const description = findCol(headers, [/^description$/, /description/, /payee|merchant|memo|name|details/]);
  const amount = findCol(headers, [/^amount$/, /amount/]);
  const debit = findCol(headers, [/debit|withdrawal|money out|charges?$/]);
  const credit = findCol(headers, [/credit|deposit|money in|payments?$/]);
  const balance = findCol(headers, [/balance/]);
  const split = amount < 0 && debit >= 0 && credit >= 0;
  return {
    headerRow: null, // null = auto-detect
    date, description,
    amountMode: split ? 'split' : 'single',
    amount: split ? -1 : amount,
    debit: split ? debit : -1,
    credit: split ? credit : -1,
    // single-column amounts: "inflow" = positive numbers are deposits (most banks);
    // "outflow" = positive numbers are charges (common for credit card exports).
    positiveMeans: 'inflow',
    balance,
    dateFormat: 'auto',
  };
}

/**
 * Turn CSV rows into transactions using a mapping.
 * Each row gets an import hash from (account, date, amount, description, nth occurrence of that key in the file),
 * so re-importing an overlapping export never double-counts, while two identical $5 coffees on one day both survive.
 */
function rowsToTransactions(text, mapping, accountId) {
  const rows = parseCsv(text);
  if (!rows.length) return { headers: [], transactions: [], errors: ['The file is empty.'], lastBalance: null };
  const hr = mapping.headerRow ?? detectHeaderRow(rows);
  const headers = rows[hr] || [];
  const out = [], errors = [], seen = new Map();
  const balances = []; // [rowOrder, balance]
  for (let i = hr + 1; i < rows.length; i++) {
    const r = rows[i];
    const date = parseDate(r[mapping.date], mapping.dateFormat);
    if (!date) { errors.push(`Line ${i + 1}: no readable date ("${r[mapping.date] ?? ''}") — skipped`); continue; }
    let amount;
    if (mapping.amountMode === 'split') {
      const d = parseAmount(r[mapping.debit]), c = parseAmount(r[mapping.credit]);
      if (d === null && c === null) { errors.push(`Line ${i + 1}: no amount — skipped`); continue; }
      amount = (c ? Math.abs(c) : 0) - (d ? Math.abs(d) : 0);
    } else {
      const a = parseAmount(r[mapping.amount]);
      if (a === null) { errors.push(`Line ${i + 1}: no readable amount ("${r[mapping.amount] ?? ''}") — skipped`); continue; }
      amount = mapping.positiveMeans === 'outflow' ? -a : a;
    }
    amount = Math.round(amount * 100) / 100;
    const description = (r[mapping.description] || '').replace(/\s+/g, ' ').trim() || '(no description)';
    const key = `${accountId}|${date}|${amount.toFixed(2)}|${description.toLowerCase()}`;
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    const import_hash = crypto.createHash('sha256').update(`${key}|${n}`).digest('hex');
    out.push({ date, amount, description, import_hash });
    if (mapping.balance >= 0) {
      const b = parseAmount(r[mapping.balance]);
      if (b !== null) balances.push(b);
    }
  }
  // Running balance at the newest end of the file (exports come newest-first or oldest-first).
  let lastBalance = null;
  if (balances.length && out.length) {
    const newestFirst = out[0].date > out[out.length - 1].date;
    lastBalance = newestFirst ? balances[0] : balances[balances.length - 1];
  }
  return { headers, transactions: out, errors, lastBalance };
}

module.exports = { parseCsv, parseDate, parseAmount, detectHeaderRow, headerSignature, suggestMapping, rowsToTransactions };
