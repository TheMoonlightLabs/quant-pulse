import test from "node:test";
import assert from "node:assert/strict";
import {
  computeMicrostructure,
  computeVolatilitySuite,
  runBacktest,
  sha256Hex,
} from "../src/quant_engine.mjs";
import worker from "../src/worker.mjs";

function makeSyntheticCandles(n = 60, start = 50000) {
  const candles = [];
  let price = start;
  for (let i = 0; i < n; i++) {
    const drift = Math.sin(i / 6) * 0.004 + 0.0005;
    const open = price;
    const close = open * Math.exp(drift);
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;
    candles.push({ timestamp: 1700000000 + i * 3600, open, high, low, close, volume: 100 + i });
    price = close;
  }
  return candles;
}

test("computeMicrostructure computes microprice, spread, and OBI accurately", () => {
  const bids = [
    [100.0, 10],
    [99.9, 20],
  ];
  const asks = [
    [100.2, 5],
    [100.3, 5],
  ];
  const m = computeMicrostructure(bids, asks, 5);
  assert.equal(m.best_bid, 100.0);
  assert.equal(m.best_ask, 100.2);
  assert.equal(m.mid_price, 100.1);
  // Microprice = (100*5 + 100.2*10) / 15 = 1502/15 = 100.133333
  assert.ok(m.microprice > m.mid_price, "microprice should skew toward ask when bid qty > ask qty");
  assert.ok(m.obi_top_n > 0.4, "OBI should be strongly positive");
  assert.equal(m.directional_signal, "bullish_pressure");
});

test("computeMicrostructure rejects empty order book", () => {
  assert.throws(() => computeMicrostructure([], [[100, 1]]), /at least one valid bid and ask/);
});

test("computeVolatilitySuite computes Parkinson, Garman-Klass, EWMA, HAR-RV, and QLIKE", () => {
  const candles = makeSyntheticCandles(50);
  const v = computeVolatilitySuite(candles, 8760);
  assert.equal(v.samples, 50);
  assert.ok(v.close_to_close_vol_ann > 0);
  assert.ok(v.parkinson_vol_ann > 0);
  assert.ok(v.garman_klass_vol_ann >= 0);
  assert.ok(v.ewma_vol_forecast_ann > 0);
  assert.ok(v.har_rv_vol_forecast_ann > 0);
  assert.ok(Number.isFinite(v.ewma_qlike_loss));
});

test("runBacktest evaluates vol_target_momentum, mean_reversion, and trend_breakout", () => {
  const candles = makeSyntheticCandles(80);
  for (const strategy of ["vol_target_momentum", "mean_reversion", "trend_breakout"]) {
    const res = runBacktest(candles, { strategy, lookback: 8, fee_bps: 4 });
    assert.equal(res.strategy, strategy);
    assert.ok(res.bars_tested > 50);
    assert.ok(res.max_drawdown_pct >= 0 && res.max_drawdown_pct <= 100);
    assert.ok(Number.isFinite(res.sharpe_ann));
    assert.ok(res.final_equity > 0);
  }
});

test("sha256Hex produces deterministic 64-char hex digest", async () => {
  const h1 = await sha256Hex("quant-pulse-test");
  const h2 = await sha256Hex("quant-pulse-test");
  assert.equal(h1.length, 64);
  assert.equal(h1, h2);
});

test("Worker GET /health returns 200 OK JSON", async () => {
  const req = new Request("https://example.test/health");
  const resp = await worker.fetch(req);
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.status, "ok");
  assert.equal(data.service, "quant-pulse");
  assert.equal(data.version, "1.2.0");
});

test("Worker GET /.well-known/x402 returns x402 v2 manifest", async () => {
  const req = new Request("https://example.test/.well-known/x402");
  const resp = await worker.fetch(req);
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.x402Version, 2);
  assert.equal(data.service, "quant-pulse");
});

test("Worker GET /openapi.json returns OpenAPI 3.1.0 schema", async () => {
  const req = new Request("https://example.test/openapi.json");
  const resp = await worker.fetch(req);
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.openapi, "3.1.0");
  assert.ok(data.paths["/api/cross-asset"]);
});

test("Worker POST /api/backtest works with supplied candles and enforces 413 cap", async () => {
  const candles = makeSyntheticCandles(30);
  const okReq = new Request("https://example.test/api/backtest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ strategy: "trend_breakout", lookback: 5, candles }),
  });
  const okResp = await worker.fetch(okReq);
  assert.equal(okResp.status, 200);
  const okData = await okResp.json();
  assert.equal(okData.ok, true);
  assert.equal(okData.source, "user_supplied");

  // 413 test
  const bigReq = new Request("https://example.test/api/backtest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "x".repeat(70000),
  });
  const bigResp = await worker.fetch(bigReq);
  assert.equal(bigResp.status, 413);
});

test("Worker rejects unsupported symbols with 400", async () => {
  const req = new Request("https://example.test/api/microstructure?symbol=FAKECOIN");
  const resp = await worker.fetch(req);
  assert.equal(resp.status, 400);
});
