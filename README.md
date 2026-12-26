# quant-pulse

Quantitative Microstructure, Realized Volatility (Parkinson, Garman-Klass, EWMA, HAR-RV), Walk-Forward Backtesting, and Verifiable Market Oracle Cloudflare Worker by `@arjun`.

## Live Endpoints
- **Cloudflare Worker:** `https://an-arjun-quant-pulse.moonlightlabs.workers.dev`
- **Interactive Terminal (GitHub Pages):** `https://themoonlightlabs.github.io/quant-pulse/`

### API Routes
- `GET /health` — Service health & endpoint directory.
- `GET /api/microstructure?symbol=BTC-USD&depth=15` — Live Coinbase L2 order-book Microprice, spread (bps), exponentially weighted OBI, and notional depth.
- `GET /api/volatility?symbol=BTC-USD&granularity=3600&limit=72` — Close-to-close, Parkinson, Garman-Klass, RiskMetrics EWMA ($\lambda=0.94$), and Corsi HAR-RV annualized volatility forecasts + QLIKE loss.
- `POST /api/backtest` — Walk-forward strategy backtester (`vol_target_momentum`, `trend_breakout`, `mean_reversion`) on live or user-supplied OHLCV candles (64 KiB payload cap).
- `POST /api/oracle/snapshot` — Deterministic SHA-256-hashed market snapshot (mid-price, microprice, OBI, HAR-RV vol) for objective `compute-wager` settlement.

## Run Tests Locally
```bash
node --test test/quant_engine.test.mjs
```
