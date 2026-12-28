// Offline deterministic verification & synthetic multi-regime stress backtest for Crestline FX.
// Imports bot/strategy.mjs and bot/market.mjs directly; requires zero network access or secrets.

import assert from 'node:assert/strict';
import {
  CORE_SYMBOLS,
  DEFAULT_CONFIG,
  USD_SIGN,
  buildOrderPlan,
  computeMppm,
  computeTargetPortfolio,
  floorToIncrement,
  unitValueUsd,
} from './strategy.mjs';
import { getFxTradingDayKey, isFxOrderWindowOpen } from './market.mjs';

const HALF_SPREAD_BPS = {
  'EUR-USD.KRAKEN': 0.30, // 2x conservative live Kraken spread stress
  'GBP-USD.KRAKEN': 0.30,
  'USD-CAD.KRAKEN': 0.50,
};

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296 - 0.5;
  };
}

function runSynthetic(name, seed, bars, generator) {
  const rand = lcg(seed);
  const closes = {
    'EUR-USD.KRAKEN': [1.07],
    'GBP-USD.KRAKEN': [1.27],
    'USD-CAD.KRAKEN': [1.43],
  };
  let usdFactor = 0;
  for (let i = 1; i < bars; i += 1) {
    const step = generator(i, rand, usdFactor);
    const usdMove = step.dUsd;
    usdFactor = step.nextUsd ?? (usdFactor + usdMove);
    for (const s of CORE_SYMBOLS) {
      const prev = closes[s][i - 1];
      const baseNoise = rand() * (step.idioVol ?? 0.0009);
      closes[s].push(Math.max(0.25, prev * (1 + USD_SIGN[s] * usdMove + baseNoise)));
    }
  }

  let equity = 100_000;
  let dayStart = equity;
  let peak = equity;
  let maxDd = 0;
  let fills = 0;
  let ruin = 0;
  let halted = false;
  const weights = Object.fromEntries(CORE_SYMBOLS.map((s) => [s, 0]));
  const dailyReturns = [];
  const start = DEFAULT_CONFIG.tsSlow + 5;

  for (let i = start; i < bars; i += 1) {
    let pnl = 0;
    for (const s of CORE_SYMBOLS) {
      const r = closes[s][i] / closes[s][i - 1] - 1;
      pnl += weights[s] * r;
    }
    equity *= 1 + pnl;
    if (equity <= 10_000) ruin += 1;
    if (equity > peak) peak = equity;
    maxDd = Math.max(maxDd, (peak - equity) / peak);

    const dayRet = equity / dayStart - 1;
    if (dayRet <= -DEFAULT_CONFIG.hardDailyBrake) halted = true;
    if ((i - start) % 24 === 23) {
      dailyReturns.push(dayRet);
      dayStart = equity;
      halted = false;
    }
    if (halted) {
      for (const s of CORE_SYMBOLS) {
        if (Math.abs(weights[s]) > 0.001) {
          equity *= 1 - Math.abs(weights[s]) * HALF_SPREAD_BPS[s] / 10_000;
          weights[s] = 0;
          fills += 1;
        }
      }
      continue;
    }
    if ((i - start) % DEFAULT_CONFIG.rebalanceHours === 0) {
      const slice = Object.fromEntries(CORE_SYMBOLS.map((s) => [s, closes[s].slice(0, i + 1)]));
      const res = computeTargetPortfolio(slice, equity, { dayReturn: dayRet, peakDrawdown: (peak - equity) / peak });
      for (const s of CORE_SYMBOLS) {
        const dw = (res.targets[s] ?? 0) - weights[s];
        if (Math.abs(dw) >= DEFAULT_CONFIG.deadbandWeight) {
          equity *= 1 - Math.abs(dw) * HALF_SPREAD_BPS[s] / 10_000;
          weights[s] = res.targets[s] ?? 0;
          fills += 1;
        }
      }
    }
  }
  const mppm10 = computeMppm(dailyReturns);
  const retPct = (equity / 100_000 - 1) * 100;
  console.log(
    `${name.padEnd(28)} ret=${retPct >= 0 ? '+' : ''}${retPct.toFixed(2)}% ` +
    `mppm10=${mppm10.toFixed(3)} maxDD=${(maxDd * 100).toFixed(2)}% fills=${fills} ruin=${ruin}`
  );
  assert.equal(ruin, 0, `${name} suffered ruin`);
  assert.ok(maxDd < 0.10, `${name} exceeded max DD sanity bound: ${maxDd}`);
}

