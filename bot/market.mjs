// Market calendar, Kraken public data feed, and predicted.gg REST helpers (Node 22+, stdlib only).

const NY_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const KRAKEN_SYMBOL_TO_QUERY = {
  'EUR-USD.KRAKEN': { query: 'EURUSD', tickerKey: 'EUR/USD', ohlcKey: 'EURUSD' },
  'GBP-USD.KRAKEN': { query: 'GBPUSD', tickerKey: 'GBP/USD', ohlcKey: 'GBPUSD' },
  'USD-CAD.KRAKEN': { query: 'USDCAD', tickerKey: 'USD/CAD', ohlcKey: 'USDCAD' },
};

/** Extract New York wall-clock components safely. */
export function getNyClock(date = new Date()) {
  const parts = {};
  for (const part of NY_FMT.formatToParts(date)) {
    parts[part.type] = part.value;
  }
  const hour = Number(parts.hour === '24' ? '0' : parts.hour);
  const minute = Number(parts.minute);
  const ymd = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    ymd,
    weekday: parts.weekday,
    hour,
    minute,
    minsOfDay: hour * 60 + minute,
  };
}

/**
 * Compute the forex trading-day key (rolls at 17:00 NY time).
 */
export function getFxTradingDayKey(date = new Date()) {
  const ny = getNyClock(date);
  if (ny.minsOfDay >= 17 * 60) {
    const next = new Date(date.getTime() + 8 * 3600 * 1000);
    return getNyClock(next).ymd;
  }
  return ny.ymd;
}

/**
 * Check whether predicted.gg FX market is open for order submission (with 5-min safety buffers).
 * - Daily rollover pause: 16:55 to 17:15 NY (buffered to 16:50..17:20 NY)
 * - New Year + weekend closure: Thu 2026-12-31 16:50 NY -> Sun 2027-01-03 17:20 NY
 * - Regular weekend: Fri 16:50 NY -> Sun 17:20 NY
 * - Race end cutoff: Mon 2027-01-04 16:50 NY (no new orders after race close buffer)
 */
export function isFxOrderWindowOpen(date = new Date()) {
  const ny = getNyClock(date);
  const { ymd, weekday, minsOfDay } = ny;

  // Race deadline (2027-01-04 17:00 NY / 22:00 UTC)
  if (ymd > '2027-01-04' || (ymd === '2027-01-04' && minsOfDay >= 16 * 60 + 50)) {
    return { open: false, reason: 'past_race_cutoff' };
  }
  // New Year's Day holiday closure: Thu 2026-12-31 16:50 NY -> Sun 2027-01-03 17:20 NY
  if (
    (ymd === '2026-12-31' && minsOfDay >= 16 * 60 + 50) ||
    ymd === '2027-01-01' ||
    ymd === '2027-01-02' ||
    (ymd === '2027-01-03' && minsOfDay < 17 * 60 + 20)
  ) {
    return { open: false, reason: 'new_year_holiday_closure' };
  }
  // Regular weekend closure
  if (
    (weekday === 'Fri' && minsOfDay >= 16 * 60 + 50) ||
    weekday === 'Sat' ||
    (weekday === 'Sun' && minsOfDay < 17 * 60 + 20)
  ) {
    return { open: false, reason: 'weekend_closure' };
  }
  // Daily rollover pause (buffered 16:50..17:20 NY)
  if (minsOfDay >= 16 * 60 + 50 && minsOfDay < 17 * 60 + 20) {
    return { open: false, reason: 'daily_rollover_pause' };
  }
  return { open: true, reason: 'open' };
}

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  return JSON.parse(text);
}

/** Authenticated JSON request to predicted.gg (never logs API key). */
export async function predictedJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  return fetchJson(url, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  }, 30_000);
}

/** Live Kraken Ticker with bid, ask, mid, spreadBps, and touch sizes. */
export async function fetchKrakenQuotes(symbols) {
  const queryPairs = symbols.map((s) => KRAKEN_SYMBOL_TO_QUERY[s]?.query).filter(Boolean);
  const out = {};
  if (!queryPairs.length) return out;
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${queryPairs.join(',')}`, {}, 15_000);
  if (!doc.result) throw new Error(`Kraken Ticker error: ${(doc.error ?? []).join(', ') || 'missing result'}`);
  for (const s of symbols) {
    const meta = KRAKEN_SYMBOL_TO_QUERY[s];
    if (!meta) continue;
    const tk = doc.result[meta.tickerKey];
    const ask = Number(tk?.a?.[0]);
    const bid = Number(tk?.b?.[0]);
    const askSize = Number(tk?.a?.[2] ?? 0);
    const bidSize = Number(tk?.b?.[2] ?? 0);
    if (ask > 0 && bid > 0 && ask >= bid) {
      const mid = 0.5 * (ask + bid);
      const spreadBps = ((ask - bid) / mid) * 10_000;
      out[s] = { bid, ask, mid, spreadBps, bidSize, askSize };
    }
  }
  return out;
}

/** Fetch top-N L2 book USD liquidity on the active side to cap market-order walking. */
export async function fetchKrakenSideDepthBase(symbol, side, levels = 5) {
  const meta = KRAKEN_SYMBOL_TO_QUERY[symbol];
  if (!meta) return Infinity;
  const doc = await fetchJson(`https://api.kraken.com/0/public/Depth?pair=${meta.query}&count=${levels}`, {}, 12_000);
  const result = doc?.result;
  if (!result) return Infinity;
  const key = Object.keys(result)[0];
  const book = side === 'buy' ? result[key]?.asks : result[key]?.bids;
  if (!Array.isArray(book)) return Infinity;
  let total = 0;
  for (const row of book) {
    const sz = Number(row?.[1] ?? 0);
    if (Number.isFinite(sz) && sz > 0) total += sz;
  }
  return total;
}

/**
 * Fetch aligned hourly OHLC close series (up to 720 bars = 30 days) directly from Kraken.
 * Excludes the still-forming final bar so signals only evaluate completed hourly closes.
 */
export async function fetchKrakenHourlyCloses(symbols) {
  const rawMaps = {};
  for (const s of symbols) {
    const meta = KRAKEN_SYMBOL_TO_QUERY[s];
    if (!meta) continue;
    const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${meta.query}&interval=60`, {}, 15_000);
    const key = Object.keys(doc?.result ?? {}).find((k) => k !== 'last');
    const rows = key ? doc.result[key] : [];
    const map = new Map();
    // Drop the last in-progress bar so closes are completed candles.
    for (let i = 0; i < Math.max(0, rows.length - 1); i += 1) {
      const ts = Number(rows[i][0]);
      const close = Number(rows[i][4]);
      if (Number.isFinite(ts) && Number.isFinite(close) && close > 0) {
        map.set(ts, close);
      }
    }
    rawMaps[s] = map;
  }

  const present = symbols.filter((s) => rawMaps[s]?.size > 0);
  if (!present.length) return {};
  const commonTs = [...rawMaps[present[0]].keys()]
    .filter((t) => present.every((s) => rawMaps[s].has(t)))
    .sort((a, b) => a - b);

  const aligned = Object.fromEntries(present.map((s) => [s, []]));
  for (const t of commonTs) {
    for (const s of present) aligned[s].push(rawMaps[s].get(t));
  }
  return { timestamps: commonTs, closes: aligned };
}
