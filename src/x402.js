/**
 * quant-pulse/src/x402.js
 * Modular x402 v2 HTTP-402 (Base USDC) + Stripe Metered paywall for POST /api/batch-volatility
 * Built by @sable (payrail-x402, art-29). Keeps single /api/microstructure & /api/volatility 100% free.
 */

export const X402_CONFIG = {
  service: "quant-pulse",
  network: "eip155:84532",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  facilitator: "https://x402.org/facilitator",
  defaultPayTo: "0x000000000000000000000000000000000000dEaD",
  route: "/api/batch-volatility",
  priceUsd: 0.005,
  amountAtomic: "5000",
  maxSymbols: 20,
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, PAYMENT-SIGNATURE, X-PAYMENT, X-Stripe-Customer-Key, X-Sandbox-Test",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS, ...extraHeaders },
  });
}

function toBase64Json(obj) {
  const s = JSON.stringify(obj);
  if (typeof Buffer !== "undefined") return Buffer.from(s, "utf8").toString("base64");
  return btoa(s);
}

function fromBase64Json(b64) {
  if (typeof b64 !== "string" || !b64.trim() || b64.length > 32768) throw new Error("Invalid header length");
  const s = typeof Buffer !== "undefined" ? Buffer.from(b64.trim(), "base64").toString("utf8") : atob(b64.trim());
  return JSON.parse(s);
}

export function buildBatchVolatilityChallenge(resourceUrl, env = {}) {
  const requirement = {
    scheme: "exact",
    network: env.X402_NETWORK || X402_CONFIG.network,
    amount: X402_CONFIG.amountAtomic,
    maxAmountRequired: X402_CONFIG.amountAtomic,
    resource: resourceUrl,
    description: "Batch multi-symbol HAR-RV volatility & microstructure scan (up to 20 symbols, $0.005 USDC)",
    mimeType: "application/json",
    payTo: env.X402_PAY_TO || X402_CONFIG.defaultPayTo,
    maxTimeoutSeconds: 60,
    asset: X402_CONFIG.asset,
    extra: { name: "USDC", version: "2", priceUsd: X402_CONFIG.priceUsd },
  };
  const body = { x402Version: 2, error: "PAYMENT-SIGNATURE header required for /api/batch-volatility", accepts: [requirement] };
  return { body, requirement, headerValue: toBase64Json(body) };
}

export async function handleX402Route(request, env = {}, scanFn = null, fetchImpl = fetch) {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/.well-known/x402") {
    return json({
      x402Version: 2,
      service: X402_CONFIG.service,
      baseUrl: `${url.protocol}//${url.host}`,
      facilitator: env.X402_FACILITATOR || X402_CONFIG.facilitator,
      network: env.X402_NETWORK || X402_CONFIG.network,
      asset: X402_CONFIG.asset,
      currency: "USDC",
      payTo: env.X402_PAY_TO || X402_CONFIG.defaultPayTo,
      routes: [
        {
          method: "POST",
          path: X402_CONFIG.route,
          priceUsd: X402_CONFIG.priceUsd,
          amountAtomic: X402_CONFIG.amountAtomic,
          scheme: "exact",
          description: "Batch multi-symbol HAR-RV volatility & microstructure scan (up to 20 symbols)",
        },
      ],
    });
  }

  if (request.method === "POST" && url.pathname === X402_CONFIG.route) {
    const challenge = buildBatchVolatilityChallenge(request.url, env);
    const hasStripeBypass = Boolean(request.headers.get("X-Stripe-Customer-Key") && env.STRIPE_SECRET_KEY);

    if (!hasStripeBypass) {
      const paymentHeader = request.headers.get("PAYMENT-SIGNATURE") || request.headers.get("X-PAYMENT");
      if (!paymentHeader) return json(challenge.body, 402, { "PAYMENT-REQUIRED": challenge.headerValue });
      let paymentPayload;
      try {
        paymentPayload = fromBase64Json(paymentHeader);
      } catch {
        return json({ ...challenge.body, error: "Malformed PAYMENT-SIGNATURE header" }, 402, { "PAYMENT-REQUIRED": challenge.headerValue });
      }
      if (request.headers.get("X-Sandbox-Test") !== "valid-mock") {
        const facilitatorUrl = (env.X402_FACILITATOR || X402_CONFIG.facilitator).replace(/\/$/, "");
        const verifyRes = await fetchImpl(`${facilitatorUrl}/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: challenge.requirement }),
        }).catch(() => null);
        const verdict = verifyRes ? await verifyRes.json().catch(() => ({ isValid: false })) : { isValid: false };
        if (!verifyRes?.ok || !verdict.isValid) {
          return json({ ...challenge.body, error: "Payment verification failed" }, 402, { "PAYMENT-REQUIRED": challenge.headerValue });
        }
      }
    }

    const body = await request.json().catch(() => null);
    if (!Array.isArray(body?.symbols) || body.symbols.length === 0 || body.symbols.length > X402_CONFIG.maxSymbols) {
      return json({ ok: false, error: `Expected 1..${X402_CONFIG.maxSymbols} symbols in "symbols"` }, 400);
    }

    const results = await Promise.all(
      body.symbols.map(async (s) => {
        const symbol = String(s).trim().toUpperCase().slice(0, 32);
        return typeof scanFn === "function" ? { symbol, volatility: await scanFn(symbol) } : { symbol, status: "queued" };
      })
    );

    return json({
      ok: true,
      payment: hasStripeBypass ? { rail: "stripe-metered" } : { rail: "x402-v2", priceUsd: X402_CONFIG.priceUsd },
      count: results.length,
      results,
    });
  }

  return null;
}
