'use strict';

/**
 * Live, read-only chain reads for the Oracle Firewall evidence UI.
 *
 * Everything under `checkLive()` is fetched at request time from the public
 * Stellar testnet RPC / Horizon endpoints and the Stellar mainnet Horizon
 * endpoint. No third-party protocol is called, no transaction is signed or
 * submitted, and failures are reported as failures (never replaced with
 * recorded data).
 *
 * Only Node built-ins are used (Node >= 20 has global fetch / AbortSignal.timeout).
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const manifest = readJson('evidence/manifest.json');
const ttlRecord = readJson('evidence/ttl_extension.json');
const e2e = readJson('evidence/testnet_e2e.json');

const RPC_URL = manifest.network.rpc_url;
const HORIZON_TESTNET = manifest.network.testnet_horizon_url;
const HORIZON_MAINNET = manifest.network.mainnet_horizon_url;
const EXPECTED_PASSPHRASE = manifest.network.passphrase;
const RETENTION_WINDOW_LEDGERS = 120960;
const MIN_REMAINING_LEDGERS = 17280 * 30; // 30 days at 5 s per ledger
const LEDGER_SECONDS = 5;

const cache = { at: 0, value: null };
// Concurrent requests share one outbound read, and forced refreshes are rate
// limited, so a public demo endpoint cannot be used to amplify traffic against
// the public RPC/Horizon endpoints.
let inFlight = null;
let lastForcedAt = 0;
const MIN_FORCE_INTERVAL_MS = 2000;

function truncate(text, n = 240) {
  const s = String(text == null ? '' : text);
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

async function fetchJson(url, { timeoutMs = 9000, init = {} } = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${truncate(text, 160)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`non-JSON response (${text.length} bytes)`);
  }
}

async function rpc(method, params) {
  const body = await fetchJson(RPC_URL, {
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    },
  });
  if (body.error) throw new Error(`RPC error: ${JSON.stringify(body.error).slice(0, 200)}`);
  return body.result;
}

async function horizonTx(baseUrl, hash) {
  const body = await fetchJson(`${baseUrl}/transactions/${encodeURIComponent(hash)}`);
  return {
    successful: Boolean(body.successful),
    ledger: body.ledger != null ? Number(body.ledger) : null,
    fee_charged: body.fee_charged != null ? String(body.fee_charged) : null,
    max_fee: body.max_fee != null ? String(body.max_fee) : null,
    source_account: body.source_account || null,
    created_at: body.created_at || null,
    operation_count: body.operation_count != null ? Number(body.operation_count) : null,
  };
}

async function rawRpcTx(hash) {
  const result = await rpc('getTransaction', { hash });
  return {
    status: result && result.status ? result.status : null,
    ledger: result && result.ledger != null ? Number(result.ledger) : null,
    retained: Boolean(result && result.status && result.status !== 'NOT_FOUND'),
    created_at: result && result.createdAt != null ? String(result.createdAt) : null,
  };
}

async function checkRpc() {
  const health = await rpc('getHealth', {});
  const network = await rpc('getNetwork', {});
  return {
    ok: health && health.status === 'healthy',
    health: {
      status: health.status,
      latest_ledger: health.latestLedger != null ? Number(health.latestLedger) : null,
      oldest_ledger: health.oldestLedger != null ? Number(health.oldestLedger) : null,
      ledger_retention_window: health.ledgerRetentionWindow != null ? Number(health.ledgerRetentionWindow) : null,
      latest_ledger_close_time: health.latestLedgerCloseTime || null,
    },
    network: {
      passphrase_matches: network.passphrase === EXPECTED_PASSPHRASE,
      protocol_version: network.protocolVersion != null ? Number(network.protocolVersion) : null,
    },
  };
}

/**
 * Reads the TTL of every ledger entry that the TTL-extension transaction
 * extended. Throws if the RPC call itself fails; per-entry presence is
 * reported honestly (an expired / missing entry is `present: false`).
 */
async function checkTtl() {
  const keys = ttlRecord.entries.map((e) => e.key_xdr_base64);
  const result = await rpc('getLedgerEntries', { keys });
  const latest = result.latestLedger != null ? Number(result.latestLedger) : null;
  const byKey = new Map((result.entries || []).map((entry) => [entry.key, entry]));
  let present = 0;
  let atLeastRecorded = 0;
  let atLeastMonth = 0;
  let minRemaining = null;
  const entries = ttlRecord.entries.map((recorded) => {
    const live = byKey.get(recorded.key_xdr_base64);
    if (!live) {
      return { label: recorded.label, present: false, remaining_ledgers: null, remaining_days: null };
    }
    present += 1;
    const liveUntil = Number(live.liveUntilLedgerSeq);
    const remaining = latest == null ? null : liveUntil - latest;
    if (liveUntil >= Number(recorded.live_until_ledger_after)) atLeastRecorded += 1;
    if (remaining != null && remaining >= MIN_REMAINING_LEDGERS) atLeastMonth += 1;
    if (remaining != null && (minRemaining === null || remaining < minRemaining)) minRemaining = remaining;
    return {
      label: recorded.label,
      present: true,
      live_until_ledger: liveUntil,
      recorded_live_until_after: Number(recorded.live_until_ledger_after),
      remaining_ledgers: remaining,
      remaining_days: remaining == null ? null : Number(((remaining * LEDGER_SECONDS) / 86400).toFixed(2)),
    };
  });
  const expectedCount = ttlRecord.entries.length;
  return {
    ok: present === expectedCount && atLeastRecorded === expectedCount && atLeastMonth === expectedCount,
    latest_ledger: latest,
    retained_entries: present,
    expected_entries: expectedCount,
    min_remaining_ledgers: minRemaining,
    min_remaining_days: minRemaining == null ? null : Number(((minRemaining * LEDGER_SECONDS) / 86400).toFixed(2)),
    required_remaining_ledgers: MIN_REMAINING_LEDGERS,
    required_remaining_days: 30,
    ledger_seconds_assumption: LEDGER_SECONDS,
    entries,
  };
}

