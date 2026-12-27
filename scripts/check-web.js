#!/usr/bin/env node
'use strict';

/**
 * Offline check for the demo dashboard (apps/web).
 *
 *   node scripts/check-web.js
 *
 * 1. Static check: every element id that app.js queries exists in index.html
 *    (and every data-copy-target exists), so a typo cannot silently abort a
 *    render pass in the browser.
 * 2. HTTP smoke test: starts the real server on an ephemeral 127.0.0.1 port
 *    with LIVE_CHECKS=0 (no network), then checks status codes, security
 *    headers, JSON shapes, path-traversal / malformed-URL handling and
 *    method handling. Exits non-zero on any failure.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const failures = [];
let passed = 0;

function ok(cond, label, detail) {
  if (cond) {
    passed += 1;
  } else {
    failures.push({ label, detail });
    console.error(`FAIL  ${label}${detail ? ` - ${JSON.stringify(detail).slice(0, 300)}` : ''}`);
  }
}

function staticIdCheck() {
  const js = fs.readFileSync(path.join(ROOT, 'apps/web/public/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'apps/web/public/index.html'), 'utf8');
  const review = require('../evidence/testnet-review/testnet_e2e.json');
  const tests = require('../evidence/testnet-review/test_report.json');
  ok(html.includes(`${tests.totals.passed} tests passed`) &&
    html.includes(`${require('../evidence/renewal/test_report.json').totals.passed} passing tests`) &&
    html.includes(`${review.assertions.length} assertions passed`) &&
    html.includes(`${review.expected_vs_actual.length} scenario comparisons`),
    'review section reflects the separate testnet build');
  ok(js.includes('visibleSteps(s).length') && /state\.path = next;\s*renderLabTabs\(\)/.test(js),
    'tab counts use the visible path and refresh on path changes');
  const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const jsIds = new Set([...js.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]));
  for (const m of js.matchAll(/getElementById\('([A-Za-z0-9_-]+)'\)/g)) jsIds.add(m[1]);
  for (const id of ['hero-stats', 'lab-body', 'live-body']) jsIds.add(id); // error fallback path in boot()
  const copyTargets = new Set([...html.matchAll(/data-copy-target="([^"]+)"/g)].map((m) => m[1]));
  const missingJs = [...jsIds].filter((id) => !htmlIds.has(id));
  const missingCopy = [...copyTargets].filter((id) => !htmlIds.has(id));
  ok(missingJs.length === 0, 'every #id queried by app.js exists in index.html', { missingJs });
  ok(missingCopy.length === 0, 'every data-copy-target exists in index.html', { missingCopy });
  ok(htmlIds.size >= 40, 'index.html exposes the expected number of element ids', { htmlIds: htmlIds.size });

  // Regressions for the re-audit fixes (docs/RE_AUDIT.md N-01..N-07).
  const reportSrc = fs.readFileSync(path.join(ROOT, 'apps/web/lib/report.js'), 'utf8');
  ok(
    /checkById\.get\('state\.firewall_stats'\)/.test(reportSrc) && /stats:\s*firewallStats/.test(reportSrc),
    'report.js derives the final firewall counters from the verifier, not literals',
  );
  ok(!/Accepted decisions',\s*value:\s*'7'/.test(reportSrc), 'report.js no longer hardcodes the final firewall counters');
  ok(
    !/721 days/.test(js) && /days_with_all_three_venues/.test(js),
    'app.js derives the real-price day count from the dataset instead of a literal',
  );
  ok(
    !/esc\(d\.dataset \|\| ''\)/.test(js) && /datasetSource/.test(js),
    'app.js renders the dataset provenance object field by field (no [object Object])',
  );
  ok(
    /state\.liveError[\s\S]{0,160}Live read failed/.test(js) && /did not return this transaction/.test(js),
    'app.js reports failed or incomplete live reads on the historical incident cards',
  );
  ok(
    /live mismatch/.test(js) && /Number\(liveStats\[k\]\) === Number\(p\[k\]\)/.test(js),
    'invariant phase pills compare live re-reads instead of always claiming verified live',
  );
  ok(/live mismatch/.test(js) && /does NOT match the recorded run counters/.test(js), 'lab stats step reports a live-vs-recorded mismatch');
  console.log(`static: ${htmlIds.size} html ids, ${jsIds.size} js-queried ids, ${copyTargets.size} copy targets`);
}

async function httpChecks() {
  process.env.LIVE_CHECKS = '0';
  const { createServer } = require(path.join(ROOT, 'apps/web/server.js'));
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const get = (p, init) => fetch(base + p, init);

  try {
    const home = await get('/');
    const html = await home.text();
    ok(home.status === 200, 'GET / returns 200', { status: home.status });
    ok((home.headers.get('content-type') || '').startsWith('text/html'), 'GET / is text/html');
    ok(/default-src 'self'/.test(home.headers.get('content-security-policy') || ''), 'GET / carries the self-only CSP');
    ok(home.headers.get('x-content-type-options') === 'nosniff', 'GET / sets nosniff');
    ok(home.headers.get('x-frame-options') === 'DENY', 'GET / sets X-Frame-Options DENY');
    ok(html.includes('Oracle firewall') && html.includes('/app.js'), 'GET / serves the dashboard document');

    for (const [p, type] of [
      ['/styles.css', 'text/css'],
      ['/app.js', 'text/javascript'],
      ['/assets/logo.svg', 'image/svg+xml'],
    ]) {
      const r = await get(p);
      const body = await r.text();
      ok(r.status === 200 && body.length > 100, `GET ${p} returns 200 with a body`, { status: r.status, bytes: body.length });
      ok((r.headers.get('content-type') || '').startsWith(type), `GET ${p} has content-type ${type}`, { got: r.headers.get('content-type') });
      ok(/default-src 'self'/.test(r.headers.get('content-security-policy') || ''), `GET ${p} carries the CSP`);
    }

    const head = await get('/', { method: 'HEAD' });
    ok(head.status === 200, 'HEAD / returns 200', { status: head.status });
    ok((head.headers.get('content-type') || '').startsWith('text/html'), 'HEAD / carries content-type text/html', { got: head.headers.get('content-type') });
    ok(head.headers.get('cache-control') === 'no-cache', 'HEAD / carries cache-control', { got: head.headers.get('cache-control') });
    ok((await head.text()).length === 0, 'HEAD / returns no body');
    const headJs = await get('/app.js', { method: 'HEAD' });
    ok(headJs.status === 200 && (headJs.headers.get('content-type') || '').startsWith('text/javascript'), 'HEAD /app.js carries content-type text/javascript', {
      status: headJs.status,
      ct: headJs.headers.get('content-type'),
    });
    ok(headJs.headers.get('cache-control') === 'no-cache', 'HEAD /app.js carries cache-control', { got: headJs.headers.get('cache-control') });

    const health = await get('/api/health');
    const healthBody = await health.json();
    ok(health.status === 200 && healthBody.ok === true && healthBody.service === 'oracle-firewall-web', 'GET /api/health returns ok', healthBody);

    const reportRes = await get('/api/report');
    const report = await reportRes.json();
    ok(reportRes.status === 200, 'GET /api/report returns 200', { status: reportRes.status });
    ok(report && report.overview && report.overview.incident && typeof report.overview.incident.title === 'string', '/api/report carries the incident overview');
    ok(report && report.lab && Array.isArray(report.lab.scenarios) && report.lab.scenarios.length >= 3, '/api/report carries >= 3 lab scenarios');
    const vs = (report && report.verification && report.verification.summary) || {};
    ok(Number(vs.checks_total) > 0 && Number(vs.checks_passed) === Number(vs.checks_total) && Number(vs.checks_failed) === 0, '/api/report verification summary has no failed checks', vs);
    ok(report && Array.isArray(report.evidence && report.evidence.files) && report.evidence.files.length >= 8, '/api/report lists hashed evidence files');
    ok(report && report.overview && report.overview.trace && report.overview.trace.ratio > 100, '/api/report trace ratio is the recorded ~100.9x');
    const micro = (report && report.metrics && report.metrics.bench && report.metrics.bench.micro) || {};
    ok(micro.legit_cases === 10 && micro.legit_accepted === 10 && micro.unsafe_cases === 17 && micro.unsafe_rejected === 17 && micro.unsafe_expected_code_matches === 17, '/api/report carries the 10/10 and 17/17 micro sanity matrix', micro);
    ok(report && report.evidence && report.evidence.archive && report.evidence.archive.entries === 10, '/api/report counts the 10 archived key outcomes', report && report.evidence && report.evidence.archive);
    ok(!JSON.stringify(report).includes('private_key') && !JSON.stringify(report).includes('secret_key'), '/api/report leaks no key material');

    // Re-audit regressions (docs/RE_AUDIT.md): the dashboard must match the
    // committed manifest / verifier instead of drifting from them.
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'evidence/manifest.json'), 'utf8'));
    const verify = JSON.parse(fs.readFileSync(path.join(ROOT, 'evidence/verification_report.json'), 'utf8'));
    const mFlat = manifest.testnet_e2e.measured_latency.submit_to_confirmation_wall_ms || {};
    const lat = (report.metrics && report.metrics.fees && report.metrics.fees.latency) || {};
    ok(
      lat.samples === mFlat.samples && lat.p50_ms === mFlat.median_ms && lat.p95_ms === mFlat.p95_ms,
      'dashboard latency p50/p95 equal the manifest values',
      { dashboard: lat, manifest: mFlat },
    );
    const liveStats = report.lab.firewall_stats || {};
    const statKeys = ['accepted', 'rejected', 'price_syncs', 'last_reject_code'];
    const vStats = ((verify.checks.find((c) => c.id === 'state.firewall_stats') || {}).details || {}).live || {};
    ok(
      statKeys.every((k) => liveStats[k] != null && Number(liveStats[k]) === Number(vStats[k])),
      'dashboard firewall counters equal the verifier live re-read',
      { liveStats, vStats },
    );
    const failureScenario = (report.lab.scenarios || []).find((s) => s.id === 'failure');
    const statsStep = failureScenario && failureScenario.steps.find((s) => s.id === 'stats');
    const expectedStats = {
      'Accepted decisions': String(liveStats.accepted),
      'Rejected decisions': String(liveStats.rejected),
      'Price syncs': String(liveStats.price_syncs),
      'Last reject code': String(liveStats.last_reject_code),
    };
    ok(
      Boolean(statsStep) &&
        statsStep.stats.length === 4 &&
        statsStep.stats.every((row) => expectedStats[row.label] === String(row.value)),
      'failure-scenario counters come from the live verifier re-read',
      statsStep && statsStep.stats,
    );
    const poolPhases = report.lab.phases.pool_liquidity_usdc || {};
    const poolLive = report.lab.pool_liquidity_usdc || {};
    ok(
      poolLive.protected != null &&
        poolLive.baseline != null &&
        String(poolLive.protected) === String(poolPhases.protected) &&
        String(poolLive.baseline) === String(poolPhases.baseline),
      'dashboard live pool liquidity matches the recorded phase values',
      { poolPhases, poolLive },
    );

    const live = await get('/api/live');
    const liveBody = await live.json();
    ok(live.status === 200 && liveBody.disabled === true, 'GET /api/live with LIVE_CHECKS=0 reports disabled', liveBody);

    const nope = await get('/api/nope');
    ok(nope.status === 404 && (await nope.json()).error === 'unknown_api_route', 'unknown API route returns 404 JSON', { status: nope.status });

    for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/assets/..%2f..%2fpackage.json']) {
      const r = await get(p);
      const body = await r.json().catch(() => ({}));
      ok(r.status === 404, `path traversal attempt ${p} returns 404`, { status: r.status });
      ok(!('dependencies' in body), `path traversal attempt ${p} leaks no package.json`, body);
    }

    // Static files resolve by exact name only (Windows/macOS are case-insensitive).
    for (const p of ['/app.js/', '/APP.JS', '/Index.html', '/Styles.css', '/ASSETS/logo.svg', '/Assets/Logo.svg', '/assets/', '/app.js//', '/index.html/']) {
      const r = await get(p);
      const body = await r.json().catch(() => ({}));
      ok(r.status === 404 && body.error === 'not_found', `non-canonical static path ${p} returns 404`, { status: r.status });
    }

    const bad = await get('/%E0%A4%A');
    ok(bad.status === 400 && (await bad.json()).error === 'invalid_path', 'malformed percent-encoding returns 400 invalid_path', { status: bad.status });

    const post = await get('/api/report', { method: 'POST' });
    ok(post.status === 405 && post.headers.get('allow') === 'GET, HEAD', 'POST /api/report returns 405 with Allow', { status: post.status });

    console.log(`http: checked ${base} (ephemeral port, LIVE_CHECKS=0)`);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * Offline test of the forced-refresh rate limit and single-flight behaviour in
 * apps/web/lib/live.js. Replaces global fetch with a slow fake, so no network
 * traffic leaves the machine.
 */
