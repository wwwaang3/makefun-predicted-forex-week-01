// Pure deterministic FX strategy, sizing, and risk engine for Crestline FX.
// Zero I/O: imported identically by bot/runner.mjs (live) and bot/backtest.mjs (offline verification).

export const CORE_SYMBOLS = [
  'EUR-USD.KRAKEN',
  'GBP-USD.KRAKEN',
  'USD-CAD.KRAKEN',
];

// Sign that maps each pair's return into "XXX vs USD" space (positive = foreign currency stronger vs USD).
export const USD_SIGN = {
  'EUR-USD.KRAKEN': 1,
  'GBP-USD.KRAKEN': 1,
  'USD-CAD.KRAKEN': -1,
};

// Strict live full-spread caps (bps). Orders are skipped if live venue spread exceeds these caps.
export const MAX_SPREAD_BPS = {
  'EUR-USD.KRAKEN': 1.2,
  'GBP-USD.KRAKEN': 1.5,
  'USD-CAD.KRAKEN': 2.2,
};

export const DEFAULT_CONFIG = {
  xsLookbacks: [20, 32],
  tsFast: 48,
  tsSlow: 240,
  volLookback: 96,
  xsWeight: 0.70,
  tsWeight: 0.30,
  targetDailyVol: 0.0052,
  maxGross: 1.50,
  maxPairWeight: 0.72,
  maxOrderEquityFrac: 0.22,
  deadbandWeight: 0.09,
  rebalanceHours: 8,
  softDailyBrake: 0.009,
  hardDailyBrake: 0.018,
  softPeakDdBrake: 0.040,
  dailyVolFloor: 0.0018,
  hourlyVolFloor: 0.00025,
};

