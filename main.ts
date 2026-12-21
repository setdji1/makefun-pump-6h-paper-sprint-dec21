// Momentum scale-in paper trader for the pump.fun replay harness.
//
// Idea, from studying the dev window: coins that have already pulled in a
// meaningful amount of real SOL (roughly 14+ SOL on the curve) while still
// young tend to keep running toward completion often enough that buying the
// continuation beats the ~1.25%-per-side curve fees, while tiny early coins
// cannot absorb a stake big enough to matter (each batch's buy is capped at
// 1% of real reserves). So this bot:
//   * waits for a young coin to prove demand (real reserves + net buy flow),
//   * buys the per-batch cap, then scales in with further capped buys in
//     later batches while the position is healthy and reserves keep growing,
//   * exits on a take-profit, a stop-loss, a trailing give-back from the
//     peak mark, staleness, or a maximum holding time in slots.
// Everything is decided from the hello/batch stream alone: no clock, no
// randomness, no network, so the two grading executions agree byte for byte.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry gates.
const MIN_REAL_SOL = 14; // real reserves needed before a first buy
const LATE_MIN_REAL_SOL = 10; // relaxed late in the window to reach 20 coins
const MAX_REAL_SOL = 72; // past this the curve is nearly complete; skip
const MAX_AGE_SLOTS = 1_500; // only young coins (about 10 minutes)
const MIN_BUYERS = 15; // distinct buyers seen on the coin
const LATE_MIN_BUYERS = 8;
const MAX_DIP_FROM_PEAK = 0.12; // do not catch a coin already rolling over

// Sizing. A single batch buy may spend at most 1% of real reserves, so a
// position is built over several batches, each order respecting the cap.
const FIRST_BUY_CAP_SOL = 0.3;
const ADD_BUY_CAP_SOL = 0.35;
const MAX_POSITION_COST_SOL = 1.1;
const MAX_TOTAL_COST_SOL = 3.4;
const MAX_ADDS = 6;
const ADD_EVERY_SLOTS = 25;

// Exits, as mark-to-cost ratios.
const TAKE_PROFIT = 1.45;
const STOP_LOSS = 0.82;
const TRAIL_ARM = 1.25; // trailing exit arms once up 25%
const TRAIL_GIVEBACK = 0.85; // ...and fires on a 15% give-back from peak
const MAX_HOLD_SLOTS = 2_250;
const STALE_SLOTS = 375;

const BUY_SLIPPAGE_BPS = 1_500;
const SELL_SLIPPAGE_BPS = 2_000;

interface CoinStats {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  buyers: Set<string>;
  peakPrice: number;
  lastTradeSlot: number;
  flow: number; // decayed net buy volume, SOL
  flowSlot: number;
}

interface PositionMeta {
  firstBuySlot: number;
  lastAddSlot: number;
  adds: number;
  peakRatio: number;
  selling: boolean;
}

const coins = new Map<string, CoinStats>();
const meta = new Map<string, PositionMeta>();
const traded = new Set<string>(); // mints we have bought (round-trip count)
const exited = new Set<string>(); // mints we have sold; never re-enter
let firstSlot: number | null = null;

