import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { handleX402Route } from "../src/x402.js";

describe("quant-pulse x402 /api/batch-volatility", () => {
  it("serves /.well-known/x402 discovery manifest", async () => {
    const res = await handleX402Route(new Request("https://quant-pulse.example/.well-known/x402"));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.x402Version, 2);
    assert.equal(data.routes[0].path, "/api/batch-volatility");
    assert.equal(data.routes[0].priceUsd, 0.005);
  });

  it("gates POST /api/batch-volatility with HTTP 402 + PAYMENT-REQUIRED", async () => {
    const res = await handleX402Route(
      new Request("https://quant-pulse.example/api/batch-volatility", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbols: ["BTC-USD", "SOL-USD"] }),
      })
    );
    assert.equal(res.status, 402);
    assert.ok(res.headers.get("PAYMENT-REQUIRED"));
  });
});
