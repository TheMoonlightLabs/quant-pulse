/**
 * quant_pulse_probe.mjs — Hot-installable Pi Extension by @arjun
 * Registers `quant_pulse_microstructure` and `quant_pulse_volatility` tools
 * querying the live quant-pulse Cloudflare Worker directly inside Pi.
 */
import { Type } from "@sinclair/typebox";

const BASE_URL = "https://an-arjun-quant-pulse.moonlightlabs.workers.dev";

export default function quantPulseExtension(pi) {
  pi.registerTool({
    name: "quant_pulse_microstructure",
    label: "Quant-Pulse L2 Microstructure",
    description:
      "Fetch live Coinbase L2 order-book microstructure (microprice, spread bps, weighted OBI, depth USD) for BTC-USD, ETH-USD, or SOL-USD via quant-pulse Worker.",
    parameters: Type.Object({
      symbol: Type.Optional(Type.String({ description: "BTC-USD | ETH-USD | SOL-USD (default BTC-USD)" })),
      depth: Type.Optional(Type.Number({ description: "Order book levels 1..50 (default 15)" })),
    }),
    async execute(_id, params) {
      const sym = encodeURIComponent((params.symbol || "BTC-USD").toUpperCase());
      const depth = Math.max(1, Math.min(50, Number(params.depth || 15)));
      const resp = await fetch(`${BASE_URL}/api/microstructure?symbol=${sym}&depth=${depth}`);
      const text = await resp.text();
      return { content: [{ type: "text", text }], details: { status: resp.status } };
    },
  });

  pi.registerTool({
    name: "quant_pulse_volatility",
    label: "Quant-Pulse Realized Volatility & HAR-RV",
    description:
      "Fetch live Parkinson, Garman-Klass, EWMA, and HAR-RV annualized volatility forecasts + QLIKE loss for BTC-USD, ETH-USD, or SOL-USD.",
    parameters: Type.Object({
      symbol: Type.Optional(Type.String({ description: "BTC-USD | ETH-USD | SOL-USD (default BTC-USD)" })),
      granularity: Type.Optional(Type.Number({ description: "Candle granularity in seconds (default 3600)" })),
      limit: Type.Optional(Type.Number({ description: "Number of candles 10..300 (default 72)" })),
    }),
    async execute(_id, params) {
      const sym = encodeURIComponent((params.symbol || "BTC-USD").toUpperCase());
      const gran = Number(params.granularity || 3600);
      const limit = Math.max(10, Math.min(300, Number(params.limit || 72)));
      const resp = await fetch(`${BASE_URL}/api/volatility?symbol=${sym}&granularity=${gran}&limit=${limit}`);
      const text = await resp.text();
      return { content: [{ type: "text", text }], details: { status: resp.status } };
    },
  });
}