async function checkKeyTransactions() {
  const specs = Object.entries(manifest.key_transactions);
  const items = await Promise.all(
    specs.map(async ([label, spec]) => {
      const [horizon, rpcResult] = await Promise.allSettled([
        horizonTx(HORIZON_TESTNET, spec.tx_hash),
        rawRpcTx(spec.tx_hash),
      ]);
      return {
        label,
        tx_hash: spec.tx_hash,
        horizon: horizon.status === 'fulfilled'
          ? { ok: true, ...horizon.value }
          : { ok: false, error: truncate(horizon.reason && horizon.reason.message) },
        rpc: rpcResult.status === 'fulfilled'
          ? { ok: true, ...rpcResult.value }
          : { ok: false, error: truncate(rpcResult.reason && rpcResult.reason.message) },
      };
    }),
  );
  return { items };
}

async function checkHistorical() {
  const txs = manifest.historical_incident.verified_transactions;
  const items = await Promise.all(
    txs.map(async (tx) => {
      const [horizon, rpcResult] = await Promise.allSettled([
        horizonTx(HORIZON_MAINNET, tx.tx_hash),
        rawRpcTx(tx.tx_hash),
      ]);
      return {
        role: tx.role,
        tx_hash: tx.tx_hash,
        expected_ledger: tx.ledger,
        expected_successful: tx.successful,
        horizon: horizon.status === 'fulfilled'
          ? { ok: true, ...horizon.value }
          : { ok: false, error: truncate(horizon.reason && horizon.reason.message) },
        testnet_rpc: rpcResult.status === 'fulfilled'
          ? { ok: true, ...rpcResult.value }
          : { ok: false, error: truncate(rpcResult.reason && rpcResult.reason.message) },
      };
    }),
  );
  return { items };
}

/**
 * Runs every live read in parallel. Never throws: each section carries its
 * own `ok` flag and `error` message so the UI can show partial outages.
 */
async function checkLive({ maxAgeMs, force = false } = {}) {
  if (process.env.LIVE_CHECKS === '0') {
    return {
      disabled: true,
      reason: 'LIVE_CHECKS=0 (offline / test mode)',
      checked_at_utc: new Date().toISOString(),
      cached: false,
    };
  }
  // An invalid LIVE_CACHE_MS falls back to the 20 s default instead of NaN
  // (which would silently disable the cache on every request).
  const envCacheMs = Number(process.env.LIVE_CACHE_MS || 20000);
  const effectiveMaxAgeMs = Number.isFinite(maxAgeMs)
    ? maxAgeMs
    : Number.isFinite(envCacheMs) && envCacheMs >= 0
      ? envCacheMs
      : 20000;
  if (!force && cache.value && Date.now() - cache.at < effectiveMaxAgeMs) {
    return { ...cache.value, cached: true };
  }
  if (inFlight) return inFlight;
  if (force && cache.value && Date.now() - lastForcedAt < MIN_FORCE_INTERVAL_MS) {
    return { ...cache.value, cached: true };
  }

  const forced = force;
  inFlight = (async () => {
    const checked_at_utc = new Date().toISOString();
    const [rpcResult, ttlResult, keyResult, histResult] = await Promise.allSettled([
      checkRpc(),
      checkTtl(),
      checkKeyTransactions(),
      checkHistorical(),
    ]);

    const wrap = (settled) => {
      if (settled.status === 'fulfilled') return { ok: true, ...settled.value };
      return { ok: false, error: truncate(settled.reason && settled.reason.message) };
    };

    const value = {
      disabled: false,
      checked_at_utc,
      cached: false,
      retention_window_ledgers: RETENTION_WINDOW_LEDGERS,
      ledger_seconds_assumption: LEDGER_SECONDS,
      rpc: wrap(rpcResult),
      ttl: wrap(ttlResult),
      key_transactions: wrap(keyResult),
      historical: wrap(histResult),
    };
    if (value.rpc.ok === false) value.rpc = { ...value.rpc, ok: false };
    cache.at = Date.now();
    cache.value = value;
    // Only an explicit refresh starts the forced-refresh cooldown, so pressing
    // Refresh once right after the initial page load is not swallowed.
    if (forced) lastForcedAt = Date.now();
    return value;
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

module.exports = {
  checkLive,
  RPC_URL,
  HORIZON_TESTNET,
  HORIZON_MAINNET,
  EXPECTED_PASSPHRASE,
};
