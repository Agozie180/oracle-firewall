'use strict';

/**
 * Oracle firewall dashboard client.
 *
 * Zero dependencies. Loads the committed evidence report from /api/report and
 * renders the hero, the incident lab, the invariant/evidence panels, and the
 * measured-results sections. A separate /api/live call feeds the clearly
 * labelled "Live chain read" panel; recorded evidence and live reads are never
 * mixed without a label.
 *
 * No inline styles or inline scripts are used (the server sends a strict CSP).
 */

(() => {
  // =========================================================== small helpers
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };
  const fmtInt = (value) => num(value).toLocaleString('en-US');
  const groupDigits = (intStr) => String(intStr).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

  const ONE7 = 10000000n;

  /** 7-decimal raw integer string -> human amount with trailing zeros trimmed. */
  function rawToUnits(raw) {
    try {
      let v = BigInt(String(raw));
      const negative = v < 0n;
      if (negative) v = -v;
      const whole = v / ONE7;
      const frac = v % ONE7;
      const fracStr = String(frac).padStart(7, '0').replace(/0+$/, '');
      return `${negative ? '\u2212' : ''}${groupDigits(whole.toString())}${fracStr ? `.${fracStr}` : ''}`;
    } catch {
      return '\u2014';
    }
  }

  /** Difference of two 7-decimal raw integers, formatted with an explicit sign. */
  function rawDelta(finalRaw, startRaw) {
    try {
      const d = BigInt(String(finalRaw)) - BigInt(String(startRaw));
      if (d === 0n) return { zero: true, sign: 0n, text: '0' };
      const negative = d < 0n;
      return {
        zero: false,
        sign: d,
        text: `${negative ? '\u2212' : '+'}${rawToUnits((negative ? -d : d).toString())}`,
      };
    } catch {
      return { zero: true, sign: 0n, text: '\u2014' };
    }
  }

  /** Positive magnitude of a raw difference, formatted as an amount. */
  function rawAbsDiff(a, b) {
    try {
      const d = BigInt(String(a)) - BigInt(String(b));
      return rawToUnits((d < 0n ? -d : d).toString());
    } catch {
      return '\u2014';
    }
  }

  /** USD price stored as 7-decimal e7 -> "$1.0574264". */
  function priceE7(value) {
    try {
      let x = BigInt(String(value));
      const negative = x < 0n;
      if (negative) x = -x;
      const whole = x / ONE7;
      const frac = String(x % ONE7).padStart(7, '0');
      return `${negative ? '\u2212' : ''}$${groupDigits(whole.toString())}.${frac}`;
    } catch {
      return '\u2014';
    }
  }

  function usdFromE7(value) {
    const n = num(value) / 1e7;
    return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function fmtDate(iso) {
    if (!iso) return '\u2014';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
  }

  function shortHash(hash, head = 10, tail = 6) {
    const s = String(hash || '');
    return s.length <= head + tail + 1 ? s : `${s.slice(0, head)}\u2026${s.slice(-tail)}`;
  }

  function duration(seconds) {
    const s = Math.round(num(seconds));
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m} min ${r} s` : `${m} min`;
  }

  function fmtBytes(n) {
    const v = num(n);
    if (v >= 1048576) return `${(v / 1048576).toFixed(2)} MB`;
    if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${fmtInt(v)} B`;
  }

  function bpsPct(bps) {
    const p = num(bps) / 100;
    return `${Number.isInteger(p) ? p : p.toFixed(2)}%`;
  }

  const TX_EXPLORER = 'https://stellar.expert/explorer/testnet/tx/';

  function txLink(hash, mainnet = false) {
    if (!hash) return '';
    const href = mainnet
      ? `https://stellar.expert/explorer/public/tx/${encodeURIComponent(hash)}`
      : `${TX_EXPLORER}${encodeURIComponent(hash)}`;
    return `<a class="tx-link" href="${href}" target="_blank" rel="noopener noreferrer" title="${esc(hash)}">${esc(shortHash(hash, 10, 8))} \u2197</a>`;
  }

  const ASSETS = { xlm: 'XLM', usdc: 'USDC', ustry: 'USTRY' };
  const HOLDERS = {
    pool_protected: 'Protected pool',
    pool_baseline: 'Baseline pool',
    attacker: 'Attacker',
    liquidator: 'Liquidator',
    user: 'Legitimate user',
    lp: 'Liquidity provider',
  };

  // ================================================================ app state
  const state = {
    report: null,
    live: null,
    liveError: null,
    liveLoading: false,
    scenarioId: 'attack',
    path: 'protected',
    stepIdx: {},
  };

  const R = () => state.report;

  function bal(snapshotKey, asset, holder) {
    const snap = R().lab.balances[snapshotKey];
    const raw = snap && snap.balances && snap.balances[asset] ? snap.balances[asset][holder] : null;
    return raw == null ? null : raw;
  }

  function safe(fn, name) {
    try {
      fn();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[oracle-firewall] render step failed: ${name}`, err);
    }
  }

  // ===================================================================== hero
  function renderHero() {
    const r = R();
    const run = r.lab.run;
    const fees = r.metrics.fees;
    const summary = r.verification.summary;

    let protectedPaid = '\u2014';
    let baselinePaid = '\u2014';
    try {
      const baseStart = BigInt(bal('after_setup', 'usdc', 'pool_baseline'));
      const baseEnd = BigInt(bal('final', 'usdc', 'pool_baseline'));
      const attStart = BigInt(bal('after_setup', 'usdc', 'attacker'));
      const attEnd = BigInt(bal('final', 'usdc', 'attacker'));
      const baselineDelta = baseStart - baseEnd;
      const attackerDelta = attEnd - attStart;
      baselinePaid = rawToUnits(baselineDelta.toString());
      protectedPaid = rawToUnits((attackerDelta - baselineDelta).toString());
    } catch {
      /* keep placeholders */
    }

    const verifOk = summary.checks_failed === 0 && summary.checks_passed === summary.checks_total;
    const stats = [
      {
        tone: verifOk ? 'stat-good' : 'stat-bad',
        value: `${fmtInt(summary.checks_passed)} / ${fmtInt(summary.checks_total)}`,
        label: 'independent verifier checks passed against live Stellar endpoints',
        note: `recorded report \u00b7 ${fmtDate(r.verification.verified_at_utc)}`,
      },
      {
        tone: 'stat-good',
        value: `${fmtInt(run.assertions_passed)} / ${fmtInt(run.assertions_total)}`,
        label: 'assertions passed in the recorded testnet run',
        note: `${run.expected_vs_actual_passed}/${run.expected_vs_actual_total} expected-vs-actual checks`,
      },
      {
        tone: 'stat-cyan',
        value: fmtInt(fees.landed),
        label: 'testnet transactions landed (plus one rejection that reverted at simulation)',
        note: `${fees.successful} SUCCESS \u00b7 ${fees.failed} expected FAILED`,
      },
      {
        tone: 'stat-good',
        value: `${esc(protectedPaid)}<small>vs ${esc(baselinePaid)}</small>`,
        label: 'USDC paid to the attacker: protected pool vs baseline pool',
        note: 'computed from recorded balance snapshots',
      },
    ];

    $('#hero-stats').innerHTML = stats
      .map(
        (s) => `<div class="stat ${s.tone}">
          <div class="stat-value">${s.value}</div>
          <div class="stat-label">${esc(s.label)}</div>
          <div class="stat-note">${esc(s.note)}</div>
        </div>`,
      )
      .join('');

    $('#hero-run-time').textContent = `run ${fmtDate(run.started_at_utc)}`;
    $('#hero-source').textContent =
      `Evidence: testnet run ${fmtDate(run.started_at_utc)} \u2192 ${fmtDate(run.finished_at_utc).slice(11)} ` +
      `\u00b7 source commit ${String(r.source.commit).slice(0, 7)} \u00b7 compiled from evidence/ on each page load`;
  }

  // ================================================================== signal
  function renderSignal() {
    const t = R().overview.trace;
    $('#signal-ratio').textContent = `${t.ratio.toFixed(1)}\u00d7`;

    let cells;
    try {
      const start = 'after_setup';
      const pStart = bal(start, 'usdc', 'pool_protected');
      const pEnd = bal('final', 'usdc', 'pool_protected');
      const bStart = bal(start, 'usdc', 'pool_baseline');
      const bEnd = bal('final', 'usdc', 'pool_baseline');
      const aStart = bal(start, 'usdc', 'attacker');
      const aEnd = bal('final', 'usdc', 'attacker');
      const lenderGain = rawToUnits((BigInt(bal('final', 'usdc', 'user')) - BigInt(bal(start, 'usdc', 'user'))).toString());
      const repaid = rawAbsDiff(bal('final', 'usdc', 'liquidator'), bal(start, 'usdc', 'liquidator'));
      const baselineDelta = BigInt(bStart) - BigInt(bEnd);
      const attackerDelta = BigInt(aEnd) - BigInt(aStart);
      const protectedDelta = (attackerDelta - baselineDelta).toString();

      cells = [
        {
          tone: 'diff-good',
          label: 'Protected pool \u00b7 USDC left after the whole run',
          value: rawToUnits(pEnd),
          note: `Started ${rawToUnits(pStart)}. Lending activity: ${lenderGain} to a legitimate borrower, ${repaid} repaid during liquidation. Paid to the attacker: ${rawToUnits(protectedDelta)}.`,
        },
        {
          tone: 'diff-bad',
          label: 'Baseline pool \u00b7 USDC left after the attack',
          value: rawToUnits(bEnd),
          note: `Started ${rawToUnits(bStart)}. Paid ${rawToUnits(baselineDelta)} to the attacker with no oracle, LTV or access gate in the path.`,
        },
        {
          tone: 'diff-neutral',
          label: 'Attacker \u00b7 USDC at the end',
          value: rawToUnits(aEnd),
          note: `Started with ${rawToUnits(aStart)}. Gain of ${rawToUnits(attackerDelta)} came entirely from the baseline pool.`,
        },
      ];
    } catch {
      cells = [];
    }

    $('#signal-diff').innerHTML = cells
      .map(
        (c) => `<div class="diff-cell ${c.tone}">
          <div class="diff-label">${esc(c.label)}</div>
          <div class="diff-value">${esc(c.value)}<small>USDC</small></div>
          <div class="diff-note">${esc(c.note)}</div>
        </div>`,
      )
      .join('');
  }

  // ===================================================================== lab
  function activeScenario() {
    const scenarios = R().lab.scenarios;
    return scenarios.find((s) => s.id === state.scenarioId) || scenarios[0];
  }

  function scenarioPathKey(scn) {
    return scn.hasPaths ? state.path : 'shared';
  }

  function stepKey(scn) {
    return `${scn.id}:${scenarioPathKey(scn)}`;
  }

  function visibleSteps(scn) {
    const pk = scenarioPathKey(scn);
    return scn.steps.filter((s) => s.path === 'shared' || s.path === pk);
  }

  function renderLab() {
    renderLabTabs();
    renderLabPath();
    renderLabBody();
    renderLabGlance();
    renderLabLimitations();
    renderLabMoney();
  }

  function renderLabTabs() {
    const el = $('#lab-tabs');
    el.innerHTML = R()
      .lab.scenarios.map(
        (s) => `<button class="tab" role="tab" type="button" id="tab-${esc(s.id)}" data-scenario="${esc(s.id)}" aria-selected="${s.id === state.scenarioId}">
          ${esc(s.label)} <span class="tab-count">${s.steps.length} steps</span>
        </button>`,
      )
      .join('');
    el.setAttribute('role', 'tablist');
  }

  function renderLabPath() {
    const scn = activeScenario();
    const el = $('#lab-path');
    if (!scn.hasPaths) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    const hint =
      state.path === 'protected'
        ? 'Every borrow, withdrawal and liquidation goes through the firewall.'
        : 'Same pool bytecode, guarded by an operator key \u2014 no oracle or LTV check.';
    el.innerHTML =
      scn.paths
        .map(
          (p) => `<button type="button" class="path-btn ${p.id === 'baseline' ? 'path-baseline' : ''}" data-path="${esc(p.id)}" aria-pressed="${state.path === p.id}" title="${esc(p.hint || '')}">
            <span class="path-dot" aria-hidden="true"></span>${esc(p.label)}
          </button>`,
        )
        .join('') + `<span class="path-hint">${esc(hint)}</span>`;
  }

  function txCard(label, note) {
    const t = R().lab.txs[label];
    if (!t) return '';
    if (!t.tx_hash) {
      return `<div class="tx-item tx-sim">
        <div class="tx-note">${esc(note)}<span class="tx-label">${esc(label)}</span></div>
        <span class="pill pill-amber">simulation only</span>
        <div class="tx-meta"><span>reverted before submission \u2014 no transaction hash exists</span><span>phase: ${esc(t.phase)}</span></div>
      </div>`;
    }
    const failed = t.status === 'FAILED';
    const meta = [`ledger ${fmtInt(t.ledger)}`, `<span class="${failed ? 'fail' : 'ok'}">${esc(t.status || t.outcome)}</span>`];
    if (t.fee_stroops != null) meta.push(`fee ${fmtInt(t.fee_stroops)} stroops (${esc(t.fee_xlm)} XLM)`);
    if (t.latency_ms != null) meta.push(`wall ${(num(t.latency_ms) / 1000).toFixed(2)} s`);
    return `<div class="tx-item ${failed ? 'tx-failed' : ''}">
      <div class="tx-note">${esc(note)}<span class="tx-label">${esc(label)}</span></div>
      ${txLink(t.tx_hash)}
      <div class="tx-meta">${meta.map((m) => `<span>${m}</span>`).join('')}</div>
    </div>`;
  }

  function keyEvidence(step) {
    const key = step.key;
    if (!key || !key.observed) return '';
    const o = key.observed;
    const parts = [`accepted=${o.accepted}`, `code=${o.code}`];
    if (o.collateral_price_e7 && String(o.collateral_price_e7) !== '0') parts.push(`collateral_price=${priceE7(o.collateral_price_e7)}`);
    if (o.debt_value_e7 && String(o.debt_value_e7) !== '0') parts.push(`debt_value=${usdFromE7(o.debt_value_e7)}`);
    if (o.seize_amount && String(o.seize_amount) !== '0') parts.push(`seize_amount=${rawToUnits(o.seize_amount)}`);
    if (o.sources_used != null) parts.push(`sources_used=${o.sources_used}`);
    const events = (key.events || [])
      .filter((ev) => ev.emitter === 'firewall' || ev.emitter === 'pool')
      .map((ev) => `(${ev.topics.map((x) => (Array.isArray(x) ? '[' + x.join(' ') + ']' : x)).join(', ')})`)
      .join(' ');
    return `<div class="key-evidence">decoded return \u00b7 archived raw RPC, Horizon-anchored: ${esc(parts.join(' \u00b7 '))}${
      events ? `<br>firewall / pool events: ${esc(events)}` : '<br>no firewall or pool event observed'
    }</div>`;
  }

  function outcomeHtml(step) {
    const o = step.outcome;
    if (!o) return '';
    const code = o.code != null ? String(o.code) : '\u2014';
    return `<div class="outcome outcome-${esc(o.tone)}">
      <div class="outcome-code">
        <span class="code-num">${esc(code)}</span>
        <span class="code-name">${esc(o.code_name || (o.code != null ? 'code' : 'no firewall'))}</span>
      </div>
      <div>
        <h4>${esc(o.heading)}</h4>
        <p>${esc(o.detail)}</p>
        ${keyEvidence(step)}
      </div>
    </div>`;
  }

  // Only snapshots whose deltas are clean, recorded step-to-step comparisons.
  const SNAP_BASE = {
    after_legit_flow: 'after_setup',
    after_protected_attack: 'after_legit_flow',
    after_baseline_attack: 'after_protected_attack',
  };

  function snapshotHtml(step) {
    if (!step.snapshot) return '';
    const snap = R().lab.balances[step.snapshot];
    if (!snap || !snap.balances) return '';
    const baseKey = SNAP_BASE[step.snapshot];
    const cells = (step.snapshotCells || [])
      .map((cell) => {
        const raw = snap.balances[cell.asset] ? snap.balances[cell.asset][cell.holder] : null;
        let deltaText = '';
        if (baseKey && raw != null) {
          const baseRaw = bal(baseKey, cell.asset, cell.holder);
          if (baseRaw != null) {
            const d = rawDelta(raw, baseRaw);
            deltaText = d.zero ? 'no change' : `\u0394 ${d.text}`;
          }
        }
        return `<div class="snap-cell snap-${esc(cell.tone || 'neutral')}">
          <div class="snap-label">${esc(cell.label)}</div>
          <div class="snap-value">${esc(raw == null ? '\u2014' : rawToUnits(raw))}</div>
          ${deltaText ? `<div class="snap-delta">${esc(deltaText)}</div>` : ''}
        </div>`;
      })
      .join('');
    return `<div class="snapshot">
      <div class="snapshot-head">
        <span>Recorded balance snapshot \u00b7 <code>${esc(snap.label || step.snapshot)}</code></span>
        <span>at ${esc(fmtDate(snap.at_utc))}</span>
      </div>
      <div class="snapshot-grid">${cells}</div>
    </div>`;
  }

  function phaseNoteHtml(note) {
    const p = note.phase || {};
    const a = p.actual || {};
    if (p.expected == null && p.submitted == null && p.protected != null && p.baseline != null) {
      return `<div class="phase-note tone-good">
        <div><strong>${esc(note.note)}</strong><br />
          <span class="mono">protected ${rawToUnits(p.protected)} USDC \u00b7 baseline ${rawToUnits(p.baseline)} USDC</span>
        </div>
      </div>`;
    }
    let tone = 'tone-warn';
    let actualText;
    if (p.submitted === false) {
      tone = 'tone-good';
      actualText = `not submitted \u00b7 reverted at ${a.stage || 'simulation'}${a.kind ? ` (${a.kind})` : ''}${
        a.code != null ? ` \u00b7 code #${a.code}` : ''
      }`;
    } else if (a.stage === 'on_chain_failed') {
      actualText = `submitted and landed ${a.status} on-chain \u00b7 ${shortHash(a.tx_hash, 10, 8)} \u00b7 ledger ${fmtInt(a.ledger)}`;
    } else {
      actualText = JSON.stringify(a);
    }
    return `<div class="phase-note ${tone}">
      <div><strong>${esc(note.note)}</strong><br />
        <span class="mono">expected: ${esc(p.expected || '\u2014')}<br />actual: ${esc(actualText)}</span>
      </div>
    </div>`;
  }

  function stepStats(step) {
    if (!step.stats) return '';
    const live = R().lab.firewall_stats;
    const recorded = R().lab.phases.firewall_stats;
    const rows = live
      ? [
          ['Accepted decisions', live.accepted],
          ['Rejected decisions', live.rejected],
          ['Price syncs', live.price_syncs],
          ['Last reject code', live.last_reject_code],
        ]
      : step.stats.map((s) => [s.label, s.value]);
    const keys = ['accepted', 'rejected', 'price_syncs', 'last_reject_code'];
    const matched = Boolean(live && recorded) && keys.every((k) => Number(live[k]) === Number(recorded[k]));
    return `<div class="step-metrics">${rows
      .map(
        ([label, value]) =>
          `<div class="metric"><div class="metric-label">${esc(label)}</div><div class="metric-value">${esc(value)}</div></div>`,
      )
      .join('')}</div>
    <p class="fine">Re-read live from the firewall contract by the verifier; ${
      matched ? 'it matches the counters recorded at the end of the run.' : 'it does NOT match the recorded run counters (see the Evidence panel).'
    }</p>`;
  }

  function renderLabBody() {
    const scn = activeScenario();
    const pk = scenarioPathKey(scn);
    const steps = visibleSteps(scn);
    const key = stepKey(scn);
    const idx = Math.max(0, Math.min(steps.length - 1, state.stepIdx[key] || 0));
    state.stepIdx[key] = idx;
    const step = steps[idx];
    if (!step) {
      $('#lab-body').innerHTML = '<div class="skeleton">No steps recorded for this scenario.</div>';
      return;
    }

    const stepper = steps
      .map(
        (s, i) => `<button type="button" class="step-chip ${i < idx ? 'done' : ''}" data-step="${i}" ${
          i === idx ? 'aria-current="step"' : ''
        } title="${esc(s.title)}">
          <span class="num">${i + 1}</span><span class="step-label">${esc(s.eyebrow)}</span>
        </button>`,
      )
      .join('');

    const metrics = (step.metrics || [])
      .map(
        (m) => `<div class="metric"><div class="metric-label">${esc(m.label)}</div><div class="metric-value">${esc(m.value)}</div></div>`,
      )
      .join('');

    const txs = (step.txs || []).map((t) => txCard(t.label, t.note)).join('');

    const txGroups = (step.txGroups || [])
      .map(
        (g) => `<div class="tx-group">
          <div class="tx-group-caption">${esc(g.caption)}</div>
          <div class="tx-list">${g.labels.map((label, i) => txCard(label, `source ${i + 1}`)).join('')}</div>
        </div>`,
      )
      .join('');

    const pathBadge = scn.hasPaths
      ? pk === 'protected'
        ? '<span class="pill pill-green">With firewall \u00b7 protected pool</span>'
        : '<span class="pill pill-red">Without firewall \u00b7 baseline pool</span>'
      : '';

    const notes = (step.phaseNotes || []).map(phaseNoteHtml).join('');

    const bodyHtml = `<div class="step-top">
        <span class="step-eyebrow">${esc(step.eyebrow)}</span>
        <span class="step-count">Step ${idx + 1} of ${steps.length} \u00b7 ${esc(scn.label)}</span>
      </div>
      <div class="stepper" role="list" aria-label="Steps in this scenario">${stepper}</div>
      <div class="path-summary">${pathBadge}</div>
      <h3 class="step-title">${esc(step.title)}</h3>
      <p class="step-body">${esc(step.body)}</p>
      ${metrics ? `<div class="step-metrics">${metrics}</div>` : ''}
      ${stepStats(step)}
      ${txGroups ? `<div class="tx-groups">${txGroups}</div>` : ''}
      ${txs ? `<div class="tx-list">${txs}</div>` : ''}
      ${outcomeHtml(step)}
      ${notes}
      ${snapshotHtml(step)}
      <div class="step-nav">
        <button class="btn btn-ghost btn-small" type="button" data-nav="prev" ${idx === 0 ? 'disabled' : ''}>\u2190 Previous</button>
        <span class="step-nav-info">${idx + 1} / ${steps.length}${scn.hasPaths ? ` \u00b7 ${pk === 'protected' ? 'with firewall' : 'without firewall'}` : ''}</span>
        <button class="btn btn-primary btn-small" type="button" data-nav="next" ${idx === steps.length - 1 ? 'disabled' : ''}>Next \u2192</button>
      </div>`;

    $('#lab-body').innerHTML = bodyHtml;
  }

  function renderLabGlance() {
    const run = R().lab.run;
    const fees = R().metrics.fees;
    const policy = run.testnet_policy || {};
    const rows = [
      ['Run window', `${fmtDate(run.started_at_utc).slice(11)} \u2192 ${fmtDate(run.finished_at_utc).slice(11)}`],
      ['Landed txs', `${fees.landed} (${fees.successful} SUCCESS \u00b7 ${fees.failed} FAILED)`],
      ['Assertions', `${run.assertions_passed} / ${run.assertions_total}`],
      ['Expected vs actual', `${run.expected_vs_actual_passed} / ${run.expected_vs_actual_total}`],
      ['On-chain phases', String(Object.keys(R().lab.phases).length)],
      [
        'Policy used',
        `${bpsPct(policy.max_ltv_bps)} LTV \u00b7 ${bpsPct(policy.liquidation_threshold_bps)} liq \u00b7 ${bpsPct(
          policy.liquidation_bonus_bps,
        )} bonus \u00b7 ${esc(policy.max_staleness_secs)} s stale \u00b7 ${esc(policy.min_sources)} sources \u00b7 \u00b1${bpsPct(
          policy.max_price_change_bps,
        )} breaker`,
      ],
      ['SDK', `${esc(run.sdk.package)} ${esc(run.sdk.version)}`],
      ['Source commit', String(R().source.commit).slice(0, 7)],
    ];
    $('#lab-glance').innerHTML = rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('');
  }

  function renderLabLimitations() {
    const items = R().lab.run.limitations || [];
    $('#lab-limitations').innerHTML = items.map((l) => `<li>${esc(l)}</li>`).join('');
  }

  function renderLabMoney() {
    let rows;
    try {
      const start = 'after_setup';
      const fin = 'final';
      const v = (snap, asset, holder) => rawToUnits(bal(snap, asset, holder));
      const d = (asset, holder) => rawDelta(bal(fin, asset, holder), bal(start, asset, holder)).text;
      const legitBorrow = rawAbsDiff(bal(fin, 'usdc', 'user'), bal(start, 'usdc', 'user'));
      const repaid = rawAbsDiff(bal(start, 'usdc', 'liquidator'), bal(fin, 'usdc', 'liquidator'));
      const seized = rawAbsDiff(bal(fin, 'xlm', 'liquidator'), bal(start, 'xlm', 'liquidator'));
      const remainingCollateral = rawAbsDiff(bal(fin, 'xlm', 'pool_protected'), bal(start, 'xlm', 'pool_protected'));
      const attackerGain = rawAbsDiff(bal(fin, 'usdc', 'attacker'), bal(start, 'usdc', 'attacker'));
      const userXlmOut = rawAbsDiff(bal(start, 'xlm', 'user'), bal(fin, 'xlm', 'user'));

      rows = [
        {
          holder: 'pool_protected',
          asset: 'usdc',
          tone: 'protected',
          read: `Net ${d('usdc', 'pool_protected')}: ${legitBorrow} USDC lent to a legitimate borrower, ${repaid} repaid during liquidation. Paid to the attacker: 0.`,
        },
        {
          holder: 'pool_protected',
          asset: 'xlm',
          tone: 'protected',
          read: `${d('xlm', 'pool_protected')} XLM: the borrower\u2019s remaining collateral; ${seized} XLM was transferred to the liquidator.`,
        },
        {
          holder: 'pool_protected',
          asset: 'ustry',
          tone: 'protected',
          read: 'Attacker collateral stays locked in the pool; no USTRY was borrowed out.',
        },
        {
          holder: 'pool_baseline',
          asset: 'usdc',
          tone: 'baseline',
          read: `Paid ${attackerGain} USDC to the attacker with no oracle or LTV check in the path.`,
        },
        {
          holder: 'pool_baseline',
          asset: 'ustry',
          tone: 'baseline',
          read: 'Attacker collateral sits in the baseline pool, accepted at the manipulated price.',
        },
        { holder: 'pool_baseline', asset: 'xlm', tone: 'baseline', read: 'Untouched; the baseline pool lent only USDC.' },
        {
          holder: 'attacker',
          asset: 'usdc',
          tone: 'neutral',
          read: `${d('usdc', 'attacker')} USDC: all of the gain came from the baseline pool.`,
        },
        {
          holder: 'attacker',
          asset: 'ustry',
          tone: 'neutral',
          read: 'Posted 100,000 USTRY as collateral in each pool; none returned.',
        },
        {
          holder: 'liquidator',
          asset: 'xlm',
          tone: 'neutral',
          read: `Seized collateral for repaying ${repaid} USDC to the protected pool, at the 5% liquidation bonus.`,
        },
        {
          holder: 'liquidator',
          asset: 'usdc',
          tone: 'neutral',
          read: `Paid ${repaid} USDC to liquidate part of the underwater position.`,
        },
        {
          holder: 'user',
          asset: 'usdc',
          tone: 'neutral',
          read: `+${legitBorrow} USDC: legitimate borrow at the 70% LTV capacity; later liquidated after a 24% XLM drop.`,
        },
        {
          holder: 'user',
          asset: 'xlm',
          tone: 'neutral',
          read: `\u2212${userXlmOut} XLM: 1,000 XLM deposited for the liquidation scenario; ${seized} seized and ${remainingCollateral} remains as collateral.`,
        },
      ];
    } catch {
      rows = [];
    }

    const table = `<table class="data">
      <thead><tr><th>Holder</th><th>Asset</th><th class="num">After setup</th><th class="num">Final</th><th class="num">Change</th><th>What it means</th></tr></thead>
      <tbody>
        ${rows
          .map((r) => {
            const delta = rawDelta(bal('final', r.asset, r.holder), bal('after_setup', r.asset, r.holder));
            return `<tr class="row-${r.tone}">
              <td>${esc(HOLDERS[r.holder] || r.holder)}</td>
              <td>${esc(ASSETS[r.asset] || r.asset)}</td>
              <td class="num">${esc(rawToUnits(bal('after_setup', r.asset, r.holder)))}</td>
              <td class="num">${esc(rawToUnits(bal('final', r.asset, r.holder)))}</td>
              <td class="num ${delta.sign > 0n ? 'td-good' : delta.sign < 0n ? 'td-bad' : 'td-muted'}">${esc(delta.text)}</td>
              <td>${esc(r.read)}</td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>`;
    $('#lab-money').innerHTML = table;
  }

  // ============================================================== invariants
  const INVARIANTS = [
    {
      title: '1 \u00b7 Price quorum & freshness',
      formula: 'fresh_sources \u2265 min_sources   (3 on testnet)\nnow \u2212 observed_at \u2264 max_staleness_secs\nprice > 0 \u00b7 timestamp not in the future',
      body:
        'Only fresh, positive, same-asset observations from distinct registered sources enter the median. Too few, stale, zero, future or mismatched inputs fail closed.',
      codes: ['7 InsufficientSources', '8 StaleObservation', '10 InsufficientLiquidity'],
    },
    {
      title: '2 \u00b7 Outlier & spread rejection',
      formula: '\u2200 source: |p\u209b \u2212 median| / median \u2264 max_deviation_bps\n(max \u2212 min) / median \u2264 max_spread_bps',
      body:
        'A single source cannot drag the median. All three sources printing the same bad price passes these checks \u2014 which is exactly why the next rule exists.',
      codes: ['11 ConflictingSources'],
    },
    {
      title: '3 \u00b7 Circuit breaker vs last accepted price',
      formula: '|median \u2212 last_accepted| / last_accepted \u2264 max_price_change_bps\n(2,500 bps = \u00b125% on testnet)',
      body:
        'On the incident trace all sources agree on +9,994%, so the median is far outside the band \u2192 code 12 and no pool call. The reference only moves when a price is accepted; first observation and gradual \u226425%-per-step walks are documented gaps.',
      codes: ['12 CircuitBreaker', 'first-observation caveat'],
    },
    {
      title: '4 \u00b7 Borrow capacity & exposure',
      formula: 'debt_value \u2264 collateral_value \u00d7 max_ltv_bps\n(70% on testnet) \u00b7 new_debt \u2264 max_total_debt_e7',
      body:
        'Existing debt is counted. Borrowing at exactly 70% is allowed; one unit over is rejected before the pool is touched. The pool-wide debt cap is a manual admin backstop.',
      codes: ['15 InsufficientCollateral', '16 ExposureExceeded'],
    },
    {
      title: '5 \u00b7 Withdraw & liquidation math',
      formula: 'remaining_debt \u2264 remaining_collateral \u00d7 liq_threshold_bps (80%)\nliquidatable iff debt > collateral \u00d7 liq_threshold\nseize = ceil(repay \u00d7 (1 + bonus_bps) / price)',
      body:
        'A healthy position cannot be liquidated (strict liquidate reverts code 17). The firewall computes the seize amount itself, so the liquidator cannot choose it.',
      codes: ['15 InsufficientCollateral', '17 NotLiquidatable', '18 SeizeExceedsCollateral'],
    },
    {
      title: '6 \u00b7 Fail closed & unbypassable',
      formula: 'oracle down / maintenance \u21d2 103 OracleUnavailable\npool mutators require the firewall guard\u2019s authorisation',
      body:
        'There is no fallback to a last price when the oracle is unavailable. The protected pool checks its guard; in the testnet run two direct attacker calls landed FAILED on-chain.',
      codes: ['103 OracleUnavailable', '107 Paused', 'auth bypass fails'],
    },
  ];

  function renderInvariants() {
    $('#invariant-grid').innerHTML = INVARIANTS.map(
      (inv) => `<article class="inv-card">
        <h3>${esc(inv.title)}</h3>
        <div class="inv-formula">${esc(inv.formula)}</div>
        <p>${esc(inv.body)}</p>
        <div class="inv-foot">${inv.codes.map((c) => `<span class="code-pill">${esc(c)}</span>`).join('')}</div>
      </article>`,
    ).join('');

    // state assertions, matched against recorded verification checks
    const checkMap = new Map();
    for (const g of R().verification.groups) for (const it of g.items) checkMap.set(it.id, it.passed);
    const assertions = R().lab.state_assertions;
    const verified = assertions.filter((a) => checkMap.get(`state.assert.${a.id}`) === true).length;
    $('#assertions-pill').textContent = `${verified} / ${assertions.length} live-verified in report`;
    $('#assertions-pill').className = `pill ${verified === assertions.length ? 'pill-green' : 'pill-red'}`;

    $('#state-assertions').innerHTML = `<table class="data compact">
      <thead><tr><th>Holder \u00b7 assertion</th><th class="num">Value</th><th>Verifier</th></tr></thead>
      <tbody>
        ${assertions
          .map((a) => {
            const ok = checkMap.get(`state.assert.${a.id}`) === true;
            return `<tr>
              <td><strong>${esc(ASSETS[a.asset] || a.asset)} \u00b7 ${esc(HOLDERS[a.holder] || a.holder)}</strong>
                <div class="small muted">${esc(a.description)}</div></td>
              <td class="num">${esc(rawToUnits(a.expected_raw))}</td>
              <td><span class="pill ${ok ? 'pill-green' : 'pill-red'}">${ok ? 'matched live' : 'not matched'}</span></td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>`;

    // phases
    const phases = R().lab.phases;
    const liveStats = R().lab.firewall_stats;
    const liveLiq = R().lab.pool_liquidity_usdc || {};
    const prettyKey = (k) => k.replace(/_/g, ' ');

    const phaseRows = Object.entries(phases).map(([key, p]) => {
      let tone = 'tone-good';
      let badge = '<span class="pill pill-green">as expected</span>';
      let expected;
      let actual;

      if (key === 'firewall_stats') {
        const keys = ['accepted', 'rejected', 'price_syncs', 'last_reject_code'];
        const matched = Boolean(liveStats) && keys.every((k) => Number(liveStats[k]) === Number(p[k]));
        badge = `<span class="pill ${matched ? 'pill-green' : 'pill-red'}">${matched ? 'verified live' : 'live mismatch'}</span>`;
        expected = `accepted ${p.accepted} \u00b7 rejected ${p.rejected} \u00b7 price_syncs ${p.price_syncs} \u00b7 last_reject_code ${p.last_reject_code}`;
        actual = liveStats
          ? `live re-read: accepted ${liveStats.accepted} \u00b7 rejected ${liveStats.rejected} \u00b7 price_syncs ${liveStats.price_syncs} \u00b7 last_reject_code ${liveStats.last_reject_code}`
          : 'live re-read value not present in the report';
      } else if (key === 'pool_liquidity_usdc') {
        const matched =
          liveLiq.protected != null &&
          liveLiq.baseline != null &&
          String(liveLiq.protected) === String(p.protected) &&
          String(liveLiq.baseline) === String(p.baseline);
        badge = `<span class="pill ${matched ? 'pill-green' : 'pill-red'}">${matched ? 'verified live' : 'live mismatch'}</span>`;
        expected = `protected ${rawToUnits(p.protected)} USDC \u00b7 baseline ${rawToUnits(p.baseline)} USDC`;
        actual = liveLiq.protected != null
          ? `live re-read: protected ${rawToUnits(liveLiq.protected)} USDC \u00b7 baseline ${rawToUnits(liveLiq.baseline)} USDC`
          : 'live re-read value not present in the report';
      } else if (p && p.submitted === false) {
        actual = `not submitted \u00b7 reverted at ${p.actual.stage || 'simulation'} with contract code #${p.actual.code}`;
        expected = p.expected;
      } else if (p && p.actual && p.actual.stage === 'on_chain_failed') {
        tone = 'tone-warn';
        badge = '<span class="pill pill-green">rejected on-chain</span>';
        expected = p.expected;
        actual = `landed ${p.actual.status} \u00b7 ${shortHash(p.actual.tx_hash, 10, 8)} \u00b7 ledger ${fmtInt(p.actual.ledger)}`;
      } else {
        expected = p.expected;
        actual = JSON.stringify(p.actual);
      }

      return `<div class="phase-row ${tone}">
        <span class="phase-name">${esc(prettyKey(key))}</span>
        <span class="phase-expected"><span class="muted">expected:</span> ${esc(expected)}</span>
        ${badge}
        <span class="phase-actual">actual: ${esc(actual)}</span>
      </div>`;
    });

    $('#phases-pill').textContent = `${phaseRows.length} phases recorded`;
    $('#phase-results').innerHTML = phaseRows.join('');
  }

  // ================================================================ incident
  function renderIncident() {
    const inc = R().overview.incident;
    const trace = R().overview.trace;
    const facts = [
      ['Date', '22 February 2026 (incident window from 00:22 UTC)'],
      ['Network', 'Stellar mainnet \u2014 read-only Horizon checks; nothing submitted'],
      ['Protocol', inc.protocol],
      [
        'Asset & move',
        `USTRY on a thin Stellar DEX market: ${priceE7(trace.honest_first_e7)} \u2192 ${priceE7(trace.inflated_e7)} on the public incident trace (+9,994%, \u2248${trace.ratio.toFixed(1)}\u00d7).`,
      ],
      [
        'Reported impact',
        `${inc.reported_impact.amounts_reported}. Loss estimates vary; ${inc.reported_impact.note}`,
      ],
    ];

    $('#incident-facts').innerHTML = `<dl class="fact-list">
        ${facts.map(([k, v]) => `<div class="fact"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}
      </dl>
      <p class="muted small">Per public analyses: ${esc(inc.summary)}</p>`;

    const txs = inc.verified_transactions || [];
    $('#incident-txs').innerHTML = txs
      .map((tx, i) => {
        const role = `Incident-window InvokeHostFunction #${i + 1}`;
        return `<div class="hist-tx">
          <div class="hist-tx-head">
            <span class="hist-tx-role">${esc(role)} \u00b7 <span class="mono small">${esc(tx.operation_type)}</span></span>
            <span class="tag tag-recorded">recorded Horizon check</span>
          </div>
          <a href="${esc(tx.horizon_url)}" target="_blank" rel="noopener noreferrer">${esc(tx.tx_hash)} \u2197</a>
          <div class="hist-tx-meta">
            <span>ledger ${fmtInt(tx.ledger)}</span>
            <span>${esc(fmtDate(tx.created_at_utc))}</span>
            <span>fee ${fmtInt(tx.fee_charged_stroops)} stroops (max ${fmtInt(tx.max_fee_stroops)})</span>
            <span>source ${esc(shortHash(tx.source_account, 8, 6))}</span>
            <span>${esc((tx.effects || []).join(', '))}</span>
          </div>
          <div class="hist-tx-live" data-hist-live="${esc(tx.tx_hash)}">Live read pending\u2026</div>
        </div>`;
      })
      .join('');

    if (inc.attribution_caveat) {
      $('#incident-txs').insertAdjacentHTML(
        'beforeend',
        `<div class="callout callout-cyan">${esc(inc.attribution_caveat)}</div>`,
      );
    }

    $('#incident-sources').innerHTML = (inc.source_references || [])
      .map(
        (s) => `<li>
          <a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.publisher)} \u2014 ${esc(s.title)} \u2197</a>
          <span class="src-meta">${esc(s.published || '')}${s.commit ? ` \u00b7 commit ${esc(String(s.commit).slice(0, 10))}` : ''}</span>
          <span class="src-used">Used for: ${esc(s.used_for || '')}</span>
        </li>`,
      )
      .join('');
  }

  // ================================================================ evidence
  const GROUP_DESCRIPTIONS = {
    wasm: 'local WASM artifacts match the manifest hashes',
    manifest: 'manifest contract, asset, account and historical records',
    evidence: 'committed evidence files themselves (hashes, counts, assertions)',
    rpc: 'testnet RPC health, network passphrase and ledger',
    chain: 'on-chain WASM hashes, token metadata and transaction confirmation',
    outcome: 'decoded return values and events of the 10 key transactions',
    state: 'live contract state, balances, stats and recorded assertions',
    lifetime: 'TTL extension tx, archive pin and remaining storage lifetime',
    historical: 'mainnet incident transactions on Horizon, read-only',
  };

  function renderEvidenceStatic() {
    const v = R().verification;
    const ok = v.all_passed && v.summary.checks_failed === 0;
    const badge = $('#verif-summary');
    badge.className = `verify-badge ${ok ? '' : 'bad'}`;
    badge.innerHTML = `<div class="big">${fmtInt(v.summary.checks_passed)} / ${fmtInt(v.summary.checks_total)}</div>
      <div class="small-label">checks passed in the recorded run<br /><span class="mono">${esc(v.command)}</span></div>`;
    $('#verify-command').textContent = v.command;
    $('#verif-time').textContent = `verified ${fmtDate(v.verified_at_utc)}`;

    $('#verif-groups').innerHTML = v.groups
      .map(
        (g) => `<div class="group-row ${g.passed === g.total ? '' : 'fail'}">
          <span class="g-name">${esc(g.id)}</span>
          <span class="g-desc">${esc(GROUP_DESCRIPTIONS[g.id] || 'verification checks')}</span>
          <span class="g-count">${fmtInt(g.passed)}/${fmtInt(g.total)}</span>
        </div>`,
      )
      .join('');

    $('#verif-notes').innerHTML = (v.notes || []).map((n) => `<p>${esc(n)}</p>`).join('');

    $('#evidence-files').innerHTML = `<table class="data compact">
      <thead><tr><th>File</th><th class="num">Size</th><th>SHA-256</th></tr></thead>
      <tbody>
        ${R()
          .evidence.files.map(
            (f) => `<tr>
              <td class="mono">${esc(f.path)}</td>
              <td class="num">${esc(fmtBytes(f.bytes))}</td>
              <td><span class="mono" title="${esc(f.sha256)}">${esc(shortHash(f.sha256, 10, 6))}</span>
                <button class="btn btn-small btn-ghost" type="button" data-copy-value="${esc(f.sha256)}" title="Copy full SHA-256">Copy</button></td>
            </tr>`,
          )
          .join('')}
      </tbody>
    </table>`;

    // lifetime
    const life = R().evidence.lifetime_record;
    const ttl = life.ttl_extension;
    const retention = v.rpc_retention || {};
    const pruning = life.rpc_history_pruning || {};
    const archive = life.rpc_archive || {};
    const rows = [
      ['Goal', life.goal],
      [
        'TTL extension',
        `Tx ${txLink(ttl.tx_hash)} \u00b7 ${esc(ttl.status)} at ledger ${fmtInt(ttl.ledger)} \u00b7 ${fmtDate(ttl.executed_at_utc)} \u00b7 fee ${fmtInt(ttl.horizon_fee_charged_stroops)} stroops. Extended ${ttl.entries.length} entries by ${esc(ttl.extend_to_days_at_5s)} days (${fmtInt(ttl.extend_to_ledgers)} ledgers); minimum TTL ${fmtInt(ttl.min_ttl_before_ledgers)} \u2192 ${fmtInt(ttl.min_ttl_after_ledgers)} ledgers.`,
      ],
      [
        'Recorded live TTL check',
        retention.entries_checked != null
          ? `${retention.entries_present} / ${retention.entries_checked} entries present \u00b7 minimum remaining ${esc(retention.min_remaining_days)} days (${fmtInt(retention.min_remaining_ledgers)} ledgers) at latest ledger ${fmtInt(retention.latest_ledger)}. The verifier requires at least 30 days.`
          : 'not present in the recorded report',
      ],
      [
        'RPC history pruning',
        `Testnet RPC retains roughly ${fmtInt(pruning.observed_retention_window_ledgers)} ledgers (~${esc(pruning.approx_days_at_5s)} days). After that, Horizon still confirms status, ledger, fee and source; events and return values come from the archive, anchored to Horizon envelope/result.`,
      ],
      [
        'Raw RPC archive',
        `<code>${esc(archive.evidence_path || 'evidence/rpc_archive.json')}</code> \u00b7 ${esc(archive.entries)} transactions \u00b7 captured ${esc(fmtDate(archive.captured_at_utc))} \u00b7 SHA-256 <span class="mono">${esc(shortHash(archive.evidence_sha256, 12, 8))}</span> <button class="btn btn-small btn-ghost" type="button" data-copy-value="${esc(archive.evidence_sha256 || '')}">Copy</button>`,
      ],
    ];

    const ttlRows = ttl.entries
      .map(
        (e) => `<tr>
          <td class="mono">${esc(e.label)}</td>
          <td class="num">${esc(e.ttl_days_at_5s_after)} d</td>
          <td class="num">${esc(e.ttl_ledgers_after)}</td>
          <td class="num">${fmtInt(e.live_until_ledger_after)}</td>
        </tr>`,
      )
      .join('');

    $('#lifetime-record').innerHTML = `<dl class="lifetime-grid">
        ${rows
          .map(([k, val]) => `<div class="life-row"><dt>${esc(k)}</dt><dd>${k === 'TTL extension' || k === 'Raw RPC archive' ? val : esc(val)}</dd></div>`)
          .join('')}
      </dl>
      <details class="life-entries">
        <summary>Show the ${ttl.entries.length} extended ledger entries</summary>
        <div class="table-wrap">
          <table class="data compact">
            <thead><tr><th>Entry</th><th class="num">TTL after</th><th class="num">Ledgers</th><th class="num">Live until ledger</th></tr></thead>
            <tbody>${ttlRows}</tbody>
          </table>
        </div>
      </details>`;
  }

  // ================================================================= metrics
  function renderMetrics() {
    const r = R();
    const t = r.metrics.tests;
    const ca = t.cases || {};
    const totals = t.totals || {};
    const property = ca.property_test_detail || {};
    const replay = ca.real_market_replay_detail || {};

    $('#metrics-tests').innerHTML = `
      <div class="big-number-row">
        <div class="big-number"><div class="bn bn-good">${fmtInt(totals.passed)}</div><div class="bl">test functions passed \u00b7 ${fmtInt(totals.failed)} failed \u00b7 ${fmtInt(totals.ignored)} ignored</div></div>
        <div class="big-number"><div class="bn">${fmtInt(ca.total_meaningful_generated_or_replayed_cases)}</div><div class="bl">meaningful generated or replayed cases (layered, not independent samples)</div></div>
        <div class="big-number"><div class="bn bn-cyan">${esc(replay.days_replayed)} days</div><div class="bl">real XLM daily closes replayed through the contracts (${fmtInt(replay.cases)} cases)</div></div>
      </div>
      <div class="subhead">Case accounting</div>
      <ul class="mini-list">
        <li><span>Property-based cases (${esc(property.properties)} properties \u00d7 ${esc(property.cases_per_property)})</span><span class="ml-v">${fmtInt(ca.property_generated_cases)}</span></li>
        <li><span>Real-market contract replay (\u201c${esc(replay.suite || 'replay')}\u201d)</span><span class="ml-v">${fmtInt(ca.real_market_contract_replay_cases)}</span></li>
        <li><span>Randomized scenario steps (5 users, seeded)</span><span class="ml-v">${fmtInt(ca.randomized_scenario_steps)}</span></li>
        <li><span>Dataset evaluation (legit + boundary + snapshot + synthetic unsafe)</span><span class="ml-v">${fmtInt(ca.dataset_eval_cases)}</span></li>
        <li><span><strong>Total</strong></span><span class="ml-v"><strong>${fmtInt(ca.total_meaningful_generated_or_replayed_cases)}</strong></span></li>
      </ul>
      <div class="subhead">Suites</div>
      <ul class="mini-list">
        ${(t.suites || [])
          .map((s) => `<li><span class="mono">${esc(s.name)}</span><span class="ml-v">${fmtInt(s.passed)} passed${s.failed ? ` \u00b7 ${fmtInt(s.failed)} failed` : ''}</span></li>`)
          .join('')}
      </ul>
      <div class="note-box">Run ${esc(fmtDate(t.started_at_utc))} in ${fmtInt(t.duration_seconds)} s. ${esc(
        'Layered counts are not independent samples: the dataset evaluation, replay and property inputs overlap by construction. See docs/METHODOLOGY.md.',
      )}</div>`;

    // dataset
    const d = r.metrics.dataset;
    const c = d.count || {};
    const dataDays =
      d.dataset && d.dataset.days_with_all_three_venues != null
        ? Number(d.dataset.days_with_all_three_venues)
        : null;
    // d.dataset is the provenance object from evidence/dataset_eval.json; it
    // must be rendered field by field (esc() on the object prints [object Object]).
    const ds = d.dataset && typeof d.dataset === 'object' ? d.dataset : {};
    const datasetSource = [
      ds.path || null,
      ds.days_total_in_file != null ? `${fmtInt(ds.days_total_in_file)} calendar days in file` : null,
      ds.days_with_all_three_venues != null ? `${fmtInt(ds.days_with_all_three_venues)} days with all three venues` : null,
      ds.real_price_observations != null ? `${fmtInt(ds.real_price_observations)} real price observations` : null,
      ds.first_date && ds.last_date ? `${ds.first_date} to ${ds.last_date}` : null,
      ds.fetched_at ? `fetched ${String(ds.fetched_at).slice(0, 10)}` : null,
      Array.isArray(ds.venues) && ds.venues.length ? `venues ${ds.venues.join(', ')}` : null,
    ]
      .filter(Boolean)
      .join(' \u00b7 ');
    const unsafeRejected = (d.unsafe_scenarios || []).reduce((a, s) => a + num(s.rejected), 0);
    const unsafeCases = (d.unsafe_scenarios || []).reduce((a, s) => a + num(s.cases), 0);
    const unsafeMatched = (d.unsafe_scenarios || []).reduce((a, s) => a + num(s.matched), 0);
    const st = d.stateful || {};
    const fp = num(st.false_positive_rate) * 100;

    $('#metrics-dataset').innerHTML = `
      <div class="big-number-row">
        <div class="big-number"><div class="bn">${fmtInt(c.total)}</div><div class="bl">dataset-derived operations: ${fmtInt(c.legit_expected_accept_operations)} legit \u00b7 ${fmtInt(c.policy_boundary_operations)} boundary \u00b7 ${fmtInt(c.real_snapshot_checks)} snapshot \u00b7 ${fmtInt(c.unsafe_operations)} synthetic unsafe</div></div>
        <div class="big-number"><div class="bn bn-good">${fmtInt(d.legit.expected_accept_rejected)}</div><div class="bl">false positives across ${fmtInt(d.legit.expected_accept_cases)} expected-accept operations on real prices</div></div>
        <div class="big-number"><div class="bn bn-good">${fmtInt(unsafeRejected)} / ${fmtInt(unsafeCases)}</div><div class="bl">synthetic unsafe operations rejected; ${fmtInt(unsafeMatched)} returned the expected error code</div></div>
      </div>
      <div class="subhead">Real prices only \u2014 XLM daily closes, ${esc(
        d.stats.daily_move_bps && dataDays != null ? `${fmtInt(dataDays)} days` : '',
      )}</div>
      <ul class="mini-list">
        <li><span>Boundary cases expected to be rejected by policy and matched</span><span class="ml-v">${fmtInt(d.legit.boundary_cases_matched)} / ${fmtInt(d.legit.boundary_cases_expected_rejected_by_policy)}</span></li>
        <li><span>Fresh-state snapshot checks accepted</span><span class="ml-v">${fmtInt(d.fresh.accepted)} / ${fmtInt(d.fresh.cases)}</span></li>
        <li><span>Stateful daily chain: accepted one-snapshot-per-day</span><span class="ml-v">${fmtInt(st.accepted)} / ${fmtInt(st.cases)}</span></li>
        <li><span>Stateful daily chain: breaker rejections of genuine moves</span><span class="ml-v">${fmtInt(st.rejected)} (${fp.toFixed(3)}% of days)</span></li>
        <li><span>Cross-venue spread p50 / p95 / max (bps)</span><span class="ml-v">${esc(d.stats.cross_venue_spread_bps.p50)} / ${esc(d.stats.cross_venue_spread_bps.p95)} / ${esc(d.stats.cross_venue_spread_bps.max)}</span></li>
        <li><span>Daily move p50 / p95 / max (bps)</span><span class="ml-v">${esc(d.stats.daily_move_bps.p50)} / ${esc(d.stats.daily_move_bps.p95)} / ${esc(d.stats.daily_move_bps.max)}</span></li>
      </ul>
      <div class="note-box warn">${esc(st.interpretation || '')} The measured false-positive cost of the breaker at daily cadence is ${fp.toFixed(3)}% (${fmtInt(st.rejected)} of ${fmtInt(st.cases)} days).</div>
      <div class="note-box">${esc(d.legit.note || '')}</div>
      <div class="note-box">${datasetSource ? `${esc(datasetSource)} \u00b7 ` : ''}Classification: real = ${esc(d.classification.real || '')}; synthetic = ${esc(d.classification.synthetic || '')}; not in dataset = ${esc(d.classification.not_in_dataset || '')}.</div>
      <details class="live-details">
        <summary>Show all ${(d.unsafe_scenarios || []).length} synthetic unsafe scenarios layered on real prices</summary>
        <div class="table-wrap">
          <table class="data compact">
            <thead><tr><th>Scenario</th><th>Category</th><th class="num">Cases</th><th class="num">Rejected</th><th class="num">Expected code</th><th class="num">Matched</th></tr></thead>
            <tbody>
              ${(d.unsafe_scenarios || [])
                .map(
                  (s) => `<tr><td class="mono">${esc(s.scenario)}</td><td>${esc(s.category)}</td><td class="num">${fmtInt(s.cases)}</td><td class="num">${fmtInt(s.rejected)}</td><td class="num">${esc(s.expected_code)}</td><td class="num">${fmtInt(s.matched)}</td></tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </details>`;

    // benchmarks
    const b = r.metrics.bench;
    $('#bench-env').textContent = `${b.environment.execution_model} \u00b7 ${b.samples_per_operation} samples/operation`;
    $('#metrics-bench').innerHTML = `<table class="data">
      <thead><tr>
        <th>Operation (baseline \u2192 protected)</th><th class="num">Instructions base</th><th class="num">Instructions prot.</th><th class="num">Ratio</th>
        <th class="num">Fee est. base</th><th class="num">Fee est. prot.</th><th class="num">\u0394 stroops</th><th class="num">Mem bytes base \u2192 prot.</th>
      </tr></thead>
      <tbody>
        ${b.comparisons
          .map(
            (cmp) => `<tr>
              <td><strong>${esc(cmp.operation)}</strong><div class="small muted mono">${esc(cmp.baseline_operation)} \u2192 ${esc(cmp.protected_operation)}</div></td>
              <td class="num">${fmtInt(cmp.instructions_baseline)}</td>
              <td class="num">${fmtInt(cmp.instructions_protected)}</td>
              <td class="num">${cmp.instructions_ratio.toFixed(2)}\u00d7</td>
              <td class="num">${fmtInt(cmp.fee_baseline)}</td>
              <td class="num">${fmtInt(cmp.fee_protected)}</td>
              <td class="num">+${fmtInt(cmp.fee_delta)}</td>
              <td class="num">${fmtInt(cmp.mem_baseline)} \u2192 ${fmtInt(cmp.mem_protected)}</td>
            </tr>`,
          )
          .join('')}
      </tbody>
    </table>`;
    $('#bench-caveats').innerHTML = `<strong>Caveats.</strong> ${b.caveats.map((x) => esc(x)).join(' ')} <span class="mono">${esc(b.environment.fee_estimate_basis)}</span>`;
    const micro = b.micro || {};
    if (micro.legit_cases != null) {
      $('#bench-caveats').insertAdjacentHTML(
        'beforeend',
        `<br /><strong>Micro scenario sanity check.</strong> ${fmtInt(micro.legit_accepted)} / ${fmtInt(micro.legit_cases)} legitimate operations accepted; ${fmtInt(micro.unsafe_rejected)} / ${fmtInt(micro.unsafe_cases)} unsafe operations rejected with ${fmtInt(micro.unsafe_expected_code_matches)} expected-code matches; position after all rejections unchanged: ${micro.position_after_all_rejections_unchanged ? 'yes' : 'no'}.`,
      );
    }

    // testnet run
    const fees = r.metrics.fees;
    const lat = fees.latency;
    $('#testnet-run-env').textContent = `${fmtDate(r.lab.run.started_at_utc)} \u00b7 ${duration(r.lab.run.duration_seconds)}`;
    $('#metrics-testnet').innerHTML = `<div class="big-number-row">
        <div class="big-number"><div class="bn bn-cyan">${fmtInt(fees.landed)}</div><div class="bl">landed transactions (${fmtInt(fees.successful)} SUCCESS \u00b7 ${fmtInt(fees.failed)} expected FAILED)</div></div>
        <div class="big-number"><div class="bn">${fmtInt(fees.simulation_only)}</div><div class="bl">expected rejection reverted at simulation, no transaction submitted</div></div>
        <div class="big-number"><div class="bn">${esc(fees.soroban_fee_xlm)} XLM</div><div class="bl">total Soroban fees charged across ${fmtInt(fees.soroban_charged_count)} fee-charged entries (${fmtInt(fees.soroban_fee_stroops)} stroops)</div></div>
        <div class="big-number"><div class="bn">${lat.p50_ms != null ? `${(lat.p50_ms / 1000).toFixed(2)} s` : '\u2014'}</div><div class="bl">median submit-to-observed-ledger wall time; p95 ${lat.p95_ms != null ? `${(lat.p95_ms / 1000).toFixed(2)} s` : '\u2014'} \u00b7 min ${lat.min_ms != null ? `${(lat.min_ms / 1000).toFixed(2)} s` : '\u2014'} \u00b7 max ${lat.max_ms != null ? `${(lat.max_ms / 1000).toFixed(2)} s` : '\u2014'} (${fmtInt(lat.samples)} samples)</div></div>
      </div>
      <div class="note-box">${esc(fees.note)}</div>`;
  }

  // =============================================================== integrate
  const ERROR_CODES = [
    [1, 'ZeroAmount', 0], [2, 'NonPositivePrice', 0], [3, 'UnsupportedDecimals', 0], [4, 'AssetMismatch', 0],
    [5, 'NoObservations', 0], [6, 'TooManySources', 0], [7, 'InsufficientSources', 1], [8, 'StaleObservation', 1],
    [9, 'FutureTimestamp', 0], [10, 'InsufficientLiquidity', 1], [11, 'ConflictingSources', 1], [12, 'CircuitBreaker', 1],
    [13, 'Overflow', 0], [14, 'InvalidPolicy', 0], [15, 'InsufficientCollateral', 1], [16, 'ExposureExceeded', 1],
    [17, 'NotLiquidatable', 1], [18, 'SeizeExceedsCollateral', 1], [19, 'UnsupportedAsset', 0], [20, 'CollateralDisabled', 0],
    [21, 'BorrowDisabled', 0], [22, 'PriceTooSmall', 0], [23, 'PositionAssetMismatch', 0], [24, 'RepayExceedsDebt', 0],
    [25, 'InvalidTimestamp', 0], [100, 'NotInitialized', 0], [101, 'AlreadyInitialized', 0], [102, 'Unauthorized', 0],
    [103, 'OracleUnavailable', 1], [104, 'InvalidOracleResponse', 0], [105, 'PoolRejected', 0], [106, 'InvalidConfig', 0],
    [107, 'Paused', 1],
  ];

  function renderIntegrate() {
    $('#error-codes').innerHTML = ERROR_CODES.map(
      ([code, name, hot]) => `<span class="err-chip ${hot ? 'hot' : ''}"><span class="n">${code}</span>${esc(name)}</span>`,
    ).join('');
  }

  // ================================================================== limits
  const LIMITS = [
    ['Not production ready', 'Unaudited, not formally verified, one collateral and one borrow asset per position, no interest accrual, no receipt/bToken accounting, no flash-loan path. Contracts are immutable in this version.'],
    ['Circuit breaker is a speed limit, not a truth machine', 'It compares the median with the last accepted price and caps one step at \u00b125%. A gradual ramp of +20% per permissionless sync passes (26 tested steps reach the incident-level price and a 150k borrow is accepted). The admin debt cap max_total_debt_e7 and pause are manual backstops, not automatic drift controls. TWAP and cumulative-drift limits are not implemented.'],
    ['First observation has no baseline', 'The first accepted price for an asset initialises the breaker reference. If the very first USTRY snapshot is already the inflated $106.7372830, a 150,000 USDC borrow is accepted (tested). Quorum, spread and depth are the only checks on that print.'],
    ['Quorum and depth assumptions', 'Three colluding or compromised publishers, or min_sources = 1, pass the price checks. Liquidity depth is self-reported by each source; the registry does not verify order-book depth.'],
    ['One hot admin key on testnet', 'The same key is registry admin, firewall admin, pool admin and issuer of the three test SACs. The contracts do not enforce role separation, multisig or timelocks; a compromised admin can change policies, rotate the oracle, pause or redirect the guard.'],
    ['Our assets, our oracle, replayed incident prices', 'All assets are test SACs issued by our admin, not real XLM/USDC/USTRY. The registry is a simple 3-publisher registry, not Reflector. USTRY inflation numbers come from the public incident trace and are replayed; the baseline pool is our own contract with an operator guard, not Blend V2.'],
    ['Rejections are recorded differently per entry point', 'borrow_checked returns accepted=false in a successful transaction with a (fw, rejected) event and no pool call. borrow, withdraw and liquidate revert on policy failure at simulation, so those rejections have no on-chain transaction hash.'],
    ['Mechanism-level reconstruction, not a fork', 'We replay the price path and the attacker\u2019s borrow against our own contracts. We did not fork the victim pool, did not query it, and make no claim that the firewall would have prevented the original exploit in its original form.'],
    ['Evidence lifetime is engineered, not infinite', 'Storage entries are extended to 60 days of ledgers (the verifier fails below 30 days remaining). RPC history prunes after ~7 days; after that Horizon still confirms transactions, while decoded events and return values come from the hash-pinned raw RPC archive. Re-run extend-evidence-ttl.js before the window closes.'],
    ['Latency and local benchmarks are not mainnet numbers', 'Testnet latency includes SDK polling granularity. Local benchmarks use the Soroban native test host and an SDK 30.1.0 fee snapshot, not Wasm execution or mainnet fees.'],
  ];

  function renderLimits() {
    const items = LIMITS.map(
      ([title, body]) => `<div class="limit-item"><span class="li-mark" aria-hidden="true">!</span><div><strong>${esc(title)}.</strong> ${esc(body)}</div></div>`,
    );
    (R().lab.run.limitations || []).forEach((text) => {
      items.push(
        `<div class="limit-item"><span class="li-mark" aria-hidden="true">i</span><div><strong>Testnet run note.</strong> ${esc(text)}</div></div>`,
      );
    });
    $('#limits-grid').innerHTML = items.join('');
  }

  // =============================================================== live read
  function renderLive() {
    const el = $('#live-body');
    const live = state.live;
    if (!live) {
      el.innerHTML = `<div class="live-err">Live read unavailable: ${esc(state.liveError || 'no response from /api/live')}. The recorded evidence on this page is unaffected.</div>`;
      return;
    }
    if (live.disabled) {
      el.innerHTML = `<div class="callout">Live reads are disabled on this server (${esc(live.reason || 'LIVE_CHECKS=0')}). Recorded evidence is unaffected.</div>`;
      return;
    }

    const parts = [];
    parts.push(
      `<div class="live-meta"><span>checked ${esc(fmtDate(live.checked_at_utc))}</span><span class="tag ${
        live.cached ? 'tag-neutral' : 'tag-live'
      }">${live.cached ? 'cached response' : 'fresh read'}</span></div>`,
    );
    if (state.liveError) {
      parts.push(`<div class="live-err">Latest refresh failed: ${esc(state.liveError)}. Showing the previous read.</div>`);
    }

    // 1. RPC health
    const rpc = live.rpc || {};
    if (!rpc.error && rpc.health) {
      const h = rpc.health;
      const n = rpc.network || {};
      parts.push(`<div class="live-block">
        <h4><span>Testnet RPC \u00b7 getHealth / getNetwork</span><span class="pill ${h.status === 'healthy' ? 'pill-green' : 'pill-red'}">${esc(h.status || 'unknown')}</span></h4>
        <div class="live-kv">
          <div><span class="k">latest ledger</span><span class="v">${fmtInt(h.latest_ledger)}</span></div>
          <div><span class="k">oldest ledger in window</span><span class="v">${fmtInt(h.oldest_ledger)}</span></div>
          <div><span class="k">retention window</span><span class="v">${fmtInt(h.ledger_retention_window)} ledgers</span></div>
          <div><span class="k">protocol version</span><span class="v">${esc(n.protocol_version)}</span></div>
          <div><span class="k">passphrase</span><span class="v">${n.passphrase_matches ? 'matches testnet' : 'MISMATCH'}</span></div>
        </div>
      </div>`);
    } else {
      parts.push(`<div class="live-block"><h4><span>Testnet RPC</span></h4><div class="live-err">Read failed: ${esc(
        rpc.error || 'unknown error',
      )}</div></div>`);
    }

    // 2. TTL entries
    const ttl = live.ttl || {};
    if (!ttl.error && ttl.entries) {
      const ttlOk = ttl.ok === true;
      parts.push(`<div class="live-block">
        <h4><span>Extended storage entries \u00b7 getLedgerEntries</span><span class="pill ${ttlOk ? 'pill-green' : 'pill-red'}">${
          ttlOk ? 'all live \u2265 30 days' : 'attention needed'
        }</span></h4>
        <div class="live-kv">
          <div><span class="k">entries present</span><span class="v">${fmtInt(ttl.retained_entries)} / ${fmtInt(ttl.expected_entries)}</span></div>
          <div><span class="k">minimum remaining</span><span class="v">${ttl.min_remaining_days == null ? '\u2014' : `${ttl.min_remaining_days} days`} (${fmtInt(ttl.min_remaining_ledgers)} ledgers)</span></div>
          <div><span class="k">requirement</span><span class="v">\u2265 ${esc(ttl.required_remaining_days)} days</span></div>
          <div><span class="k">latest ledger</span><span class="v">${fmtInt(ttl.latest_ledger)}</span></div>
        </div>
        <details class="live-details">
          <summary>Show all ${ttl.entries.length} entries</summary>
          <div class="live-rows">
            ${ttl.entries
              .map(
                (e) => `<div class="live-row"><span class="lr-name">${esc(e.label)}</span><span class="lr-val ${
                  !e.present ? 'bad' : e.remaining_days != null && e.remaining_days >= 30 ? 'ok' : 'warn'
                }">${e.present ? `${esc(e.remaining_days)} d \u00b7 until ${fmtInt(e.live_until_ledger)}` : 'missing'}</span></div>`,
              )
              .join('')}
          </div>
        </details>
      </div>`);
    } else {
      parts.push(`<div class="live-block"><h4><span>Extended storage entries</span></h4><div class="live-err">Read failed: ${esc(
        ttl.error || 'unknown error',
      )}</div></div>`);
    }

    // 3. Key transactions
    const kt = live.key_transactions || {};
    if (!kt.error && Array.isArray(kt.items)) {
      const items = kt.items;
      const confirmed = items.filter((it) => it.horizon && it.horizon.ok && it.horizon.successful).length;
      const retained = items.filter((it) => it.rpc && it.rpc.ok && it.rpc.retained).length;
      parts.push(`<div class="live-block">
        <h4><span>Key transactions \u00b7 Horizon testnet + RPC getTransaction</span><span class="pill ${
          confirmed === items.length ? 'pill-green' : 'pill-amber'
        }">${fmtInt(confirmed)} / ${fmtInt(items.length)} Horizon-confirmed</span></h4>
        <div class="live-rows">
          ${items
            .map((it) => {
              const hzOk = it.horizon && it.horizon.ok && it.horizon.successful;
              const rpcOk = it.rpc && it.rpc.ok;
              const rpcText = rpcOk ? (it.rpc.retained ? `RPC ${it.rpc.status}` : 'RPC NOT_FOUND (pruned window)') : 'RPC error';
              return `<div class="live-row">
                <span class="lr-name" title="${esc(it.label)}">${esc(it.label.replace(/_/g, ' '))}</span>
                <span class="lr-val"><a href="${TX_EXPLORER}${encodeURIComponent(it.tx_hash)}" target="_blank" rel="noopener noreferrer">${esc(shortHash(it.tx_hash, 6, 6))}</a> \u00b7 <span class="${
                  hzOk ? 'ok' : 'bad'
                }">Horizon ${hzOk ? 'SUCCESS' : 'FAIL'}</span> \u00b7 <span class="${rpcOk && it.rpc.retained ? 'ok' : 'warn'}">${esc(rpcText)}</span></span>
              </div>`;
            })
            .join('')}
        </div>
        <p class="muted small">${fmtInt(retained)} of ${fmtInt(items.length)} still retained by the RPC at read time. Once pruned, Horizon remains the live anchor and decoded outcomes come from the archived raw RPC responses.</p>
      </div>`);
    } else {
      parts.push(`<div class="live-block"><h4><span>Key transactions</span></h4><div class="live-err">Read failed: ${esc(
        kt.error || 'unknown error',
      )}</div></div>`);
    }

    // 4. Historical mainnet transactions
    const hist = live.historical || {};
    if (!hist.error && Array.isArray(hist.items)) {
      parts.push(`<div class="live-block">
        <h4><span>Historical incident transactions \u00b7 Horizon mainnet (read-only)</span><span class="pill ${
          hist.items.every((it) => it.horizon && it.horizon.ok && it.horizon.successful) ? 'pill-green' : 'pill-amber'
        }">${fmtInt(hist.items.length)} checked</span></h4>
        <div class="live-rows">
          ${hist.items
            .map((it) => {
              const hz = it.horizon || {};
              const tr = it.testnet_rpc || {};
              return `<div class="live-row">
                <span class="lr-name">${esc(it.role.replace(/_/g, ' '))}</span>
                <span class="lr-val">${hz.ok ? `Horizon <span class="ok">${hz.successful ? 'SUCCESS' : 'FAILED'}</span> \u00b7 ledger ${fmtInt(hz.ledger)} \u00b7 ${esc(fmtDate(hz.created_at).slice(0, 19))}` : `<span class="bad">Horizon read failed</span>`} \u00b7 testnet RPC ${
                  tr.ok && tr.status === 'NOT_FOUND' ? 'NOT_FOUND (expected: mainnet tx)' : tr.ok ? esc(tr.status) : 'error'
                }</span>
              </div>`;
            })
            .join('')}
        </div>
      </div>`);
    } else {
      parts.push(`<div class="live-block"><h4><span>Historical incident transactions</span></h4><div class="live-err">Read failed: ${esc(
        hist.error || 'unknown error',
      )}</div></div>`);
    }

    parts.push(
      `<p class="fine">Live reads use the endpoints recorded in the manifest: ${esc(R().network.rpc_url)} \u00b7 ${esc(
        R().network.horizon_testnet_url,
      )} \u00b7 ${esc(R().network.horizon_mainnet_url)}. Result cached briefly by the local server; press Refresh for a new read.</p>`,
    );

    el.innerHTML = parts.join('');
  }

  function updateHistLive() {
    $$('[data-hist-live]').forEach((el) => {
      const hash = el.dataset.histLive;
      const live = state.live;
      if (!live) {
        el.innerHTML = state.liveError
          ? `Live read failed: ${esc(state.liveError)}. The recorded verification above is unaffected.`
          : 'Live read pending\u2026';
        return;
      }
      const hist = live.historical || {};
      if (hist.ok === false || hist.error) {
        el.innerHTML = `Live read failed: ${esc(hist.error || 'historical read unavailable')}. The recorded verification above is unaffected.`;
        return;
      }
      const item = Array.isArray(hist.items) ? hist.items.find((i) => i.tx_hash === hash) : null;
      if (!item) {
        el.innerHTML = `Live read (${esc(fmtDate(live.checked_at_utc))}) did not return this transaction. The recorded verification above is unaffected.`;
        return;
      }
      const hz = item.horizon || {};
      const tr = item.testnet_rpc || {};
      if (hz.ok) {
        el.innerHTML = `Live read ${esc(fmtDate(live.checked_at_utc))}: Horizon mainnet <span class="td-good">${
          hz.successful ? 'SUCCESS' : 'FAILED'
        }</span> \u00b7 ledger ${fmtInt(hz.ledger)} \u00b7 fee ${fmtInt(hz.fee_charged)} stroops \u00b7 ${esc(fmtDate(hz.created_at))}. Testnet RPC: ${
          tr.ok && tr.status === 'NOT_FOUND' ? 'NOT_FOUND (expected \u2014 it is a mainnet transaction)' : esc(tr.status || 'error')
        }.`;
      } else {
        el.innerHTML = `Live read failed: ${esc(hz.error || 'unknown error')}. The recorded verification above still shows the Horizon confirmation.`;
      }
    });
  }

  async function loadLive(force = false) {
    if (state.liveLoading) return;
    state.liveLoading = true;
    const btn = $('#live-refresh');
    if (btn) {
      btn.disabled = true;
      btn.textContent = force ? 'Refreshing\u2026' : 'Reading\u2026';
    }
    if (!state.live) {
      $('#live-body').innerHTML = '<div class="skeleton">Reading chain state from public Stellar endpoints\u2026</div>';
    }
    try {
      const res = await fetch(`/api/live${force ? '?refresh=1' : ''}`, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.live = await res.json();
      state.liveError = null;
    } catch (err) {
      state.liveError = String((err && err.message) || err);
    }
    state.liveLoading = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Refresh';
    }
    renderLive();
    updateHistLive();
  }

  // ================================================================== events
  function scrollLabIntoView() {
    const body = $('#lab-body');
    if (!body) return;
    const rect = body.getBoundingClientRect();
    if (rect.top < 0) body.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function bindEvents() {
    const lab = $('#lab');
    lab.addEventListener('click', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;

      const scenarioBtn = target.closest('[data-scenario]');
      if (scenarioBtn) {
        state.scenarioId = scenarioBtn.dataset.scenario;
        if (!R().lab.scenarios.find((s) => s.id === state.scenarioId && s.hasPaths)) {
          /* keep state.path for when the user returns to the attack scenario */
        }
        renderLab();
        return;
      }

      const pathBtn = target.closest('[data-path]');
      if (pathBtn) {
        const next = pathBtn.dataset.path;
        if (next && next !== state.path) {
          state.path = next;
          renderLabPath();
          renderLabBody();
          scrollLabIntoView();
        }
        return;
      }

      const stepBtn = target.closest('[data-step]');
      if (stepBtn) {
        const scn = activeScenario();
        state.stepIdx[stepKey(scn)] = Number(stepBtn.dataset.step);
        renderLabBody();
        scrollLabIntoView();
        return;
      }

      const navBtn = target.closest('[data-nav]');
      if (navBtn) {
        const scn = activeScenario();
        const key = stepKey(scn);
        const steps = visibleSteps(scn);
        const delta = navBtn.dataset.nav === 'next' ? 1 : -1;
        const idx = Math.max(0, Math.min(steps.length - 1, (state.stepIdx[key] || 0) + delta));
        state.stepIdx[key] = idx;
        renderLabBody();
        scrollLabIntoView();
      }
    });

    const refreshBtn = $('#live-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', () => loadLive(true));

    document.addEventListener('click', async (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;
      const btn = target.closest('[data-copy-value], [data-copy-target]');
      if (!btn) return;
      const text = btn.dataset.copyValue || (btn.dataset.copyTarget ? ($(`#${btn.dataset.copyTarget}`) || {}).textContent || '' : '');
      if (!text) return;
      const original = btn.textContent;
      try {
        await navigator.clipboard.writeText(String(text).trim());
        btn.textContent = 'Copied';
      } catch {
        btn.textContent = 'Copy failed';
      }
      window.setTimeout(() => {
        btn.textContent = original;
      }, 1400);
    });
  }

  // ==================================================================== boot
  function renderAll() {
    safe(renderHero, 'hero');
    safe(renderSignal, 'signal');
    safe(renderLab, 'lab');
    safe(renderInvariants, 'invariants');
    safe(renderIncident, 'incident');
    safe(renderEvidenceStatic, 'evidence');
    safe(renderMetrics, 'metrics');
    safe(renderIntegrate, 'integrate');
    safe(renderLimits, 'limits');
  }

  async function boot() {
    bindEvents();
    try {
      const res = await fetch('/api/report', { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.report = await res.json();
    } catch (err) {
      const msg = `<div class="skeleton">Could not load <code>/api/report</code>: ${esc(
        (err && err.message) || err,
      )}. Start the dashboard with <code>node apps/web/server.js</code> from the repository root and reload.</div>`;
      for (const id of ['hero-stats', 'lab-body', 'live-body']) {
        const el = document.getElementById(id);
        if (el) el.innerHTML = msg;
      }
      return;
    }
    renderAll();
    loadLive(false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
