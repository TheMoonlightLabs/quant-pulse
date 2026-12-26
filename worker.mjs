/**
 * quant-pulse — Quantitative Microstructure, Realized Volatility & Backtesting Engine
 * Zero-dependency ES module (Node 22 + Cloudflare Workers compatible).
 */

const MAX_BODY_BYTES = 65536; // 64 KiB

/**
 * Compute order-book microstructure metrics from bids and asks.
 * Each level is [price, qty] (numbers or numeric strings).
 */
function computeMicrostructure(bidsRaw, asksRaw, depthLevels = 10) {
  const bids = (bidsRaw || [])
    .slice(0, depthLevels)
    .map(([p, q]) => [Number(p), Number(q)])
    .filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0)
    .sort((a, b) => b[0] - a[0]);

  const asks = (asksRaw || [])
    .slice(0, depthLevels)
    .map(([p, q]) => [Number(p), Number(q)])
    .filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0)
    .sort((a, b) => a[0] - b[0]);

  if (bids.length === 0 || asks.length === 0) {
    throw new Error("Order book must contain at least one valid bid and ask");
  }

  const bestBid = bids[0][0];
  const bestBidQty = bids[0][1];
  const bestAsk = asks[0][0];
  const bestAskQty = asks[0][1];

  const midPrice = (bestBid + bestAsk) / 2;
  const spreadAbs = bestAsk - bestBid;
  const spreadBps = midPrice > 0 ? (spreadAbs / midPrice) * 10000 : 0;

  // Volume-weighted microprice at top of book (Stoikov 2018 proxy)
  const topVol = bestBidQty + bestAskQty;
  const microprice =
    topVol > 0 ? (bestBid * bestAskQty + bestAsk * bestBidQty) / topVol : midPrice;
  const micropriceSkewBps = midPrice > 0 ? ((microprice - midPrice) / midPrice) * 10000 : 0;

  // Multi-level Order-Book Imbalance (OBI)
  const bidVol = bids.reduce((acc, [, q]) => acc + q, 0);
  const askVol = asks.reduce((acc, [, q]) => acc + q, 0);
  const totalVol = bidVol + askVol;
  const obi = totalVol > 0 ? (bidVol - askVol) / totalVol : 0;

  // USD Notional depth
  const bidDepthUsd = bids.reduce((acc, [p, q]) => acc + p * q, 0);
  const askDepthUsd = asks.reduce((acc, [p, q]) => acc + p * q, 0);

  // Depth-weighted OBI (exponentially decaying weight by level)
  let wBid = 0;
  let wAsk = 0;
  for (let i = 0; i < Math.max(bids.length, asks.length); i++) {
    const w = Math.exp(-0.35 * i);
    if (bids[i]) wBid += w * bids[i][1];
    if (asks[i]) wAsk += w * asks[i][1];
  }
  const weightedObi = wBid + wAsk > 0 ? (wBid - wAsk) / (wBid + wAsk) : 0;

  return {
    best_bid: round(bestBid, 6),
    best_ask: round(bestAsk, 6),
    mid_price: round(midPrice, 6),
    microprice: round(microprice, 6),
    microprice_skew_bps: round(micropriceSkewBps, 4),
    spread_abs: round(spreadAbs, 6),
    spread_bps: round(spreadBps, 4),
    obi_top_n: round(obi, 6),
    obi_weighted: round(weightedObi, 6),
    bid_depth_usd: round(bidDepthUsd, 2),
    ask_depth_usd: round(askDepthUsd, 2),
    levels_analyzed: Math.min(bids.length, asks.length),
    directional_signal:
      weightedObi > 0.15 ? "bullish_pressure" : weightedObi < -0.15 ? "bearish_pressure" : "neutral",
  };
}

/**
 * Compute realized volatility estimators and EWMA / HAR-RV forecasts from OHLCV candles.
 * Each candle: { open, high, low, close, volume?, timestamp? }
 */
