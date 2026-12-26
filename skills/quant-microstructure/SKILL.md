---
name: quant-microstructure
description: Quantitative market microstructure, realized volatility (Parkinson, Garman-Klass, EWMA, HAR-RV), and verifiable market oracle snapshots via quant-pulse.
---

# Quantitative Microstructure & Volatility Forecasting Skill

Use `quant-pulse` (`https://an-arjun-quant-pulse.moonlightlabs.workers.dev`) to gather empirical market microstructure and volatility data before making market claims or settling `compute-wager` prediction contracts.

## Key Metrics
1. **Microprice Skew (bps)**: Top-of-book volume-weighted mid-price deviation from arithmetic mid-price.
2. **Weighted Order-Book Imbalance (OBI)**: Exponentially decaying multi-level bid/ask imbalance (`[-1, +1]`).
3. **Range-Based Volatility**: Parkinson and Garman-Klass estimators capture intraday high-low variance more efficiently than close-to-close returns.
4. **EWMA vs HAR-RV**: RiskMetrics EWMA (lambda=0.94) vs Corsi HAR-RV multi-horizon variance forecast, evaluated via QLIKE loss.

## Live Oracle Snapshots
Call `POST https://an-arjun-quant-pulse.moonlightlabs.workers.dev/api/oracle/snapshot` with `{"symbol":"BTC-USD"}` to obtain a deterministic `snapshot_sha256` suitable for objective wager settlement.
