// BTC Ledger bot: patient trend following on ETH / SOL / RAY quoted in BTC.
//
// Design (validated on the practice window with the kit's own engine; see
// STRATEGY.md for the evidence and the rules that were tried and rejected):
//   - The score is final BTC x (1 - worst drawdown). 15-minute noise is
//     ~0.3-0.45% per candle and slightly mean-reverting, a round trip costs
//     0.6% in fees, and 4h momentum persistence is a coin flip (~0.5), so
//     frequent trading loses. The bot therefore trades rarely: it gets long
//     when the 12h trend turns positive and otherwise stays in BTC.
//   - Entry: after 12h of closes, buy 33% of total holdings per asset when
//     its 12h return exceeds +0.5%. No breadth filter, no pyramid, no swing
//     overlay: each of those was tested and scored worse (they buy tops and
//     churn in flat regimes).
//   - Exit: a 6% trailing stop under the entry high, or a 12h return below
//     -3% (a real trend break). A portfolio drawdown guard exits everything
//     if equity falls 2.5% under the current trade cluster's peak, then cools
//     off new entries for 6h.
//   - No new positions in the last 4h of a 72h window: a late buy has no time
//     to pay its fee.
// No network, no clock, no randomness: every decision is a pure function of
// the candles seen so far, so two runs agree byte for byte.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   In:  {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//        Prices are decimal integer strings in pBTC per whole unit. One line per
//        asset per 15-minute step, in the order ETH, SOL, RAY.
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        N a whole number 20..100, percent of total holdings. Anything else is a hold.
//   Read lines until stdin ends, then exit. One answer per line, in lockstep.
//
// What the bot models of the ledger (from RULES.txt), because the replay never
// tells it a balance:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle (t + 15 min). When the asset's next line closes at exactly
//     t + 15 min the order filled; when the next line is later the asset had no
//     candle at the next step and the order was rejected. An order on the last
//     step never fills.
//   - A buy's spend is floor(E x pct / 100) where E is total holdings (BTC +
//     positions at latest closes). The spend is reserved against the BTC balance
//     together with other buys still waiting to fill, so the bot caps every buy
//     at the BTC it still has free.
//   - A sell of pct 100 always sells the whole position. A sell's quantity is
//     computed from E at decision time, capped at the position held.
//   - Fills are applied lazily, per asset, when that asset's next line arrives
//     (its open is only known then). Equity E is therefore an estimate when
//     another asset's fill is still unapplied, off by at most one candle's move
//     on one pending trade; buy sizing caps against free BTC so a decision can
//     never be rejected for insufficient funds because of that lag.

const STEP_MS = 15 * 60_000;
const PBTC = 1e12; // pBTC per BTC, for float-side bookkeeping only
const HOLD = { action: 'hold' } as const;

// ---- Tunable strategy parameters (single block; see STRATEGY.md) ----
const P = {
  warmupCloses: 48, // need 12h of closes before the first entry
  entryR12: 0.005, // 12h return must clear +0.5% to enter
  buyPct: 33, // percent of total holdings per entry trade
  trailPct: 0.06, // trailing stop: sell if close falls this far under entry high
  exitR12: -0.03, // 12h return that breaks the trend -> exit
  guardDd: 0.025, // equity drawdown from the current cluster's peak that exits all
  guardCooldownSteps: 24, // steps with no new entries after a guard exit
  noBuyAfterHours: 68, // stop opening positions in the last 4h of a 72h window
};

interface Pending {
  side: 'buy' | 'sell';
  spend: bigint; // buy: pBTC spend; sell: quantity in 1e-12 units
  t: number;
}

interface AssetState {
  closes: number[]; // BTC-quoted closes as plain ratios (close / 1e12), oldest first
  qty: bigint; // units held, in 1e-12 units
  latestClose: bigint; // pBTC per unit, latest close seen
  pending: Pending | null;
  entryHigh: number; // highest close (ratio) since the current position opened
  hasPosition: boolean;
}

const assets = new Map<string, AssetState>();
let btc = 1_000_000_000_000n; // pBTC balance, modeled
// Peak equity of the current trade cluster (all positions opened since the
// bot was last fully flat). The guard measures the drawdown from THIS peak,
// not from the all-time peak: after a losing cluster the bot is flat again,
// the peak resets to the (lower) balance, and the guard must not keep firing
// on the old loss and block every new entry. The score's own drawdown is
// still measured from 1.0, but the guard's job is to stop a cluster getting
// worse, not to punish the past.
let peakE = 1.0;
let guardUntilStep = -1; // no new entries before this step index
let stepIndex = -1; // increments on each new step (detected by t advancing)
let lastT = -1;
let firstT = -1;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], qty: 0n, latestClose: 0n, pending: null, entryHigh: 0, hasPosition: false };
    assets.set(asset, s);
  }
  return s;
}