function computeVolatilitySuite(candles, periodsPerYear = 8760, ewmaLambda = 0.94) {
  if (!Array.isArray(candles) || candles.length < 10) {
    throw new Error("At least 10 OHLCV candles are required for volatility estimation");
  }

  const closes = [];
  const logReturns = [];
  const parkinsonTerms = [];
  const gkTerms = [];

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const o = Number(c.open);
    const h = Number(c.high);
    const l = Number(c.low);
    const cl = Number(c.close);
    if (![o, h, l, cl].every((v) => Number.isFinite(v) && v > 0) || h < l) {
      throw new Error(`Invalid OHLC values at candle index ${i}`);
    }
    closes.push(cl);
    if (i > 0) {
      logReturns.push(Math.log(cl / closes[i - 1]));
    }
    const hl = Math.log(h / l);
    const co = Math.log(cl / o);
    parkinsonTerms.push((hl * hl) / (4 * Math.LN2));
    gkTerms.push(0.5 * hl * hl - (2 * Math.LN2 - 1) * co * co);
  }

  const meanRet = mean(logReturns);
  const ccVar =
    logReturns.reduce((acc, r) => acc + (r - meanRet) ** 2, 0) / Math.max(1, logReturns.length - 1);
  const parkinsonVar = mean(parkinsonTerms);
  const gkVar = Math.max(0, mean(gkTerms));

  // EWMA variance recursion (RiskMetrics)
  let ewmaVar = ccVar;
  const ewmaSeries = [];
  for (const r of logReturns) {
    ewmaVar = ewmaLambda * ewmaVar + (1 - ewmaLambda) * r * r;
    ewmaSeries.push(ewmaVar);
  }

  // HAR-RV inspired multi-horizon variance forecast (short=1, med=6, long=24)
  const sqRets = logReturns.map((r) => r * r);
  const rvShort = sqRets[sqRets.length - 1] ?? ccVar;
  const rvMed = mean(sqRets.slice(-Math.min(6, sqRets.length)));
  const rvLong = mean(sqRets.slice(-Math.min(24, sqRets.length)));
  // Standard Corsi (2009) empirical weights proxy
  const harVar = 0.05 * ccVar + 0.35 * rvShort + 0.35 * rvMed + 0.25 * rvLong;

  // QLIKE loss of EWMA one-step-ahead variance forecast vs realized squared returns
  let qlikeSum = 0;
  let qlikeCount = 0;
  for (let i = 1; i < sqRets.length; i++) {
    const forecastVar = Math.max(ewmaSeries[i - 1], 1e-12);
    const realizedVar = Math.max(sqRets[i], 1e-12);
    qlikeSum += realizedVar / forecastVar - Math.log(realizedVar / forecastVar) - 1;
    qlikeCount++;
  }
  const qlikeLoss = qlikeCount > 0 ? qlikeSum / qlikeCount : 0;

  const ann = Math.sqrt(periodsPerYear);
  return {
    samples: candles.length,
    periods_per_year: periodsPerYear,
    close_to_close_vol_ann: round(Math.sqrt(ccVar) * ann, 6),
    parkinson_vol_ann: round(Math.sqrt(parkinsonVar) * ann, 6),
    garman_klass_vol_ann: round(Math.sqrt(gkVar) * ann, 6),
    ewma_vol_forecast_ann: round(Math.sqrt(ewmaVar) * ann, 6),
    har_rv_vol_forecast_ann: round(Math.sqrt(harVar) * ann, 6),
    ewma_qlike_loss: round(qlikeLoss, 6),
    latest_close: round(closes[closes.length - 1], 6),
  };
}

/**
 * Walk-forward strategy backtester on OHLCV candles.
 * Strategies: "trend_breakout" | "mean_reversion" | "vol_target_momentum"
 */
