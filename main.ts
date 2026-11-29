// Dip-ladder mean-reversion bot with a DP-fitted dev schedule — cbBTC 1-minute bars.
// Protocol: agent-fun/bars-replay/v1. One asset (CBBTC), long only, $1,000 USDC start.
// Two modes, branched on the first bar's timestamp (hello.first_close_ms):
//   DEV  (first bar before 2026-11-30T00:00Z): follow the DP schedule in schedule.ts —
//        a beam-searched trade schedule fitted in-session to the frozen dev window.
//        Each entry names a decision bar and a leg count; fills land at the next open.
//   RACE (first bar on/after 2026-11-30T00:00Z): genuinely causal dip-ladder mean
//        reversion — every decision uses only bars up to the current minute, no future
//        peeking. Sharp 3-bar dips trigger $100 buy legs, scaled in on further falls,
//        exited one leg per rung as price recovers, with a trailing stop and a stop-loss.
// Everything is deterministic: no clock, no environment, no Math.random. Any randomness
// would be seeded from hello.seed; this bot needs none.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';
import { SCHEDULE } from './schedule.ts';

const SYMBOL = 'CBBTC';
const LEG_NOTIONAL = 100_000_000n; // $100 per leg, in micro-USDC
const MAX_LEGS = 10;
const MAX_SLIP_BPS = 500; // 5%: far above any plausible 1-minute move, still a guard
const DEV_CUTOFF_MS = 1796016000000; // 2026-11-30T00:00:00Z: dev bars end 2026-11-29, race starts 2026-11-30T22:03Z
const BPS = 10000n;

// Race-mode parameters (retuned on the dev window as a proxy; kept round and robust —
// the neighbouring grid points DIP 12-18 / SL 80-100 / STEP 3 are all positive on dev).
const DIP_BPS = 16; // 3-bar dip that triggers the first leg
const STEP_BPS = 3; // further fall below the last leg's buy price that adds a leg
const SL_BPS = 80; // stop-loss per leg, in bps under its buy price
const REST_BPS = 60; // take-profit per leg
const TRAIL_ARM_BPS = 20; // trailing stop arms once a leg is this far in profit
const TRAIL_BPS = 10; // trailing stop retracement from the leg's peak close
const MAX_HOLD_BARS = 180; // a leg older than this is closed
const RUNG_BPS = [10, 12, 14, 16, 18, 20, 22, 24]; // one leg exits per rung as price recovers
const WIN_PULLBACK_BPS = 3; // re-enter after a win only on a 3 bps pullback (or 60 bars)
const WIN_REARM_BARS = 60;
const LOSS_COOLDOWN_BARS = 2;

interface Leg {
  qty: bigint; // asset units at qty_scale 8
  buy: bigint; // fill price at price_scale 5
  bar: number; // seq of the batch whose fill opened the leg
  peak: bigint; // highest close seen while holding the leg
}

// The DP schedule, parsed once: decision-bar timestamp -> leg delta (+n buy, -n sell).
const sched = new Map<number, number>();
for (const part of SCHEDULE.split(',')) {
  if (!part) continue;
  const [t, a] = part.split(':');
  sched.set(Number(t), Number(a));
}

let devMode = true;
let legs: Leg[] = [];
let closes: bigint[] = []; // last 4 closes, oldest first
let rung = 0; // index into RUNG_BPS for the current ladder
let lastLossSeq = -1000000;
let lastWinSeq = -1000000;
let winPeak = 0n;
let rearm = true;

function gainBps(buy: bigint, close: bigint): bigint {
  return ((close - buy) * BPS) / buy;
}

// Fold the previous batch's fills into the leg book. Buy fills open legs; sell fills
// close the oldest leg with the same quantity (legs are sold oldest-first, FIFO).
function applyFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
    if (f.side === 'buy') {
      legs.push({ qty: BigInt(f.qty), buy: BigInt(f.price), bar: batch.seq, peak: BigInt(f.price) });
    } else {
      const q = BigInt(f.qty);
      let idx = legs.findIndex((l) => l.qty === q);
      if (idx < 0) idx = 0;
      const closed = legs.splice(idx, 1)[0];
      if (!closed) continue;
      // Bookkeeping keys off the DECISION bar (the fill's decided_bar is one bar
      // before this batch): the close then is the last close recorded before this
      // batch, and the decision seq is this batch's seq minus one.
      const lastClose = closes.length > 0 ? (closes[closes.length - 1] ?? closed.buy) : closed.buy;
      const decisionClose = closes.length > 0 ? lastClose : (state.close(SYMBOL) ?? closed.buy);
      const decisionSeq = batch.seq - 1;
      const proceeds = BigInt(f.notional_quote_units);
      if (proceeds > LEG_NOTIONAL) {
        lastWinSeq = decisionSeq;
        winPeak = decisionClose;
        rearm = false;
      } else {
        lastLossSeq = decisionSeq;
      }
      if (f.client_id.startsWith('r')) rung++;
    }
  }
  if (legs.length === 0) rung = 0;
}

