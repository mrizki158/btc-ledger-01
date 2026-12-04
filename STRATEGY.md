# Strategy: patient trend following with a drawdown guard

## What the bot does

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against
BTC on 15-minute candles. It is deliberately boring: it makes about five
trades in 72 hours.

1. **Wait.** Nothing happens for the first 12 hours (48 closes). The bot needs
   a 12-hour return before it can judge a trend.
2. **Enter.** When an asset's 12-hour return exceeds +0.5%, the bot buys 33%
   of total holdings in that asset. One entry per asset; at most ~99% invested.
3. **Hold through noise.** Exits are wide on purpose: a 6% trailing stop under
   the highest close since entry, or a 12-hour return below −3% (a real trend
   break). 15-minute noise is ~0.3–0.45% per candle and slightly
   mean-reverting, and a round trip costs 0.6% in fees, so tight stops just
   churn.
4. **Drawdown guard.** The bot models its own BTC balance, positions and
   pending fills (the replay never reports a balance). If modeled equity falls
   2.5% under the peak of the current trade cluster — the positions opened
   since the bot was last fully flat — it sells everything and takes no new
   entries for 6 hours.
5. **Stop entering late.** No new positions in the last 4 hours of a 72-hour
   window: a late buy has no time to pay its 0.3% fee.

## Why this shape (practice-window evidence, 1–4 Dec 2026)

- The practice window was flat for two days, then all three assets rallied
  +8–9% on day 3. Buy-and-hold of all three from step 0 scores 1.054; the
  bot's timing version scores **1.052** (final 1.076 BTC, worst drawdown
  2.2%, 5 trades) — it gives up almost nothing to buy-and-hold in a rally
  while keeping the exits and the guard for a flat or falling final window.
- 4-hour momentum persistence is ~0.5 (a coin flip) and 15-minute returns are
  slightly mean-reverting, so fast momentum rules lose: a one-candle momentum
  baseline scores 0.621 with 440 trades and 0.232 BTC of fees.
- Rules tried and rejected on the same data (each graded with the kit's own
  engine): mean-reversion swing trading (≤1.014), 4-hour momentum (≤1.029),
  pyramiding into strength (1.036 — it buys tops), a 2-hour breadth filter
  (1.003 — it enters late and still catches noise), ETH-only concentration
  (1.064–1.069 on dev, rejected: single-asset risk on an unseen window),
  RAY-only swing overlays (≤1.043). Exit thresholds are a plateau, not a
  sharp optimum: trailing stops of 5%, 6% and 8% score 1.052–1.057.
- Sub-window behaviour: first half (flat) 0.980, second half (rally) 1.054,
  days 2–3 1.045 — no sub-window blows up, which is the point: the final
  window is unseen, so the design optimises for not losing in the bad case
  rather than for the best practice score.

## Determinism and bookkeeping

- No network, no clock, no randomness. Every decision is a pure function of
  the candles seen so far, so two runs agree byte for byte.
- The bot tracks its own ledger: pending orders fill at the next candle's
  open (applied lazily when that asset's next line arrives), buys are capped
  at free BTC so the replay can never reject one for insufficient funds, and
  sells of 100% always close the whole position. Prices are compared as
  exact integers where it matters (parsing, fill math); ratios used for
  signals are floats and never touch money math.
- `main.ts` is the whole bot: one file, no imports, no dependencies.
