// Autonomous live-trading runner for Crestline FX (predicted-forex-week-01).
// Usage:
//   node bot/runner.mjs --dry-run
//   RACE_COMMIT8=<8-hex-sha> node bot/runner.mjs --live --once
//   RACE_COMMIT8=<8-hex-sha> node bot/runner.mjs --live
//
// Reads CT_API_KEY and PREDICTED_API_URL (default https://api.predicted.gg) strictly from environment.
// Never logs or persists API credentials.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  CORE_SYMBOLS,
  DEFAULT_CONFIG,
  MAX_SPREAD_BPS,
  buildOrderPlan,
  computeTargetPortfolio,
  floorToIncrement,
  unitValueUsd,
} from './strategy.mjs';
import {
  fetchKrakenHourlyCloses,
  fetchKrakenQuotes,
  fetchKrakenSideDepthBase,
  getFxTradingDayKey,
  isFxOrderWindowOpen,
  predictedJson,
} from './market.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'fx';
const TIME_IN_FORCE = 'gtc';

function parseArgs(argv) {
  const flags = new Set(argv.slice(2));
  return {
    live: flags.has('--live'),
    dryRun: flags.has('--dry-run') || !flags.has('--live'),
    once: flags.has('--once') || process.env.ONCE === '1',
  };
}

function logLine(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function loadState(statePath) {
  if (!existsSync(statePath)) {
    return {
      seq: Math.floor(Date.now() / 1000),
      dayKey: null,
      dayStartEquity: null,
      peakEquity: null,
      lastRebalanceBarTs: 0,
      lastRebalanceAtMs: 0,
      lastInstrumentsAtMs: 0,
      instruments: {},
      fillsAccepted: 0,
      ordersSent: 0,
      lastError: null,
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return {
      seq: Number(parsed.seq) || Math.floor(Date.now() / 1000),
      dayKey: parsed.dayKey ?? null,
      dayStartEquity: Number.isFinite(Number(parsed.dayStartEquity)) ? Number(parsed.dayStartEquity) : null,
      peakEquity: Number.isFinite(Number(parsed.peakEquity)) ? Number(parsed.peakEquity) : null,
      lastRebalanceBarTs: Number(parsed.lastRebalanceBarTs) || 0,
      lastRebalanceAtMs: Number(parsed.lastRebalanceAtMs) || 0,
      lastInstrumentsAtMs: Number(parsed.lastInstrumentsAtMs) || 0,
      instruments: parsed.instruments ?? {},
      fillsAccepted: Number(parsed.fillsAccepted) || 0,
      ordersSent: Number(parsed.ordersSent) || 0,
      lastError: parsed.lastError ?? null,
    };
  } catch (err) {
    logLine(`WARN state unreadable, starting fresh: ${err.message}`);
    return {
      seq: Math.floor(Date.now() / 1000),
      dayKey: null,
      dayStartEquity: null,
      peakEquity: null,
      lastRebalanceBarTs: 0,
      lastRebalanceAtMs: 0,
      lastInstrumentsAtMs: 0,
      instruments: {},
      fillsAccepted: 0,
      ordersSent: 0,
      lastError: null,
    };
  }
}

function saveState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, statePath);
}

async function syncOrderSequence(baseUrl, apiKey, commit8, state) {
  try {
    const page = await predictedJson(baseUrl, apiKey, '/v1/orders?limit=200');
    const prefix = `mf1.${commit8}.`;
    let maxSeq = state.seq;
    for (const o of page.items ?? []) {
      const cid = String(o.client_order_id ?? '');
      if (cid.startsWith(prefix)) {
        const n = Number(cid.slice(prefix.length));
        if (Number.isInteger(n) && n > maxSeq) maxSeq = n;
      }
    }
    state.seq = maxSeq;
    logLine(`Sequence synced: commit8=${commit8} seq=${state.seq}`);
  } catch (err) {
    logLine(`WARN could not sync order sequence: ${err.message}`);
  }
}

