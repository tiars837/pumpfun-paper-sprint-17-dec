// Pump.fun 6H Paper Sprint bot.
//
// Idea: the only edge a paper bot has on a bonding curve is entering a brand
// new coin before the crowd marks it up, in a size the curve can absorb, and
// leaving mechanically. Fees (about 1.25% each way plus a fixed tx fee) mean
// a round trip needs roughly a 4% favourable move just to break even, so the
// bot is picky about entries and ruthless about exits.
//
// Entry (all must hold):
//   - coin created at most ENTRY_AGE_SLOTS ago (we saw its CreateEvent, so we
//     know the creation price exactly);
//   - spot price at most ENTRY_MAX_RISE above the creation price;
//   - at least ENTRY_MIN_BUYERS distinct wallets have bought (real demand,
//     not just the creator's own first buy);
//   - the creator has not sold any of it;
//   - the size cap (1% of real SOL reserve) allows at least MIN_BUY_SOL, so
//     the round trip counts toward the 20-coin guardrail; we spend the cap,
//     at most MAX_BUY_SOL.
// One buy per coin, never a top-up. At most 5 open positions (harness cap).
//
// Exit (any one fires, sell everything):
//   - stop loss: estimated proceeds down STOP_LOSS from cost;
//   - trailing: once proceeds peaked at least TRAIL_ARM above cost, sell when
//     they fall to TRAIL_KEEP of that peak;
//   - time: held TIME_EXIT_SLOTS without ever reaching TIME_EXIT_GAIN.
//
// Pace guardrail: the final window is 6 hours (about 54,000 slots) and needs
// 20 round trips of at least 0.01 SOL. If completed round trips plus open
// positions fall behind one per PACE_SLOTS, entry rules loosen (older coins,
// higher rise, fewer buyers) until the pace recovers. Rejected orders cost
// nothing, so buy slippage is set tight enough to refuse a fill that already
// ran away during the 2-slot latency; sell slippage is wide so exits land.
//
// Fully deterministic: decisions depend only on hello/batch state (slot,
// orders, fills), never on the clock or randomness.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// Entry rules (strict book).
const ENTRY_AGE_SLOTS = 100;
const ENTRY_MAX_RISE = 1.08; // spot <= 1.08 x creation price
const ENTRY_MIN_BUYERS = 5;
// Loosened entry rules while behind pace.
const LOOSE_AGE_SLOTS = 250;
const LOOSE_MAX_RISE = 1.15;
const LOOSE_MIN_BUYERS = 3;
// Sizing.
const MAX_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL
const MIN_BUY_LAMPORTS = 10_500_000n; // 0.0105 SOL: round trip must clear 0.01
// Exits.
const STOP_LOSS = 0.95; // proceeds <= 95% of cost
const TRAIL_ARM = 1.15; // peak proceeds >= 115% of cost arms the trail
const TRAIL_KEEP = 0.9; // sell at 90% of peak proceeds
const TIME_EXIT_SLOTS = 3600;
const TIME_EXIT_GAIN = 1.15;
// Pace: one round trip per this many slots keeps 20 in a 6h window with room.
const PACE_SLOTS = 4200;
// Slippage guards (bps). Rejected orders are free.
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 5000;
// Curve fee estimate for proceeds: protocol + creator fallback, 125 bps.
const FEE_KEEP = 0.9875;

interface CoinInfo {
  createdSlot: number;
  createPrice: number; // virtual quote per virtual token at creation
  creator: string;
  buyers: Set<string>;
  creatorSold: boolean;
}

interface HeldInfo {
  entrySlot: number;
  peakProceeds: number; // best estimated proceeds / cost ratio seen
  sellPending: boolean;
}

const coins = new Map<string, CoinInfo>();
const bought = new Set<string>();
const held = new Map<string, HeldInfo>();
let firstSlot: number | null = null;
let roundTrips = 0;

function spotPrice(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Estimated SOL proceeds of selling the whole position now, over cost. */
function proceedsRatio(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const price = spotPrice(state, mint);
  if (!pos || price === null || pos.cost_lamports === 0n) return null;
  const gross = Number(pos.token_amount) * price;
  const net = gross * FEE_KEEP - Number(state.txFeeLamports());
  return net / Number(pos.cost_lamports);
}

function trackEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const vt = Number(e.virtual_token_reserves);
      coins.set(e.mint, {
        createdSlot: e.slot,
        createPrice: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
        creator: e.creator,
        buyers: new Set(),
        creatorSold: false,
      });
    } else if (e.event === 'TradeEvent') {
      const info = coins.get(e.mint);
      if (!info) continue;
      if (e.is_buy) info.buyers.add(e.user);
      else if (e.user === info.creator) info.creatorSold = true;
    }
  }
}

function trackFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.side === 'sell' && f.status === 'filled') {
      roundTrips += 1;
      held.delete(f.mint);
    }
    if (f.side === 'sell' && f.status !== 'filled') {
      const h = held.get(f.mint);
      if (h) h.sellPending = false;
    }
  }
  // Drop tracking for positions the harness closed itself (complete/flatten).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: batch.slot, peakProceeds: 0, sellPending: false };
      held.set(mint, h);
    }
    if (h.sellPending) continue;
    const ratio = proceedsRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > h.peakProceeds) h.peakProceeds = ratio;
    const age = batch.slot - h.entrySlot;
    const stop = ratio <= STOP_LOSS;
    const trail = h.peakProceeds >= TRAIL_ARM && ratio <= h.peakProceeds * TRAIL_KEEP;
    const stale = age >= TIME_EXIT_SLOTS && h.peakProceeds < TIME_EXIT_GAIN;
    if (stop || trail || stale) {
      h.sellPending = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  if (firstSlot === null) firstSlot = batch.slot;
  const elapsed = batch.slot - firstSlot;
  const behindPace = roundTrips + state.committedPositionCount() < elapsed / PACE_SLOTS;
  const maxAge = behindPace ? LOOSE_AGE_SLOTS : ENTRY_AGE_SLOTS;
  const maxRise = behindPace ? LOOSE_MAX_RISE : ENTRY_MAX_RISE;
  const minBuyers = behindPace ? LOOSE_MIN_BUYERS : ENTRY_MIN_BUYERS;

  // Candidates in event order (the order their trades arrived this batch),
  // which keeps the choice deterministic.
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (orders.length >= 16) break;
    if (e.event !== 'TradeEvent' || !e.is_buy) continue;
    const mint = e.mint;
    if (seen.has(mint) || bought.has(mint)) continue;
    seen.add(mint);
    const info = coins.get(mint);
    if (!info || info.creatorSold) continue;
    if (batch.slot - info.createdSlot > maxAge) continue;
    if (info.buyers.size < minBuyers) continue;
    const price = spotPrice(state, mint);
    if (price === null || info.createPrice <= 0) continue;
    if (price > info.createPrice * maxRise) continue;
    if (state.committedPositionCount() + orders.length >= state.hello.caps.max_open_positions) break;
    const cap = state.maxBuyLamports(mint);
    const size = cap < MAX_BUY_LAMPORTS ? cap : MAX_BUY_LAMPORTS;
    if (size < MIN_BUY_LAMPORTS) continue;
    if (size + state.txFeeLamports() > state.freeCashLamports()) continue;
    bought.add(mint);
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: size,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    trackEvents(batch);
    trackFills(state, batch);
    const exits = exitOrders(state, batch);
    const entries = entryOrders(state, batch);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