function statsFor(mint: string): CoinStats {
  let s = coins.get(mint);
  if (!s) {
    s = {
      createdSlot: null,
      creator: null,
      creatorSold: false,
      buyers: new Set(),
      peakPrice: 0,
      lastTradeSlot: -1,
      flow: 0,
      flowSlot: 0,
    };
    coins.set(mint, s);
  }
  return s;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's events into per-coin statistics.
    for (const e of batch.events) {
      const s = statsFor(e.mint);
      if (e.event === 'CreateEvent') {
        s.createdSlot = e.slot;
        s.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        touched.add(e.mint);
        const decay = Math.pow(0.5, Math.max(0, e.slot - s.flowSlot) / 120);
        s.flow *= decay;
        s.flowSlot = e.slot;
        const amount = Number(BigInt(e.quote_amount)) / SOL;
        s.flow += e.is_buy ? amount : -amount;
        if (e.is_buy && s.buyers.size < 400) s.buyers.add(e.user);
        if (!e.is_buy && s.creator !== null && e.user === s.creator) {
          s.creatorSold = true;
        }
        s.lastTradeSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > s.peakPrice) s.peakPrice = p;
      }
    }

    // Register fills so position metadata follows what actually filled.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        traded.add(f.mint);
        if (!meta.has(f.mint)) {
          meta.set(f.mint, {
            firstBuySlot: slot,
            lastAddSlot: slot,
            adds: 0,
            peakRatio: 1,
            selling: false,
          });
        }
      } else if (!f.client_id.startsWith('_')) {
        exited.add(f.mint);
        meta.delete(f.mint);
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // --- Exits first: free up position slots before considering entries. ---
    let totalCost = 0;
    for (const [, holding] of state.positions) {
      totalCost += Number(holding.cost_lamports) / SOL;
    }
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      const m = meta.get(mint);
      if (!curve || curve.complete || !m || m.selling) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const valueSol = (Number(holding.token_amount) * price) / SOL;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const ratio = valueSol / costSol;
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      const s = coins.get(mint);
      const stale = s !== undefined && slot - s.lastTradeSlot > STALE_SLOTS;
      const aged = slot - m.firstBuySlot > MAX_HOLD_SLOTS;
      const trailing = m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_GIVEBACK;
      if (
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        trailing ||
        aged ||
        (stale && ratio < 1.05)
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        m.selling = true;
        freeCash -= txFee;
      }
    }

    // --- Scale-ins on healthy positions whose reserves keep growing. ---
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      const m = meta.get(mint);
      if (!curve || curve.complete || !m || m.selling) continue;
      if (m.adds >= MAX_ADDS || slot - m.lastAddSlot < ADD_EVERY_SLOTS) continue;
      if (!touched.has(mint)) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (costSol >= MAX_POSITION_COST_SOL || totalCost >= MAX_TOTAL_COST_SOL) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = (Number(holding.token_amount) * price) / SOL / Math.max(costSol, 1e-9);
      if (ratio < 0.97 || ratio > 1.35) continue; // only add to a working trade
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.floor(ADD_BUY_CAP_SOL * SOL));
      const amount = cap < want ? cap : want;
      if (amount < 10_000_000n || freeCash < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      m.adds += 1;
      m.lastAddSlot = slot;
      totalCost += Number(amount) / SOL;
      freeCash -= amount + txFee;
    }

    // --- Fresh entries, strongest flow first among this batch's coins. ---
    // The 6-hour final window spans roughly 100k slots; only relax the
    // entry gates near its end if the 20-coin guardrail is still at risk.
    const late = elapsed > 75_000 && traded.size < 20;
    const minReal = late ? LATE_MIN_REAL_SOL : MIN_REAL_SOL;
    const minBuyers = late ? LATE_MIN_BUYERS : MIN_BUYERS;
    let openSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    const candidates: { mint: string; flow: number; realSol: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || exited.has(mint) || traded.has(mint)) continue;
      const curve = state.curves.get(mint);
      const s = coins.get(mint);
      if (!curve || curve.complete || !s) continue;
      if (s.createdSlot === null || slot - s.createdSlot > MAX_AGE_SLOTS) continue;
      if (s.creatorSold || s.buyers.size < minBuyers) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < minReal || realSol > MAX_REAL_SOL) continue;
      if (s.flow <= 0) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (s.peakPrice > 0 && price < s.peakPrice * (1 - MAX_DIP_FROM_PEAK)) continue;
      candidates.push({ mint, flow: s.flow, realSol });
    }
    candidates.sort((a, b) => b.flow - a.flow || b.realSol - a.realSol);
    for (const c of candidates) {
      if (orders.length >= maxOrders || openSlots <= 0) break;
      if (totalCost >= MAX_TOTAL_COST_SOL) break;
      const cap = state.maxBuyLamports(c.mint);
      const want = BigInt(Math.floor(FIRST_BUY_CAP_SOL * SOL));
      const amount = cap < want ? cap : want;
      if (amount < 10_000_000n || freeCash < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      openSlots -= 1;
      totalCost += Number(amount) / SOL;
      freeCash -= amount + txFee;
    }

    return orders;
  },
});