async function refreshInstruments(baseUrl, apiKey, state) {
  const now = Date.now();
  if (now - state.lastInstrumentsAtMs < 6 * 3600 * 1000 && Object.keys(state.instruments).length > 0) {
    return;
  }
  const doc = await predictedJson(baseUrl, apiKey, '/v1/instruments?asset_class=fx&limit=100');
  const next = {};
  for (const it of doc.items ?? []) {
    next[it.symbol] = {
      tradable: Boolean(it.tradable),
      close_only: Boolean(it.close_only),
      min_qty: String(it.min_qty ?? '4'),
      qty_increment: String(it.qty_increment ?? '0.00000001'),
      price_increment: String(it.price_increment ?? '0.00001'),
    };
  }
  state.instruments = next;
  state.lastInstrumentsAtMs = now;
  logLine(`Instruments refreshed: ${CORE_SYMBOLS.map((s) => `${s}=${next[s]?.tradable ? 'OK' : 'OFF'}`).join(', ')}`);
}

async function placeAdaptiveOrder(baseUrl, apiKey, commit8, state, order, quote, maxDepthBase) {
  const inst = state.instruments[order.symbol] ?? { min_qty: '4', qty_increment: '0.00000001' };
  const minQty = Number(inst.min_qty ?? '4');
  // Cap order size to 75% of live L1-L5 Kraken depth so we never walk thin books.
  let qtyNum = Math.min(Number(order.qty), Number.isFinite(maxDepthBase) ? maxDepthBase * 0.75 : Number(order.qty));
  if (qtyNum < minQty) {
    logLine(`SKIP ${order.symbol} ${order.side}: depth-capped qty ${qtyNum.toFixed(2)} < min_qty ${minQty}`);
    return false;
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const qtyStr = floorToIncrement(qtyNum, inst.qty_increment ?? '0.00000001');
    if (!(Number(qtyStr) >= minQty)) {
      logLine(`SKIP ${order.symbol} ${order.side}: rounded qty ${qtyStr} < min_qty ${minQty}`);
      return false;
    }
    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    const payload = {
      client_order_id: clientOrderId,
      symbol: order.symbol,
      asset_class: ASSET_CLASS,
      side: order.side,
      type: 'market',
      qty: qtyStr,
      time_in_force: TIME_IN_FORCE,
    };
    try {
      const accepted = await predictedJson(baseUrl, apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      state.ordersSent += 1;
      const filled = Number(accepted?.order?.filled_qty ?? 0);
      if (filled > 0) state.fillsAccepted += 1;
      const status = accepted?.order?.status ?? 'accepted';
      const oid = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
      logLine(`ORDER ${order.side.toUpperCase()} ${qtyStr} ${order.symbol} (~$${(Number(qtyStr) * unitValueUsd(order.symbol, quote.mid)).toFixed(0)}) spr=${quote.spreadBps.toFixed(2)}bps id=${clientOrderId} oid=${oid} status=${status} filled=${filled}`);
      return true;
    } catch (err) {
      if (err.status === 422 && attempt < 4) {
        qtyNum *= 0.5;
        logLine(`RETRY ${order.symbol} 422 liquidity/limit -> halving qty to ${qtyNum.toFixed(2)} (${err.message.slice(0, 120)})`);
        continue;
      }
      logLine(`ERR order refused ${order.symbol} ${order.side} ${qtyStr}: ${err.message}`);
      return false;
    }
  }
  return false;
}

async function runCycle(opts, cfg) {
  const { baseUrl, apiKey, commit8, state, statePath } = opts;
  const now = new Date();
  const marketStatus = isFxOrderWindowOpen(now);

  // Always fetch live Kraken quotes and hourly OHLC for signal visibility.
  const [quotes, ohlc] = await Promise.all([
    fetchKrakenQuotes(CORE_SYMBOLS),
    fetchKrakenHourlyCloses(CORE_SYMBOLS),
  ]);
  const midPrices = {};
  for (const s of CORE_SYMBOLS) {
    if (quotes[s]?.mid > 0) midPrices[s] = quotes[s].mid;
  }

  let equity = 100_000;
  let positionsBySymbol = {};
  let windowFills = state.fillsAccepted;

  if (opts.live) {
    await refreshInstruments(baseUrl, apiKey, state);
    const [account, posList] = await Promise.all([
      predictedJson(baseUrl, apiKey, '/v1/account'),
      predictedJson(baseUrl, apiKey, '/v1/positions'),
    ]);
    equity = Number(account.equity ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error(`Invalid account equity: ${account.equity}`);
    }
    for (const p of posList.items ?? []) {
      positionsBySymbol[p.symbol] = {
        qty: Number(p.qty ?? 0),
        marketValue: Number(p.market_value ?? 0),
      };
    }
    // Check live window fills count via orders endpoint if needed.
    const dayKey = getFxTradingDayKey(now);
    if (state.dayKey !== dayKey || state.dayStartEquity === null) {
      state.dayKey = dayKey;
      state.dayStartEquity = equity;
      logLine(`New FX day ${dayKey}: dayStartEquity=$${equity.toFixed(2)}`);
    }
    if (state.peakEquity === null || equity > state.peakEquity) {
      state.peakEquity = equity;
    }
  } else {
    state.dayKey = getFxTradingDayKey(now);
    state.dayStartEquity = state.dayStartEquity ?? equity;
    state.peakEquity = state.peakEquity ?? equity;
  }

  const dayReturn = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;
  const peakDrawdown = state.peakEquity > 0 ? (state.peakEquity - equity) / state.peakEquity : 0;

  const evalRes = computeTargetPortfolio(ohlc.closes ?? {}, equity, { dayReturn, peakDrawdown }, cfg);
  const latestBarTs = ohlc.timestamps?.length ? ohlc.timestamps[ohlc.timestamps.length - 1] : 0;
  const elapsedHours = (Date.now() - state.lastRebalanceAtMs) / 3_600_000;
  const dueRebalance = state.lastRebalanceAtMs === 0 || elapsedHours >= cfg.rebalanceHours || evalRes.halted;

  // Report compact status line every cycle.
  const qDesc = CORE_SYMBOLS.map((s) => {
    const q = quotes[s];
    const wCur = positionsBySymbol[s] ? (positionsBySymbol[s].qty * unitValueUsd(s, midPrices[s] ?? 1)) / equity : 0;
    const wTgt = evalRes.targets[s] ?? 0;
    return `${s.slice(0, 7)} mid=${q ? q.mid.toFixed(5) : 'NA'} spr=${q ? q.spreadBps.toFixed(2) : 'NA'} w=${wCur.toFixed(2)}->${wTgt.toFixed(2)}`;
  }).join(' | ');
  logLine(
    `CYCLE mode=${opts.live ? 'live' : 'dry'} mkt=${marketStatus.reason} eq=$${equity.toFixed(2)} ` +
    `day=${(dayReturn * 100).toFixed(2)}% pdd=${(peakDrawdown * 100).toFixed(2)}% ` +
    `gross=${evalRes.gross ?? 0} risk=${evalRes.riskScale ?? 0} bar=${latestBarTs} due=${dueRebalance} | ${qDesc}`
  );

  if (!evalRes.ready) {
    logLine(`HOLD: ${evalRes.reason}`);
    if (opts.live) saveState(statePath, state);
    return;
  }

  // Only rebalance when due (or emergency hard brake), unless still building partial slices.
  const needsPartialTopup = CORE_SYMBOLS.some((s) => {
    const q = quotes[s];
    if (!q) return false;
    const curW = ((positionsBySymbol[s]?.qty ?? 0) * unitValueUsd(s, q.mid)) / equity;
    return Math.abs((evalRes.targets[s] ?? 0) - curW) >= cfg.deadbandWeight;
  });

  if (!dueRebalance && !needsPartialTopup) {
    if (opts.live) saveState(statePath, state);
    return;
  }

  if (!dueRebalance && elapsedHours < 0.08 && !evalRes.halted) {
    // Allow 5-minute spacing between multi-slice fill top-ups.
    if (opts.live) saveState(statePath, state);
    return;
  }

  const orderPlan = buildOrderPlan(
    evalRes.targets,
    positionsBySymbol,
    midPrices,
    state.instruments,
    equity,
    cfg,
    Boolean(evalRes.halted),
  );

  // Mid-race minimum-fill safeguard: if past Dec 30 and < 10 fills logged, nudge EUR-USD by a tiny safe rebalance.
  if (
    opts.live &&
    !evalRes.halted &&
    orderPlan.length === 0 &&
    now.toISOString() >= '2026-12-30T12:00:00Z' &&
    windowFills < 10 &&
    marketStatus.open &&
    quotes['EUR-USD.KRAKEN']?.spreadBps <= MAX_SPREAD_BPS['EUR-USD.KRAKEN']
  ) {
    const eurQ = quotes['EUR-USD.KRAKEN'];
    const curQty = positionsBySymbol['EUR-USD.KRAKEN']?.qty ?? 0;
    const side = curQty > 0 ? 'sell' : 'buy';
    orderPlan.push({
      symbol: 'EUR-USD.KRAKEN',
      side,
      qty: '100',
      sliceUsd: 100 * eurQ.mid,
      targetWeight: 0,
      currentWeight: 0,
      deltaWeight: 0,
    });
    logLine('SAFEGUARD: scheduling tiny 100 EUR-USD fill-floor nudge');
  }

  if (!orderPlan.length) {
    if (dueRebalance) {
      state.lastRebalanceBarTs = latestBarTs;
      state.lastRebalanceAtMs = Date.now();
    }
    if (opts.live) saveState(statePath, state);
    return;
  }

  if (!opts.live) {
    for (const o of orderPlan) {
      logLine(`DRY-PLAN ${o.side.toUpperCase()} ${o.qty} ${o.symbol} (~$${o.sliceUsd.toFixed(0)}) w=${o.currentWeight.toFixed(3)}->${o.targetWeight.toFixed(3)}`);
    }
    return;
  }

  if (!marketStatus.open) {
    logLine(`DEFER ${orderPlan.length} order(s): market closed (${marketStatus.reason})`);
    saveState(statePath, state);
    return;
  }

  let submitted = 0;
  for (const order of orderPlan) {
    const quote = quotes[order.symbol];
    const maxSpr = MAX_SPREAD_BPS[order.symbol] ?? 1.5;
    if (!quote || quote.spreadBps > maxSpr) {
      logLine(`SPREAD-GATE skip ${order.symbol}: live=${quote ? quote.spreadBps.toFixed(2) : 'NA'}bps > cap=${maxSpr}bps`);
      continue;
    }
    let depthBase = Infinity;
    try {
      depthBase = await fetchKrakenSideDepthBase(order.symbol, order.side, 5);
    } catch (err) {
      logLine(`WARN depth check failed for ${order.symbol}: ${err.message}`);
    }
    const ok = await placeAdaptiveOrder(baseUrl, apiKey, commit8, state, order, quote, depthBase);
    if (ok) submitted += 1;
  }

  if (submitted > 0 || dueRebalance) {
    state.lastRebalanceBarTs = latestBarTs;
    state.lastRebalanceAtMs = Date.now();
  }
  state.lastError = null;
  saveState(statePath, state);
}

async function main() {
  const args = parseArgs(process.argv);
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').trim();
  const apiKey = (process.env.CT_API_KEY || '').trim();
  const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  const pollSec = Math.max(20, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const statePath = resolve(process.env.STATE_PATH || './crestline_fx_state.json');

  if (args.live) {
    if (!apiKey) throw new Error('CT_API_KEY environment variable is required in --live mode');
    if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex chars in --live mode');
  }

  const state = loadState(statePath);
  if (args.live) {
    await syncOrderSequence(baseUrl, apiKey, commit8, state);
  }

  let stop = false;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      logLine(`Received ${sig}, shutting down cleanly.`);
      stop = true;
    });
  }

  logLine(
    `Crestline FX starting (mode=${args.live ? 'live' : 'dry-run'}, once=${args.once}, ` +
    `symbols=${CORE_SYMBOLS.join(',')}, pollSec=${pollSec}, commit8=${args.live ? commit8 : 'dry-run'})`
  );

  const opts = { baseUrl, apiKey, commit8, live: args.live, state, statePath };
  while (!stop) {
    try {
      await runCycle(opts, DEFAULT_CONFIG);
    } catch (err) {
      state.lastError = `${new Date().toISOString()} ${err.message}`;
      logLine(`ERROR cycle failed: ${err.message}`);
      if (args.live) {
        try { saveState(statePath, state); } catch {}
      }
    }
    if (args.once || stop) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

main().catch((err) => {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
});
