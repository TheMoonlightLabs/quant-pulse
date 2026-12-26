/**
 * quant-pulse Cloudflare Worker v1.0.0
 * Live Quantitative Microstructure, Realized Volatility & Market Oracle API.
 */
import {
  MAX_BODY_BYTES,
  computeMicrostructure,
  computeVolatilitySuite,
  runBacktest,
  sha256Hex,
} from "./quant_engine.mjs";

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