/** USD notional value of 1 unit of base currency. */
export function unitValueUsd(symbol, price) {
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid price for ${symbol}: ${price}`);
  }
  const basePair = symbol.split('.')[0];
  const [base, quote] = basePair.split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1.0;
  throw new Error(`Unsupported FX pair without USD leg: ${symbol}`);
}

/** Decimal-safe floor to a venue increment string without scientific notation. */
export function floorToIncrement(qty, increment = '0.00000001') {
  const incStr = String(increment);
  const incNum = Number(incStr);
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(incNum) || incNum <= 0) {
    return '0';
  }
  const dotIdx = incStr.indexOf('.');
  const decimals = dotIdx >= 0 ? incStr.length - dotIdx - 1 : 0;
  const steps = Math.floor(qty / incNum + 1e-12);
  if (steps <= 0) return '0';
  const val = steps * incNum;
  return val.toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

/** Format USD notional safely as fixed 2-decimal string. */
export function formatUsd(amount) {
  if (!Number.isFinite(amount) || amount <= 0) return '0.00';
  return (Math.floor(amount * 100 + 1e-9) / 100).toFixed(2);
}

/** Compute mean of slice [end - len, end). */
function sliceMean(arr, len) {
  const start = arr.length - len;
  let sum = 0;
  for (let i = start; i < arr.length; i += 1) sum += arr[i];
  return sum / len;
}

/** Compute RMS hourly log return volatility over last `len` return steps. */
export function computeHourlyVol(closes, len, floorVol = DEFAULT_CONFIG.hourlyVolFloor) {
  if (closes.length < len + 1) return Math.max(floorVol, 0.0006);
  const start = closes.length - len;
  let sumSq = 0;
  let count = 0;
  for (let i = start; i < closes.length; i += 1) {
    const prev = closes[i - 1];
    const cur = closes[i];
    if (prev > 0 && cur > 0) {
      const r = Math.log(cur / prev);
      if (Math.abs(r) < 0.05) {
        sumSq += r * r;
        count += 1;
      }
    }
  }
  if (count < 8) return Math.max(floorVol, 0.0006);
  return Math.max(floorVol, Math.sqrt(sumSq / count));
}

/**
 * Compute target signed portfolio weights (notional / equity) from aligned hourly closes.
 * Positive weight = long base currency; negative weight = short base currency.
 */
export function computeTargetPortfolio(closesBySymbol, equity, riskCtx = {}, cfg = DEFAULT_CONFIG) {
  const symbols = CORE_SYMBOLS.filter((s) => Array.isArray(closesBySymbol[s]) && closesBySymbol[s].length >= cfg.tsSlow + 2);
  if (symbols.length < 2 || !Number.isFinite(equity) || equity <= 0) {
    return {
      ready: false,
      reason: `Need >= 2 symbols with >= ${cfg.tsSlow + 2} hourly bars (have ${symbols.length})`,
      targets: Object.fromEntries(CORE_SYMBOLS.map((s) => [s, 0])),
      diagnostics: {},
    };
  }

  const dayReturn = Number.isFinite(riskCtx.dayReturn) ? riskCtx.dayReturn : 0;
  const peakDrawdown = Number.isFinite(riskCtx.peakDrawdown) ? riskCtx.peakDrawdown : 0;
  if (dayReturn <= -cfg.hardDailyBrake) {
    return {
      ready: true,
      halted: true,
      reason: `Hard daily drawdown brake triggered (${(dayReturn * 100).toFixed(2)}%)`,
      targets: Object.fromEntries(CORE_SYMBOLS.map((s) => [s, 0])),
      diagnostics: { dayReturn, peakDrawdown, riskScale: 0 },
    };
  }

  // Sleeve 1: Multi-horizon cross-sectional dollar-neutral mean reversion
  const sXs = Object.fromEntries(symbols.map((s) => [s, 0]));
  const hourlyVol = {};
  for (const s of symbols) {
    hourlyVol[s] = computeHourlyVol(closesBySymbol[s], cfg.volLookback, cfg.hourlyVolFloor);
  }
  for (const lb of cfg.xsLookbacks) {
    const zMap = {};
    let zSum = 0;
    for (const s of symbols) {
      const arr = closesBySymbol[s];
      const ret = Math.log(arr[arr.length - 1] / arr[arr.length - 1 - lb]);
      const denom = Math.max(0.0008, hourlyVol[s] * Math.sqrt(lb));
      const z = (USD_SIGN[s] ?? 1) * (ret / denom);
      zMap[s] = z;
      zSum += z;
    }
    const zMean = zSum / symbols.length;
    for (const s of symbols) {
      sXs[s] += (-Math.tanh((zMap[s] - zMean) * 0.9) * (USD_SIGN[s] ?? 1)) / cfg.xsLookbacks.length;
    }
  }

  // Sleeve 2: Slow volatility-normalized time-series momentum
  const sTs = {};
  const rawTargets = {};
  const dailyVol = {};
  let varProxy = 0;

  for (const s of symbols) {
    const arr = closesBySymbol[s];
    const fast = sliceMean(arr, cfg.tsFast);
    const slow = sliceMean(arr, cfg.tsSlow);
    const diff = (fast - slow) / slow;
    const momDenom = Math.max(0.0012, hourlyVol[s] * Math.sqrt(cfg.tsFast));
    sTs[s] = Math.tanh((diff / momDenom) * 0.85);

    const blendedSignal = cfg.xsWeight * sXs[s] + cfg.tsWeight * sTs[s];
    const dv = Math.max(cfg.dailyVolFloor, hourlyVol[s] * Math.sqrt(24));
    dailyVol[s] = dv;
    rawTargets[s] = blendedSignal / dv;
    varProxy += (rawTargets[s] * dv) ** 2;
  }

  let riskScale = 1.0;
  if (dayReturn <= -cfg.softDailyBrake) riskScale *= 0.45;
  if (peakDrawdown >= cfg.softPeakDdBrake) riskScale *= 0.50;

  const volScale = (cfg.targetDailyVol * riskScale) / Math.max(1e-9, Math.sqrt(varProxy));
  const targets = Object.fromEntries(CORE_SYMBOLS.map((s) => [s, 0]));
  let gross = 0;
  for (const s of symbols) {
    const capped = Math.max(-cfg.maxPairWeight, Math.min(cfg.maxPairWeight, rawTargets[s] * volScale));
    targets[s] = capped;
    gross += Math.abs(capped);
  }
  if (gross > cfg.maxGross) {
    const scale = cfg.maxGross / gross;
    for (const s of symbols) targets[s] *= scale;
    gross = cfg.maxGross;
  }

  const diagnostics = {};
  for (const s of symbols) {
    diagnostics[s] = {
      xs: Number(sXs[s].toFixed(4)),
      ts: Number(sTs[s].toFixed(4)),
      dailyVolBps: Number((dailyVol[s] * 10000).toFixed(1)),
      targetWeight: Number(targets[s].toFixed(4)),
    };
  }
  return {
    ready: true,
    halted: false,
    reason: 'ok',
    targets,
    diagnostics,
    gross: Number(gross.toFixed(4)),
    riskScale,
  };
}

/**
 * Compute annualized MPPM(gamma) matching the competition scorer specification.
 */
export function computeMppm(dailyReturns, rfDay = 0.000165, gamma = 10) {
  if (!dailyReturns.length) return -100;
  let sum = 0;
  for (const r of dailyReturns) {
    if (!Number.isFinite(r) || 1 + r <= 0) return -100;
    sum += ((1 + r) / (1 + rfDay)) ** (1 - gamma);
  }
  const avg = sum / dailyReturns.length;
  if (!Number.isFinite(avg) || avg <= 0) return -100;
  return Math.max(-100, (260 / (1 - gamma)) * Math.log(avg));
}

/**
 * Build signed rebalance delta plan respecting deadband, close-only status, and per-order equity cap.
 * Returns array of { symbol, side, deltaUsd, targetQtyAbs, closeWhole, minQty, qtyIncrement }.
 */
export function buildOrderPlan(targets, positionsBySymbol, pricesBySymbol, instrumentsBySymbol, equity, cfg = DEFAULT_CONFIG, forceFlatten = false) {
  const plan = [];
  for (const symbol of CORE_SYMBOLS) {
    const price = pricesBySymbol[symbol];
    if (!Number.isFinite(price) || price <= 0) continue;
    const pos = positionsBySymbol[symbol] ?? { qty: 0 };
    const inst = instrumentsBySymbol[symbol] ?? { tradable: true, close_only: false, min_qty: '4', qty_increment: '0.00000001' };
    const unitUsd = unitValueUsd(symbol, price);
    const currentUsd = pos.qty * unitUsd;
    const rawTargetW = forceFlatten ? 0 : (targets[symbol] ?? 0);
    const targetUsd = rawTargetW * equity;
    const deltaUsd = targetUsd - currentUsd;

    const absDeltaW = Math.abs(deltaUsd) / equity;
    const isClosingAll = Math.abs(targetUsd) < 1e-6 && Math.abs(pos.qty) > 0;
    if (!forceFlatten && !isClosingAll && absDeltaW < cfg.deadbandWeight) continue;
    if (isClosingAll && Math.abs(currentUsd) < 10) continue;

    // Never add to or flip past zero on a close_only / non-tradable pair.
    const reducesExisting = (pos.qty > 0 && deltaUsd < 0) || (pos.qty < 0 && deltaUsd > 0);
    const closeOnlyMode = !inst.tradable || inst.close_only;
    if (closeOnlyMode && !reducesExisting) continue;

    const side = deltaUsd > 0 ? 'buy' : 'sell';
    const maxSliceUsd = equity * cfg.maxOrderEquityFrac;
    const effectiveDeltaUsd = closeOnlyMode ? Math.min(Math.abs(deltaUsd), Math.abs(currentUsd)) : Math.abs(deltaUsd);
    const sliceUsd = isClosingAll && Math.abs(currentUsd) <= maxSliceUsd * 1.1
      ? Math.abs(currentUsd)
      : Math.min(effectiveDeltaUsd, maxSliceUsd);

    const qtyNum = sliceUsd / unitUsd;
    const minQty = Number(inst.min_qty ?? '4');
    if (qtyNum < minQty) continue;

    const qtyText = floorToIncrement(qtyNum, inst.qty_increment ?? '0.00000001');
    if (!(Number(qtyText) >= minQty)) continue;

    plan.push({
      symbol,
      side,
      qty: qtyText,
      sliceUsd,
      targetWeight: rawTargetW,
      currentWeight: currentUsd / equity,
      deltaWeight: deltaUsd / equity,
    });
  }
  // Execute risk-reducing orders before risk-increasing orders to keep margin clean.
  plan.sort((a, b) => Math.abs(b.currentWeight) - Math.abs(a.currentWeight));
  return plan;
}
