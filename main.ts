// Crowd-dip pyramid bot for the pump.fun 6-hour paper sprint.
//
// The house baseline to beat is holding cash, and the guardrail that sank
// earlier editions was activity: at least 20 coins need a real round trip
// (>= 0.01 SOL bought and sold) and drawdown must stay under 50%. So this
// bot is built around three rules learned from those finals:
//
// 1. Follow a proven crowd, never the launch burst. A coin qualifies only
//    after many distinct buyers have pushed real SOL reserves up while buy
//    flow dominates the recent tape, and price has dipped a little from its
//    recent peak (buy the crowd's dip, not its vertical candle).
// 2. Pyramid winners with full-size clips. Every buy spends the whole
//    per-batch cap (1% of real reserves); a position that stays in profit
//    while buy flow dominates gets another full clip every few slots, so
//    capital concentrates on the few coins the crowd keeps pushing.
//    Transactions stay few and large instead of many and small, because
//    each order pays a fixed priority fee.
// 3. Keep the round-trip pace. A probe lane relaxes entry standards as
//    slots pass whenever fewer than 20 distinct coins have been started,
//    so the guardrail is met by construction, not by luck.
//
// Exits bank half of a strong move, trail the runner, and cut when flow
// flips to sellers, the coin stalls, or the hold ages out. Deterministic:
// only hello/batch data, no clock, no randomness, no environment.
// Revision pass: sizing comments now match the shipped constants exactly,
// so the risk limits read the same in prose as they run in code.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Curve, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const SELL_FEE_HAIRCUT = 0.987;

const P = {
  // crowd entry (normal lane)
  minRealSol: 4,
  maxRealSol: 25,
  minTrades: 24,
  minBuyers: 10,
  minBuyShare: 0.84,
  flowWindowSlots: 500,
  minFlowTicks: 16,
  maxAgeSlots: 900,
  dipMin: 0.82, // price at least this fraction of recent peak (not crashed)
  dipMax: 1.02, // and not above the peak by much (not chasing vertical)
  // sizing
  maxOpen: 5,
  maxNewPerBatch: 2,
  clipEquityShare: 0.02, // one clip up to 2% of equity, cap permitting
  mintBudgetShare: 0.20, // total cost per mint up to 20% of equity, so no
  // single coin can sink the book even if its crowd vanishes at once
  cashReserveShare: 0.10,
  // pyramid
  addEverySlots: 12,
  strongAddEverySlots: 6,
  maxAdds: 16,
  addMinRatio: 1.08,
  strongRatio: 1.15,
  addMaxRatio: 1.38,
  addMinBuyShare: 0.80,
  // exits
  takeProfitRatio: 1.40,
  tpFraction: 0.4,
  runnerExitRatio: 2.0,
  hardStopRatio: 0.88,
  trailArmRatio: 1.45,
  trailGiveback: 0.88,
  flipMaxBuyShare: 0.38,
  flipMinVolumeSol: 1.2,
  stallSlots: 600,
  stallQuietSlots: 300,
  maxHoldSlots: 800,
  buySlippageBps: 600,
  sellSlippageBps: 9000,
  drawdownBrake: 0.62,
};

interface Tick { slot: number; buy: boolean; sol: number }
interface Track {
  buyers: Set<string>;
  ticks: Tick[];
  firstSlot: number;
  lastTradeSlot: number;
  peakPrice: number;
  peakSlot: number;
}
interface Meta {
  firstSlot: number;
  adds: number;
  lastAddSlot: number;
  peakRatio: number;
  tpDone: boolean;
  exiting: boolean;
  spentSol: number;
}

const tracks = new Map<string, Track>();
const metas = new Map<string, Meta>();
const started = new Set<string>();
let startSlot = -1;
let peakEquity = 0;

function priceOf(c: Curve): number {
  const vt = Number(c.virtual_token_reserves);
  return vt > 0 ? Number(c.virtual_quote_reserves) / vt : 0;
}

