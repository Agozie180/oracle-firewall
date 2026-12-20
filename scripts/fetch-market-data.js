#!/usr/bin/env node
// Fetches REAL historical daily XLM/USD (XLM/USDT on Binance) candles from
// three public exchange REST APIs and stores them with provenance.
//
// Read-only public market data. No API keys, no trading, no order placement.
//
// Outputs:
//   data/raw/<venue>_candles.json   raw HTTP response bodies (unmodified text)
//   data/observations.json          aligned per-UTC-day close prices + provenance
//
// Run:  node scripts/fetch-market-data.js
//
// The XLM series is real market data. It is used to evaluate false-positive
// behaviour and to feed real-price replay tests. It is NOT the price series of
// USTRY (the thin-market asset in the YieldBlox incident); USTRY history is not
// publicly available as a complete daily series and is represented by the
// incident trace fixture in the Rust tests instead.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const RAW_DIR = path.join(ROOT, 'data', 'raw');
const OUT_FILE = path.join(ROOT, 'data', 'observations.json');
const START_TS = Math.floor(Date.UTC(2024, 0, 1) / 1000); // 2024-01-01T00:00:00Z
const END_TS = Math.floor(Date.now() / 1000);
const UA = 'stellar-oracle-firewall-research/1.0 (read-only market data)';

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GET ${url} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return { url, status: res.status, text, json: JSON.parse(text) };
}

function dayStart(ts) {
  return ts - (ts % 86400);
}

async function fetchCoinbase() {
  const records = [];
  const requests = [];
  const step = 290 * 86400;
  for (let start = START_TS; start < END_TS; start += step) {
    const end = Math.min(start + step, END_TS);
    const iso = (s) => new Date(s * 1000).toISOString();
    const url =
      `https://api.exchange.coinbase.com/products/XLM-USD/candles?granularity=86400` +
      `&start=${encodeURIComponent(iso(start))}&end=${encodeURIComponent(iso(end))}`;
    const r = await getJson(url);
    requests.push({ url: r.url, http_status: r.status, records: Array.isArray(r.json) ? r.json.length : 0, sha256: sha256(r.text) });
    if (Array.isArray(r.json)) {
      for (const c of r.json) {
        // [time, low, high, open, close, volume] (volume in base currency, XLM)
        records.push({ ts: Number(c[0]), close: Number(c[4]), volume: Number(c[5]) });
      }
    }
  }
  return { venue: 'coinbase', pair: 'XLM-USD', price_field: 'close (USD)', records, requests };
}

async function fetchKraken() {
  const records = [];
  const requests = [];
  const step = 700 * 86400;
  let lastBucketStart = -1;
  for (let since = START_TS; since < END_TS; since += step) {
    const url = `https://api.kraken.com/0/public/OHLC?pair=XLMUSD&interval=1440&since=${since}`;
    const r = await getJson(url);
    if (r.json.error && r.json.error.length) throw new Error(`Kraken error: ${JSON.stringify(r.json.error)}`);
    const result = r.json.result || {};
    const key = Object.keys(result).find((k) => k !== 'last');
    const rows = key ? result[key] : [];
    requests.push({ url: r.url, http_status: r.status, records: rows.length, sha256: sha256(r.text) });
    for (const row of rows) {
      // [time, open, high, low, close, vwap, volume, count]
      const ts = Number(row[0]);
      if (ts >= START_TS && ts <= END_TS) records.push({ ts, close: Number(row[4]), volume: Number(row[6]) });
    }
    // Kraken returns at most 720 rows; stop once the window covers the present.
    if (rows.length && Number(rows[rows.length - 1][0]) > END_TS - 86400) break;
    if (rows.length) lastBucketStart = Number(rows[rows.length - 1][0]);
  }
  return { venue: 'kraken', pair: 'XLMUSD', price_field: 'close (USD)', records, requests };
}