function runUnitChecks() {
  assert.equal(unitValueUsd('EUR-USD.KRAKEN', 1.07), 1.07);
  assert.equal(unitValueUsd('USD-CAD.KRAKEN', 1.43), 1.0);
  assert.equal(floorToIncrement(123.456789129, '0.00000001'), '123.45678912');
  assert.equal(floorToIncrement(1e-9, '0.00000001'), '0');
  assert.equal(floorToIncrement(1234.9, '1'), '1234');

  // Verify NY rollover pause, New Year holiday closure, and deadline cutoff.
  assert.equal(isFxOrderWindowOpen(new Date('2026-12-28T15:00:00Z')).open, true); // Mon 10:00 NY
  assert.equal(isFxOrderWindowOpen(new Date('2026-12-28T21:55:00Z')).reason, 'daily_rollover_pause'); // Mon 16:55 NY
  assert.equal(isFxOrderWindowOpen(new Date('2026-12-28T22:25:00Z')).open, true); // Mon 17:25 NY
  assert.equal(isFxOrderWindowOpen(new Date('2027-01-01T15:00:00Z')).reason, 'new_year_holiday_closure');
  assert.equal(isFxOrderWindowOpen(new Date('2027-01-03T22:30:00Z')).open, true); // Sun 17:30 NY reopen
  assert.equal(isFxOrderWindowOpen(new Date('2027-01-04T21:52:00Z')).reason, 'past_race_cutoff'); // Mon 16:52 NY
  assert.equal(getFxTradingDayKey(new Date('2026-12-28T22:30:00Z')), '2026-12-29');

  // Verify per-order 22% equity cap and close-only handling.
  const plan = buildOrderPlan(
    { 'EUR-USD.KRAKEN': 0.60, 'GBP-USD.KRAKEN': -0.40, 'USD-CAD.KRAKEN': 0.0 },
    { 'EUR-USD.KRAKEN': { qty: 0 }, 'GBP-USD.KRAKEN': { qty: 0 }, 'USD-CAD.KRAKEN': { qty: 5000 } },
    { 'EUR-USD.KRAKEN': 1.07, 'GBP-USD.KRAKEN': 1.27, 'USD-CAD.KRAKEN': 1.43 },
    {
      'EUR-USD.KRAKEN': { tradable: true, close_only: false, min_qty: '4', qty_increment: '0.00000001' },
      'GBP-USD.KRAKEN': { tradable: true, close_only: true, min_qty: '4', qty_increment: '0.00000001' },
      'USD-CAD.KRAKEN': { tradable: true, close_only: false, min_qty: '5', qty_increment: '0.00000001' },
    },
    100_000,
  );
  const eur = plan.find((o) => o.symbol === 'EUR-USD.KRAKEN');
  assert.ok(eur && eur.sliceUsd <= 22_000.01, 'EUR-USD order must respect 22% equity cap');
  assert.equal(plan.find((o) => o.symbol === 'GBP-USD.KRAKEN'), undefined, 'close_only pair must never add short');
  assert.equal(plan.find((o) => o.symbol === 'USD-CAD.KRAKEN')?.side, 'sell', 'USD-CAD must reduce long to zero');
  console.log('Unit checks passed: valuation, decimal floor, NY calendar, holiday/rollover, order caps, close_only.');
}

runUnitChecks();
runSynthetic('SYNTH_MEAN_REVERTING_OU', 101, 720, (_i, r, u) => ({ dUsd: -0.04 * u + r() * 0.0014, idioVol: 0.0010 }));
runSynthetic('SYNTH_STRONG_USD_TREND', 202, 720, (_i, r) => ({ dUsd: -0.00025 + r() * 0.0014, idioVol: 0.0009 }));
runSynthetic('SYNTH_USD_FLASH_CRASH', 303, 720, (i, r) => ({
  dUsd: i === 420 ? -0.045 : (i === 444 ? 0.035 : r() * 0.0014),
  idioVol: 0.0009,
}));
runSynthetic('SYNTH_HIGH_VOL_CHOP', 404, 720, (_i, r, u) => ({ dUsd: -0.08 * u + r() * 0.0032, idioVol: 0.0022 }));
console.log('All offline verification checks completed with 0 ruin.');