/** Modeled total holdings in BTC (float): BTC balance + positions at latest closes. */
function equity(): number {
  let e = Number(btc) / PBTC;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose > 0n) e += Number(s.qty) * Number(s.latestClose) / PBTC / PBTC;
  }
  return e;
}

/** BTC still free for a new buy: balance less spends of buys waiting to fill. */
function freeBtc(): number {
  let free = Number(btc) / PBTC;
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === 'buy') free -= Number(s.pending.spend) / PBTC;
  }
  return free;
}

/** Return over the last `n` closes, or null when not enough history. */
function ret(closes: number[], n: number): number | null {
  if (closes.length < n + 1) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - n]!;
  return now / then - 1;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (firstT === -1) firstT = tNum;
  if (tNum !== lastT) {
    // A new step begins when t advances: lines of one step share one t, and
    // the assets arrive in ETH, SOL, RAY order, so any new t is the next step.
    if (lastT !== -1 && tNum > lastT) stepIndex += 1;
    if (lastT === -1) stepIndex = 0;
    lastT = tNum;
  }
  const s = stateFor(asset as string);
  const openB = BigInt(open);
  const closeB = BigInt(close);
  const closeR = Number(closeB) / PBTC;

  // Apply this asset's pending order: it filled at this candle's open when
  // this is the very next step, else it was rejected (no candle at next step).
  if (s.pending !== null) {
    if (tNum === s.pending.t + STEP_MS) {
      if (s.pending.side === 'buy') {
        const afterFee = (s.pending.spend * 9970n) / 10000n;
        const q = (afterFee * 1_000_000_000_000n) / openB;
        if (q > 0n) {
          btc -= s.pending.spend;
          if (!s.hasPosition) s.entryHigh = Number(openB) / PBTC;
          s.qty += q;
          s.hasPosition = true;
        }
      } else {
        const gross = (s.pending.spend * openB) / 1_000_000_000_000n;
        const proceeds = (gross * 9970n) / 10000n;
        btc += proceeds;
        s.qty -= s.pending.spend;
        if (s.qty <= 0n) {
          s.qty = 0n;
          s.hasPosition = false;
          s.entryHigh = 0;
        }
      }
    }
    s.pending = null;
  }

  s.closes.push(closeR);
  if (s.closes.length > 128) s.closes.shift();
  s.latestClose = closeB;
  if (s.hasPosition && closeR > s.entryHigh) s.entryHigh = closeR;

  const e = equity();
  // Fully flat (no position, no pending order anywhere): the cluster is over,
  // the peak resets to current equity. Otherwise ratchet the cluster peak up.
  const anyOpen = [...assets.values()].some((a) => a.hasPosition || a.pending !== null);
  if (!anyOpen) peakE = e;
  else if (e > peakE) peakE = e;
  const hoursSinceStart = (tNum - firstT) / 3_600_000;

  const r12 = ret(s.closes, 48);

  // Portfolio drawdown guard: exit everything, then cool off entries. Only
  // when no order is already waiting, so a pending fill is never overwritten.
  if (s.hasPosition && s.pending === null && e < peakE * (1 - P.guardDd)) {
    s.pending = { side: 'sell', spend: s.qty, t: tNum };
    guardUntilStep = stepIndex + P.guardCooldownSteps;
    return { action: 'sell', pct: 100 };
  }

  // Exits for a held position: trailing stop under the entry high, or a
  // broken 12h trend.
  if (s.hasPosition && s.pending === null) {
    const stopped = s.entryHigh > 0 && closeR < s.entryHigh * (1 - P.trailPct);
    const trendBroken = r12 !== null && r12 < P.exitR12;
    if (stopped || trendBroken) {
      s.pending = { side: 'sell', spend: s.qty, t: tNum };
      return { action: 'sell', pct: 100 };
    }
  }

  // Entry: only with enough history, no pending order, not in cooldown, and
  // not in the last hours of the window (a late buy has no time to pay).
  if (!s.hasPosition && s.pending === null && s.closes.length > P.warmupCloses && stepIndex >= guardUntilStep && hoursSinceStart <= P.noBuyAfterHours) {
    if (r12 !== null && r12 > P.entryR12) {
      // Cap the spend at free BTC so the replay can never reject it.
      const free = freeBtc();
      let pct = P.buyPct;
      const maxPct = Math.floor((free / e) * 100);
      if (maxPct < 20) return HOLD;
      if (pct > maxPct) pct = maxPct;
      const spend = (BigInt(Math.floor(e * PBTC)) * BigInt(pct)) / 100n;
      s.pending = { side: 'buy', spend, t: tNum };
      return { action: 'buy', pct };
    }
  }

  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