async function fetchBinance() {
  const records = [];
  const requests = [];
  let startMs = START_TS * 1000;
  const endMs = END_TS * 1000;
  while (startMs < endMs) {
    const url = `https://api.binance.com/api/v3/klines?symbol=XLMUSDT&interval=1d&startTime=${startMs}&limit=1000`;
    const r = await getJson(url);
    if (!Array.isArray(r.json)) throw new Error(`Binance unexpected response: ${r.text.slice(0, 200)}`);
    requests.push({ url: r.url, http_status: r.status, records: r.json.length, sha256: sha256(r.text) });
    if (!r.json.length) break;
    for (const row of r.json) {
      // [openTime, open, high, low, close, volume, closeTime, ...]
      records.push({ ts: Math.floor(Number(row[0]) / 1000), close: Number(row[4]), volume: Number(row[5]) });
    }
    const last = Number(r.json[r.json.length - 1][0]);
    if (last + 86400000 <= startMs) break;
    startMs = last + 86400000;
    if (r.json.length < 1000) break;
  }
  return { venue: 'binance', pair: 'XLMUSDT', price_field: 'close (USDT, treated as ~USD stablecoin)', records, requests };
}

function normalize(venueRecords) {
  // Keep the last record per UTC day.
  const byDay = new Map();
  for (const rec of venueRecords) {
    if (!Number.isFinite(rec.close) || rec.close <= 0) continue;
    const ts = dayStart(rec.ts);
    const volume = Number.isFinite(rec.volume) && rec.volume > 0 ? rec.volume : null;
    byDay.set(ts, { ts, close: rec.close, volume });
  }
  return byDay;
}

async function main() {
  fs.mkdirSync(RAW_DIR, { recursive: true });
  const fetchedAt = new Date().toISOString();

  const venues = [];
  for (const fn of [fetchCoinbase, fetchKraken, fetchBinance]) {
    const v = await fn();
    venues.push(v);
    console.log(`${v.venue}: ${v.records.length} daily records in ${v.requests.length} request(s)`);
    fs.writeFileSync(
      path.join(RAW_DIR, `${v.venue}_candles.json`),
      JSON.stringify({ venue: v.venue, pair: v.pair, fetched_at: fetchedAt, requests: v.requests }, null, 2) + '\n'
    );
  }

  // Raw request bodies are not stored verbatim (they can be re-fetched from
  // the recorded URLs); the per-request sha256 in data/raw/*.json plus the
  // record counts are the provenance anchors for each fetch.
  const maps = new Map(venues.map((v) => [v.venue, normalize(v.records)]));
  const allDays = new Set();
  for (const m of maps.values()) for (const ts of m.keys()) allDays.add(ts);
  const sortedDays = [...allDays].sort((a, b) => a - b);

  const days = [];
  for (const ts of sortedDays) {
    const day = {
      date: new Date(ts * 1000).toISOString().slice(0, 10),
      ts,
      close: { coinbase: null, kraken: null, binance: null },
      volume_xlm: { coinbase: null, kraken: null, binance: null },
    };
    for (const [name, m] of maps) {
      const rec = m.get(ts);
      if (rec) {
        day.close[name] = Number(rec.close.toFixed(8));
        day.volume_xlm[name] = rec.volume === null ? null : Math.round(rec.volume);
      }
    }
    if (days.length && days[days.length - 1].ts === ts) continue;
    days.push(day);
  }

  const out = {
    generated_at: fetchedAt,
    description:
      'Real daily XLM closes from three public exchange APIs, aligned by UTC day. ' +
      'Read-only market observations; fetched by scripts/fetch-market-data.js.',
    caveats: [
      'Binance pair is XLMUSDT: USDT is treated as approximately USD (stablecoin peg assumed, not verified).',
      'Kraken pair is XLMUSD. Coinbase pair is XLM-USD.',
      'Closes are venue-specific last trades of the UTC day and can differ slightly between venues.',
      'This is XLM, not USTRY. USTRY daily history is not publicly available; the USTRY incident trace is a separate fixture.',
      'Timestamps are the UTC day-start (00:00:00Z) of each daily candle, not the exact time of the close print.',
    ],
    venues: venues.map((v) => ({
      venue: v.venue,
      pair: v.pair,
      price_field: v.price_field,
      records: v.records.length,
      requests: v.requests,
    })),
    days,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 1) + '\n');
  const complete = days.filter(
    (d) => d.close.coinbase != null && d.close.kraken != null && d.close.binance != null
  );
  console.log(
    `wrote ${path.relative(ROOT, OUT_FILE)}: ${days.length} days, ${complete.length} with all 3 venues, ` +
      `${days[0].date}..${days[days.length - 1].date}`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