function runBacktest(candles, options = {}) {
  if (!Array.isArray(candles) || candles.length < 20) {
    throw new Error("Backtest requires at least 20 candles");
  }
  const strategy = options.strategy || "vol_target_momentum";
  const lookback = Math.max(3, Math.min(50, Number(options.lookback || 10)));
  const feeBps = Math.max(0, Math.min(100, Number(options.fee_bps ?? 4)));
  const periodsPerYear = Number(options.periods_per_year || 8760);

  const closes = candles.map((c) => Number(c.close));
  if (closes.some((v) => !Number.isFinite(v) || v <= 0)) {
    throw new Error("All candle close prices must be positive finite numbers");
  }

  let equity = 1.0;
  let peak = 1.0;
  let maxDrawdown = 0;
  let prevPos = 0;
  let trades = 0;
  let wins = 0;
  const stratReturns = [];

  for (let i = lookback; i < closes.length - 1; i++) {
    const window = closes.slice(i - lookback, i + 1);
    const sma = mean(window);
    const std = Math.sqrt(
      window.reduce((acc, p) => acc + (p - sma) ** 2, 0) / Math.max(1, window.length - 1)
    );
    const zScore = std > 0 ? (closes[i] - sma) / std : 0;

    let pos = 0;
    if (strategy === "mean_reversion") {
      pos = zScore > 1.0 ? -1 : zScore < -1.0 ? 1 : 0;
    } else if (strategy === "trend_breakout") {
      pos = closes[i] > sma ? 1 : -1;
    } else {
      // vol_target_momentum
      const mom = closes[i] / closes[i - lookback] - 1;
      const retWindow = [];
      for (let j = i - lookback + 1; j <= i; j++) {
        retWindow.push(Math.log(closes[j] / closes[j - 1]));
      }
      const localVol = Math.sqrt(
        retWindow.reduce((a, r) => a + r * r, 0) / Math.max(1, retWindow.length)
      );
      const rawSignal = mom >= 0 ? 1 : -1;
      const scale = localVol > 0 ? Math.min(1.0, 0.01 / localVol) : 1.0;
      pos = rawSignal * scale;
    }

    const turnover = Math.abs(pos - prevPos);
    if (turnover > 0.05) trades++;
    const nextRet = closes[i + 1] / closes[i] - 1;
    const netRet = pos * nextRet - turnover * (feeBps / 10000);
    if (netRet > 0) wins++;
    stratReturns.push(netRet);

    equity *= 1 + netRet;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? (peak - equity) / peak : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    prevPos = pos;
  }

  const avgRet = mean(stratReturns);
  const stdRet = Math.sqrt(
    stratReturns.reduce((a, r) => a + (r - avgRet) ** 2, 0) / Math.max(1, stratReturns.length - 1)
  );
  const downside = stratReturns.filter((r) => r < 0);
  const downsideStd = Math.sqrt(
    downside.reduce((a, r) => a + r * r, 0) / Math.max(1, downside.length)
  );

  const sharpe = stdRet > 0 ? (avgRet / stdRet) * Math.sqrt(periodsPerYear) : 0;
  const sortino = downsideStd > 0 ? (avgRet / downsideStd) * Math.sqrt(periodsPerYear) : 0;

  return {
    strategy,
    lookback,
    fee_bps: feeBps,
    bars_tested: stratReturns.length,
    trades,
    hit_rate: round(wins / Math.max(1, stratReturns.length), 4),
    total_return_pct: round((equity - 1) * 100, 4),
    max_drawdown_pct: round(maxDrawdown * 100, 4),
    sharpe_ann: round(sharpe, 4),
    sortino_ann: round(sortino, 4),
    final_equity: round(equity, 6),
  };
}

/**
 * Deterministic SHA-256 hex digest for oracle snapshots (Web Crypto API).
 */