async function liveCoalescingChecks() {
  const live = require(path.join(ROOT, 'apps/web/lib/live.js'));
  const realFetch = globalThis.fetch;
  process.env.LIVE_CHECKS = '1';
  let outbound = 0;
  globalThis.fetch = async () => {
    outbound += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { ok: true, status: 200, text: async () => '{}' };
  };
  try {
    const results = await Promise.all([live.checkLive(), live.checkLive(), live.checkLive()]);
    const afterSingleFlight = outbound;
    ok(afterSingleFlight > 0 && afterSingleFlight < 40, 'a live read makes a bounded number of outbound requests', { outbound: afterSingleFlight });
    ok(
      results.every((r) => r.cached === false && r.checked_at_utc === results[0].checked_at_utc),
      'concurrent live reads share one in-flight snapshot',
      { cached: results.map((r) => r.cached) },
    );
    const forced = await live.checkLive({ force: true });
    const afterFirstForce = outbound;
    ok(forced.cached === false && afterFirstForce > afterSingleFlight, 'the first explicit refresh performs one fresh read', {
      cached: forced.cached,
      outbound: afterFirstForce,
      afterSingleFlight,
    });
    const forcedAgain = await live.checkLive({ force: true });
    ok(
      forcedAgain.cached === true && outbound === afterFirstForce,
      'a second forced refresh inside the cooldown returns cached data without outbound calls',
      { cached: forcedAgain.cached, outbound, afterFirstForce },
    );
    const cached = await live.checkLive();
    ok(cached.cached === true && outbound === afterFirstForce, 'a normal read inside the cache window makes no outbound calls', {
      cached: cached.cached,
      outbound,
    });
  } finally {
    globalThis.fetch = realFetch;
    process.env.LIVE_CHECKS = '0';
  }
  console.log('live: coalescing and forced-refresh cooldown checked against a fake fetch (no network)');
}

(async () => {
  staticIdCheck();
  await httpChecks();
  await liveCoalescingChecks();
  if (failures.length) {
    console.error(`\nweb check FAILED: ${failures.length} failed, ${passed} passed`);
    process.exit(1);
  }
  console.log(`web check OK: ${passed} checks passed`);
  process.exitCode = 0;
})().catch((err) => {
  console.error('web check crashed:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