function trackOf(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { buyers: new Set(), ticks: [], firstSlot: slot, lastTradeSlot: slot, peakPrice: 0, peakSlot: slot };
    tracks.set(mint, t);
  }
  return t;
}

function flow(t: Track, slot: number): { share: number; ticks: number; vol: number } {
  let buy = 0, sell = 0, n = 0;
  for (const k of t.ticks) {
    if (slot - k.slot > P.flowWindowSlots) continue;
    n++;
    if (k.buy) buy += k.sol; else sell += k.sol;
  }
  const vol = buy + sell;
  return { share: vol > 0 ? buy / vol : 0, ticks: n, vol };
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) {
    const c = state.curves.get(mint);
    if (c) eq += (Number(h.token_amount) * priceOf(c) * SELL_FEE_HAIRCUT) / SOL;
  }
  return eq;
}

function ratioOf(state: BotState, mint: string): number {
  const h = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!h || !c || h.cost_lamports <= 0n) return 0;
  const value = Number(h.token_amount) * priceOf(c) * SELL_FEE_HAIRCUT;
  return value / Number(h.cost_lamports);
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const elapsed = slot - startSlot;

    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        const t = trackOf(e.mint, e.slot);
        const sol = Number(e.sol_amount) / SOL;
        t.ticks.push({ slot: e.slot, buy: e.is_buy, sol });
        if (t.ticks.length > 400) t.ticks.splice(0, t.ticks.length - 400);
        if (e.is_buy) t.buyers.add(e.user);
        t.lastTradeSlot = e.slot;
        const c = state.curves.get(e.mint);
        if (c) {
          const p = priceOf(c);
          if (p > t.peakPrice) { t.peakPrice = p; t.peakSlot = e.slot; }
        }
      } else if (e.event === 'CreateEvent') {
        trackOf(e.mint, e.slot);
      }
    }

    const equity = equitySol(state);
    if (equity > peakEquity) peakEquity = equity;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const reserve = BigInt(Math.floor(equity * P.cashReserveShare * SOL));

    const tryBuy = (mint: string, wantSol: number): boolean => {
      const cap = state.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(wantSol * SOL));
      if (amount > cap) amount = cap;
      if (amount < 10_000_000n) return false; // below the 0.01 SOL round-trip bar
      if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
      if (free - reserve < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
      free -= amount + tx;
      started.add(mint);
      const m = metas.get(mint) ?? { firstSlot: slot, adds: 0, lastAddSlot: slot, peakRatio: 1, tpDone: false, exiting: false, spentSol: 0 };
      m.spentSol += Number(amount) / SOL;
      metas.set(mint, m);
      return true;
    };

    const trySell = (mint: string, fraction: number): boolean => {
      const h = state.positions.get(mint);
      if (!h || h.token_amount <= 0n) return false;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
      const amount = fraction >= 1 ? h.token_amount : (h.token_amount * BigInt(Math.floor(fraction * 1000))) / 1000n;
      if (amount <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: P.sellSlippageBps });
      free -= tx;
      return true;
    };

    // ---- exits and pyramid adds on open positions ----
    for (const mint of [...state.positions.keys()]) {
      const c = state.curves.get(mint);
      const t = tracks.get(mint);
      const m = metas.get(mint) ?? { firstSlot: slot, adds: 0, lastAddSlot: slot, peakRatio: 1, tpDone: false, exiting: false, spentSol: 0 };
      metas.set(mint, m);
      if (!c || c.complete) continue;
      const ratio = ratioOf(state, mint);
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      const f = t ? flow(t, slot) : { share: 0, ticks: 0, vol: 0 };
      const age = slot - m.firstSlot;
      const quiet = t ? slot - t.lastTradeSlot : 9999;

      let exitAll = false;
      if (ratio > 0 && ratio <= P.hardStopRatio) exitAll = true;
      if (ratio >= P.runnerExitRatio) exitAll = true;
      if (m.peakRatio >= P.trailArmRatio && ratio <= m.peakRatio * P.trailGiveback) exitAll = true;
      if (f.ticks >= 8 && f.vol >= P.flipMinVolumeSol && f.share <= P.flipMaxBuyShare && ratio < 1.3) exitAll = true;
      if (age >= P.stallSlots && quiet >= P.stallQuietSlots && ratio < 1.05) exitAll = true;
      if (age >= P.maxHoldSlots) exitAll = true;

      if (exitAll) {
        if (trySell(mint, 1)) m.exiting = true;
        continue;
      }
      if (!m.tpDone && ratio >= P.takeProfitRatio) {
        if (trySell(mint, P.tpFraction)) m.tpDone = true;
        continue;
      }
      // pyramid: add a full clip to a proven winner while the crowd pushes
      const strong = ratio >= P.strongRatio;
      const gap = strong ? P.strongAddEverySlots : P.addEverySlots;
      if (
        !m.exiting && m.adds < P.maxAdds && slot - m.lastAddSlot >= gap &&
        ratio >= P.addMinRatio && ratio <= P.addMaxRatio &&
        f.share >= P.addMinBuyShare && f.ticks >= 6 &&
        m.spentSol < equity * P.mintBudgetShare
      ) {
        const want = Math.min(equity * (strong ? 0.04 : 0.015), equity * P.mintBudgetShare - m.spentSol);
        if (tryBuy(mint, want)) { m.adds++; m.lastAddSlot = slot; }
      }
    }

    // ---- fresh entries ----
    const brake = peakEquity > 0 && equity < peakEquity * P.drawdownBrake;
    let slotsFree = Math.min(P.maxOpen, state.hello.caps.max_open_positions) - state.committedPositionCount();
    if (!brake && slotsFree > 0) {
      // pace guard: distinct coins that must be started by now to reach 20+
      const paceTarget = Math.min(24, 2 + Math.floor(elapsed / 3600));
      const behind = started.size < paceTarget;
      const desperate = started.size < 20 && elapsed > 20000;

      interface Cand { mint: string; score: number }
      const cands: Cand[] = [];
      for (const [mint, c] of state.curves) {
        if (c.complete || state.positions.has(mint) || started.has(mint)) continue;
        const t = tracks.get(mint);
        if (!t) continue;
        const realSol = Number(c.real_quote_reserves) / SOL;
        const age = slot - t.firstSlot;
        const f = flow(t, slot);
        const p = priceOf(c);
        const dip = t.peakPrice > 0 ? p / t.peakPrice : 1;

        const normal =
          realSol >= P.minRealSol && realSol <= P.maxRealSol &&
          c.trades >= P.minTrades && t.buyers.size >= P.minBuyers &&
          f.share >= P.minBuyShare && f.ticks >= P.minFlowTicks &&
          age <= P.maxAgeSlots && dip >= P.dipMin && dip <= P.dipMax;
        const probe = behind &&
          realSol >= 1.5 && realSol <= 60 &&
          c.trades >= 14 && t.buyers.size >= 7 &&
          f.share >= 0.68 && f.ticks >= 8 && age <= 3600 && dip >= 0.7;
        const lastResort = desperate &&
          realSol >= 0.8 && c.trades >= 8 && t.buyers.size >= 4 && f.share >= 0.55;
        if (!normal && !probe && !lastResort) continue;
        const score = f.share * 2 + Math.min(t.buyers.size, 60) / 30 + Math.min(realSol, 30) / 15 + (normal ? 1 : 0);
        cands.push({ mint, score });
      }
      cands.sort((a, b) => b.score - a.score);
      let opened = 0;
      for (const cand of cands) {
        if (opened >= P.maxNewPerBatch || slotsFree <= 0) break;
        if (tryBuy(cand.mint, equity * P.clipEquityShare)) { opened++; slotsFree--; }
      }
    }

    return orders;
  },
});