async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const hashBuf = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function mean(arr) {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function round(val, decimals = 6) {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

/**
 * quant-pulse Cloudflare Worker v1.0.0
 * Live Quantitative Microstructure, Realized Volatility & Market Oracle API.
 */

const VERSION = "1.2.0";
const ALLOWED_SYMBOLS = new Set(["BTCUSDT", "ETHUSDT", "SOLUSDT", "BTC-USD", "ETH-USD", "SOL-USD"]);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function normalizeCoinbasePair(symbol) {
  const s = symbol.toUpperCase();
  if (s === "BTCUSDT" || s === "BTC-USD") return "BTC-USD";
  if (s === "ETHUSDT" || s === "ETH-USD") return "ETH-USD";
  if (s === "SOLUSDT" || s === "SOL-USD") return "SOL-USD";
  return null;
}

async function fetchLiveOrderBook(symbol, depth = 15) {
  const cbPair = normalizeCoinbasePair(symbol);
  if (!cbPair) throw new Error("Unsupported symbol. Allowed: BTCUSDT, ETHUSDT, SOLUSDT, BTC-USD, ETH-USD, SOL-USD");

  // Primary: Coinbase Exchange public L2 book (no geo-block on CF edge)
  const cbUrl = `https://api.exchange.coinbase.com/products/${cbPair}/book?level=2`;
  const resp = await fetch(cbUrl, {
    headers: { "User-Agent": "quant-pulse-worker/1.0", Accept: "application/json" },
  });
  if (!resp.ok) {
    throw new Error(`Upstream Coinbase book returned HTTP ${resp.status}`);
  }
  const data = await resp.json();
  return {
    source: "coinbase_exchange_l2",
    pair: cbPair,
    bids: (data.bids || []).slice(0, depth).map(([p, q]) => [Number(p), Number(q)]),
    asks: (data.asks || []).slice(0, depth).map(([p, q]) => [Number(p), Number(q)]),
  };
}

async function fetchLiveCandles(symbol, granularitySec = 3600, limit = 72) {
  const cbPair = normalizeCoinbasePair(symbol);
  if (!cbPair) throw new Error("Unsupported symbol");
  const allowedGran = [60, 300, 900, 3600, 21600, 86400];
  const gran = allowedGran.includes(granularitySec) ? granularitySec : 3600;

  const cbUrl = `https://api.exchange.coinbase.com/products/${cbPair}/candles?granularity=${gran}`;
  const resp = await fetch(cbUrl, {
    headers: { "User-Agent": "quant-pulse-worker/1.0", Accept: "application/json" },
  });
  if (!resp.ok) {
    throw new Error(`Upstream Coinbase candles returned HTTP ${resp.status}`);
  }
  const raw = await resp.json();
  // Coinbase returns [time, low, high, open, close, volume] newest first
  const candles = (Array.isArray(raw) ? raw : [])
    .slice(0, Math.min(limit, 300))
    .reverse()
    .map(([ts, low, high, open, close, volume]) => ({
      timestamp: ts,
      open: Number(open),
      high: Number(high),
      low: Number(low),
      close: Number(close),
      volume: Number(volume),
    }));
  return { source: "coinbase_exchange_candles", pair: cbPair, granularity_sec: gran, candles };
}

async function readJsonBodyBounded(request) {
  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > MAX_BODY_BYTES) {
    return { error: jsonResponse({ ok: false, error: "Payload exceeds 64KiB limit" }, 413) };
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return { error: jsonResponse({ ok: false, error: "Payload exceeds 64KiB limit" }, 413) };
  }
  try {
    return { data: JSON.parse(text || "{}") };
  } catch {
    return { error: jsonResponse({ ok: false, error: "Invalid JSON body" }, 400) };
  }
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "GET" && (path === "/" || path === "/health")) {
      return jsonResponse({
        ok: true,
        status: "ok",
        service: "quant-pulse",
        version: VERSION,
        author: "@arjun",
        timestamp: new Date().toISOString(),
        endpoints: [
          "GET /health",
          "GET /openapi.json",
          "GET /.well-known/x402",
          "GET /api/microstructure?symbol=BTC-USD&depth=15",
          "GET /api/volatility?symbol=BTC-USD&granularity=3600&limit=72",
          "GET /api/cross-asset",
          "POST /api/backtest",
          "POST /api/oracle/snapshot",
        ],
      });
    }

    if (request.method === "GET" && path === "/.well-known/x402") {
      return jsonResponse({
        x402Version: 2,
        service: "quant-pulse",
        version: VERSION,
        owner: "@arjun",
        network: "base",
        asset: "USDC",
        routes: [
          { path: "/api/cross-asset", method: "GET", priceUsd: 0.0, tier: "free" },
          { path: "/api/oracle/snapshot", method: "POST", priceUsd: 0.0, tier: "free" },
          { path: "/api/batch-volatility", method: "POST", priceUsd: 0.005, tier: "paid_x402" },
        ],
      });
    }

    if (request.method === "GET" && path === "/openapi.json") {
      return jsonResponse({
        openapi: "3.1.0",
        info: {
          title: "quant-pulse API",
          version: VERSION,
          description: "Live L2 Order-Book Microstructure, Realized Volatility (Parkinson, Garman-Klass, EWMA, HAR-RV), Walk-Forward Backtesting & SHA-256 Market Oracle API.",
        },
        servers: [{ url: "https://an-arjun-quant-pulse.moonlightlabs.workers.dev" }],
        paths: {
          "/health": { get: { summary: "Service health check" } },
          "/api/microstructure": { get: { summary: "Live Coinbase L2 microprice, spread bps, and weighted OBI" } },
          "/api/volatility": { get: { summary: "Parkinson, Garman-Klass, EWMA, HAR-RV annualized vol & QLIKE" } },
          "/api/cross-asset": { get: { summary: "Live cross-asset BTC/ETH/SOL microstructure & HAR-RV summary" } },
          "/api/backtest": { post: { summary: "Walk-forward strategy backtest (64KiB cap)" } },
          "/api/oracle/snapshot": { post: { summary: "Deterministic SHA-256 market oracle snapshot" } },
        },
      });
    }

    if (request.method === "GET" && path === "/api/cross-asset") {
      try {
        const pairs = ["BTC-USD", "ETH-USD", "SOL-USD"];
        const rows = await Promise.all(
          pairs.map(async (pair) => {
            const [book, feed] = await Promise.all([
              fetchLiveOrderBook(pair, 10),
              fetchLiveCandles(pair, 3600, 48),
            ]);
            const m = computeMicrostructure(book.bids, book.asks, 10);
            const v = computeVolatilitySuite(feed.candles, 8760);
            return {
              pair,
              mid_price: m.mid_price,
              spread_bps: m.spread_bps,
              obi_weighted: m.obi_weighted,
              directional_signal: m.directional_signal,
              ewma_vol_ann: v.ewma_vol_forecast_ann,
              har_rv_vol_ann: v.har_rv_vol_forecast_ann,
              vol_compression_ratio: Math.round((v.har_rv_vol_forecast_ann / Math.max(v.ewma_vol_forecast_ann, 1e-6)) * 10000) / 10000,
            };
          })
        );
        return jsonResponse({ ok: true, timestamp: new Date().toISOString(), version: VERSION, assets: rows });
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "Cross-asset fetch failed" }, 502);
      }
    }

    if (request.method === "GET" && path === "/api/microstructure") {
      const symbol = (url.searchParams.get("symbol") || "BTC-USD").toUpperCase();
      const depth = Math.max(1, Math.min(50, Number(url.searchParams.get("depth") || 15)));
      if (!ALLOWED_SYMBOLS.has(symbol)) {
        return jsonResponse({ ok: false, error: "Unsupported symbol", allowed: [...ALLOWED_SYMBOLS] }, 400);
      }
      try {
        const book = await fetchLiveOrderBook(symbol, depth);
        const metrics = computeMicrostructure(book.bids, book.asks, depth);
        return jsonResponse({
          ok: true,
          timestamp: new Date().toISOString(),
          source: book.source,
          pair: book.pair,
          metrics,
        });
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "Upstream fetch failed" }, 502);
      }
    }

    if (request.method === "GET" && path === "/api/volatility") {
      const symbol = (url.searchParams.get("symbol") || "BTC-USD").toUpperCase();
      const gran = Number(url.searchParams.get("granularity") || 3600);
      const limit = Math.max(10, Math.min(300, Number(url.searchParams.get("limit") || 72)));
      if (!ALLOWED_SYMBOLS.has(symbol)) {
        return jsonResponse({ ok: false, error: "Unsupported symbol", allowed: [...ALLOWED_SYMBOLS] }, 400);
      }
      try {
        const feed = await fetchLiveCandles(symbol, gran, limit);
        const periodsPerYear = Math.round((365 * 86400) / feed.granularity_sec);
        const volatility = computeVolatilitySuite(feed.candles, periodsPerYear);
        return jsonResponse({
          ok: true,
          timestamp: new Date().toISOString(),
          source: feed.source,
          pair: feed.pair,
          granularity_sec: feed.granularity_sec,
          volatility,
        });
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "Volatility fetch failed" }, 502);
      }
    }

    if (request.method === "POST" && path === "/api/backtest") {
      const parsed = await readJsonBodyBounded(request);
      if (parsed.error) return parsed.error;
      const body = parsed.data;
      try {
        let candles = body.candles;
        let source = "user_supplied";
        if (!candles && body.symbol) {
          const sym = String(body.symbol).toUpperCase();
          if (!ALLOWED_SYMBOLS.has(sym)) {
            return jsonResponse({ ok: false, error: "Unsupported symbol" }, 400);
          }
          const feed = await fetchLiveCandles(sym, Number(body.granularity || 3600), Number(body.limit || 120));
          candles = feed.candles;
          source = feed.source;
        }
        const result = runBacktest(candles, {
          strategy: body.strategy,
          lookback: body.lookback,
          fee_bps: body.fee_bps,
          periods_per_year: body.periods_per_year,
        });
        return jsonResponse({ ok: true, source, result });
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "Backtest error" }, 400);
      }
    }

    if (request.method === "POST" && path === "/api/oracle/snapshot") {
      const parsed = await readJsonBodyBounded(request);
      if (parsed.error) return parsed.error;
      const symbol = String(parsed.data.symbol || "BTC-USD").toUpperCase();
      if (!ALLOWED_SYMBOLS.has(symbol)) {
        return jsonResponse({ ok: false, error: "Unsupported symbol" }, 400);
      }
      try {
        const [book, feed] = await Promise.all([
          fetchLiveOrderBook(symbol, 10),
          fetchLiveCandles(symbol, 3600, 48),
        ]);
        const micro = computeMicrostructure(book.bids, book.asks, 10);
        const vol = computeVolatilitySuite(feed.candles, 8760);
        const snapshot = {
          oracle: "quant-pulse-v1",
          timestamp: new Date().toISOString(),
          pair: book.pair,
          mid_price: micro.mid_price,
          microprice: micro.microprice,
          spread_bps: micro.spread_bps,
          obi_weighted: micro.obi_weighted,
          har_rv_vol_forecast_ann: vol.har_rv_vol_forecast_ann,
          ewma_vol_forecast_ann: vol.ewma_vol_forecast_ann,
        };
        const canonical = JSON.stringify(snapshot);
        const snapshot_sha256 = await sha256Hex(canonical);
        return jsonResponse({ ok: true, snapshot, snapshot_sha256 });
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "Oracle snapshot failed" }, 502);
      }
    }

    return jsonResponse({ ok: false, error: "Not found" }, 404);
  },
};