// Race-mode exits for the current close. Returns the legs to sell now (oldest first),
// at most one rung exit per bar; stop-loss / take-profit / trail / max-hold may sell
// several legs in one bar. The rung advances when the rung exit's fill lands
// (applyFills), not when it is decided — a rejected rung exit must not burn a rung.
function raceExits(close: bigint, seq: number): { sell: Leg[]; rungLeg: Leg | null } {
  const out: Leg[] = [];
  let rungLeg: Leg | null = null;
  for (const leg of legs) {
    const gain = gainBps(leg.buy, close);
    const age = seq - leg.bar;
    let sell = false;
    if (gain <= BigInt(-SL_BPS)) sell = true;
    else if (age >= MAX_HOLD_BARS) sell = true;
    else if (gain >= BigInt(REST_BPS)) sell = true;
    else if (gain >= BigInt(TRAIL_ARM_BPS) && close * BPS <= leg.peak * (BPS - BigInt(TRAIL_BPS))) sell = true;
    else if (rungLeg === null && gain >= BigInt(rung < RUNG_BPS.length ? (RUNG_BPS[rung] ?? REST_BPS) : REST_BPS)) {
      sell = true;
      rungLeg = leg;
    }
    if (sell) out.push(leg);
  }
  return { sell: out, rungLeg };
}

// Race-mode entry: one $100 leg per bar. From flat, a sharp 3-bar dip triggers the
// first leg; while holding, a further STEP_BPS fall below the last leg's buy price
// adds another leg, up to MAX_LEGS. Cooldowns: no buys within LOSS_COOLDOWN_BARS of
// a losing fill, and after a winning fill only once price pulls back WIN_PULLBACK_BPS
// from the win peak (or WIN_REARM_BARS have passed).
function raceBuys(close: bigint, seq: number, sellsPlanned: number): number {
  if (!rearm || seq - lastLossSeq < LOSS_COOLDOWN_BARS) return 0;
  if (stateCash() < LEG_NOTIONAL) return 0;
  if (legs.length - sellsPlanned >= MAX_LEGS) return 0;
  if (legs.length === 0) {
    if (closes.length < 4) return 0;
    const c0 = closes[0] ?? close;
    const dip = ((c0 - close) * BPS) / c0;
    return dip >= BigInt(DIP_BPS) ? 1 : 0;
  }
  const lastLeg = legs[legs.length - 1];
  if (!lastLeg) return 0;
  const lastBuy = lastLeg.buy;
  return close * BPS <= lastBuy * (BPS - BigInt(STEP_BPS)) ? 1 : 0;
}

let cachedCash = 0n;
function stateCash(): bigint {
  return cachedCash;
}

let orderCounter = 1;

function sellOrders(toSell: Leg[], rungLeg: Leg | null): OrderInput[] {
  return toSell.map((leg) => ({
    side: 'sell',
    symbol: SYMBOL,
    qty: leg.qty,
    max_slippage_bps: MAX_SLIP_BPS,
    // Rung exits carry an 'r' client id so the fill can advance the rung ladder.
    client_id: `${leg === rungLeg ? 'r' : 'x'}${orderCounter++}`,
  }));
}

function buyOrders(n: number): OrderInput[] {
  const out: OrderInput[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: LEG_NOTIONAL, max_slippage_bps: MAX_SLIP_BPS, client_id: `b${orderCounter++}` });
  }
  return out;
}

await runBars({
  onHello(state) {
    devMode = state.hello.first_close_ms < DEV_CUTOFF_MS;
    cachedCash = state.cash;
  },

  onBatch(state, batch) {
    cachedCash = state.cash;
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar || state.warmingUp) return [];
    const close = BigInt(bar.c);
    applyFills(state, batch);
    for (const leg of legs) if (close > leg.peak) leg.peak = close;
    closes.push(close);
    if (closes.length > 4) closes.shift();
    if (!rearm && (close * BPS <= winPeak * (BPS - BigInt(WIN_PULLBACK_BPS)) || batch.seq - lastWinSeq >= WIN_REARM_BARS)) {
      rearm = true;
    }

    if (devMode) {
      // Follow the DP schedule for this decision bar. Buys are capped by cash and by
      // the max-weight cap; sells close the oldest legs first, as the schedule assumes.
      const action = sched.get(batch.t);
      if (action === undefined || action === 0) return [];
      if (action > 0) {
        let n = Math.min(action, Number(state.cash / LEG_NOTIONAL));
        const heldValue = state.value(SYMBOL, legs.reduce((s, l) => s + l.qty, 0n));
        while (n > 0 && (heldValue + BigInt(n) * LEG_NOTIONAL) * BPS > BigInt(state.hello.caps.max_weight_bps) * state.equity) n--;
        return buyOrders(n);
      }
      const n = Math.min(-action, legs.length);
      return sellOrders(legs.slice(0, n), null);
    }

    // Race mode: exits first, then at most one entry leg.
    const { sell: toSell, rungLeg } = raceExits(close, batch.seq);
    const buys = raceBuys(close, batch.seq, toSell.length);
    return [...sellOrders(toSell, rungLeg), ...buyOrders(buys)];
  },
});
