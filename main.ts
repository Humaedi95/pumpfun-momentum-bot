// SPDX-License-Identifier: MIT
// Pumpfun Momentum Bot — a disciplined paper-trading bot for pump.fun bonding curves.
//
// Strategy in one paragraph: watch every new curve from its CreateEvent, wait for
// early trades to prove real buying interest (price rising off its creation price
// with buy-side dominance), buy a small fixed size, and exit fast — take profit,
// cut losses, trail a peak, or walk away after a short max hold. Never all-in,
// never a completed curve, never a coin that already pumped far from creation.
// Everything is decided from replayed chain events only: no clock, no randomness,
// no network, so two runs produce byte-identical action logs.
//
// Paper trading only. No real keys, wallets, or network calls anywhere in this repo.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------------------
// Tunables (all in lamports / basis points / slots — nothing magic, just
// disciplined sizes picked so one round trip's edge clears its fees).
// ---------------------------------------------------------------------------

/** SOL spent per entry. A round trip costs ~105k lamports of tx fees per leg plus
 *  ~1.25% of the fill in curve fees, so a 0.02 SOL ticket needs only a few
 *  percent of gross move to clear its costs, while five open tickets risk at
 *  most 0.10 SOL of the 10 SOL bankroll. */
const BUY_SIZE_LAMPORTS = 20_000_000n; // 0.02 SOL

/** Only enter once the curve already holds this much real SOL, so the harness
 *  cap (1% of real reserves per mint per batch) lets the full ticket fill in
 *  one order. At 2 SOL of real reserves the price is only ~+6.7% off creation,
 *  so we are still early. */
const MIN_REAL_RESERVES_LAMPORTS = 2_000_000_000n; // 2 SOL

/** Entry window, in trades seen on the curve. Fewer trades: not enough signal.
 *  More trades: the early move is over and we would be chasing. */
const MIN_TRADES_TO_ENTER = 6;
const MAX_TRADES_TO_ENTER = 60;

/** Price vs creation price at entry: at least this much proof of momentum, and
 *  never this far — a coin already up 60% from creation is someone else's exit. */
const MIN_RISE_FROM_CREATE_BPS = 300; // +3%
const MAX_RISE_FROM_CREATE_BPS = 6000; // +60%

/** Momentum over the recent trades: price must still be climbing. */
const MOMENTUM_LOOKBACK_TRADES = 5;
const MIN_MOMENTUM_BPS = 200; // +2% over the lookback window

/** Buy-side dominance over the recent trades: most of the flow must be buys,
 *  and buy quote volume must beat sell quote volume. */
const DOMINANCE_LOOKBACK_TRADES = 8;
const MIN_BUY_SHARE_OF_TRADES = 6; // at least 6 of the last 8 trades are buys
const MIN_BUY_VOLUME_RATIO_BPS = 15000; // buy volume >= 1.5x sell volume

/** Exits. */
const TAKE_PROFIT_BPS = 2500; // +25% from our entry price
const STOP_LOSS_BPS = -1000; // -10% from our entry price
const TRAILING_DROP_BPS = 1200; // -12% from the peak since entry
const TRAILING_ARM_BPS = 1000; // trailing only arms once up +10%
const MAX_HOLD_SLOTS = 1500; // ~10 minutes of slots, then walk away
const REVERSAL_DROP_BPS = 800; // -8% from peak also exits (same as trailing, tighter)

/** Slippage we tolerate on a fill. Two slots of latency can move a hot curve,
 *  so 5% keeps fills landing instead of bouncing as rejected. */
const MAX_SLIPPAGE_BPS = 500;

/** Hard cap from the harness: never hold more than this many positions. */
const MAX_OPEN_POSITIONS = 5;

// ---------------------------------------------------------------------------
// Small exact helpers. Prices are ratios of bigints (virtual quote reserves /
// virtual token reserves); every comparison is cross-multiplied, no floats.
// ---------------------------------------------------------------------------

/** A price snapshot: quote reserves over token reserves. */
interface Price {
  quote: bigint;
  token: bigint;
}

/** (a - b) / b in basis points, truncated toward zero. */
function changeBps(now: Price, ref: Price): bigint {
  if (ref.quote <= 0n || ref.token <= 0n || now.token <= 0n) return 0n;
  const num = (now.quote * ref.token - ref.quote * now.token) * 10_000n;
  const den = ref.quote * now.token;
  return num / den;
}

/** True when a buy order for this mint is still in flight (decided, not yet
 *  filled/rejected). state.pending is keyed by client_id, so scan its values. */
function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "buy" && p.order.mint === mint) return true;
  }
  return false;
}

/** True when a sell order for this mint is still in flight. */
function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "sell" && p.order.mint === mint) return true;
  }
  return false;
}

/** Drop entry bookkeeping for buys that never landed (rejected or failed):
 *  no position and no buy in flight means the ticket died, so the mint may be
 *  considered again later instead of being blackholed by a stale entry.
 *  A mint we already held and exited keeps its traded flag: we spread across
 *  distinct mints instead of re-trading the same coin. */
function cleanupDeadEntries(state: BotState): void {
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !hasPendingBuy(state, mint)) {
      held.delete(mint);
      if (!everHeld.has(mint)) {
        const m = mints.get(mint);
        if (m !== undefined) m.traded = false;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Per-mint memory. Kept in insertion order (Map) and iterated in that order so
// decisions are deterministic run to run.
// ---------------------------------------------------------------------------

interface MintMemory {
  /** Price at the CreateEvent (null until we see the create). */
  createPrice: Price | null;
  /** Slot of the CreateEvent (null when first seen through a trade). */
  createdSlot: number | null;
  /** Recent trade prices, oldest first, capped at DOMINANCE_LOOKBACK_TRADES. */
  recentPrices: Price[];
  /** Recent trade sides, oldest first, capped the same way. */
  recentBuys: boolean[];
  /** Recent trade quote volumes (lamports), oldest first, capped the same way. */
  recentVolumes: bigint[];
  /** Trades seen on this curve. */
  trades: number;
  /** Have we already traded this mint once? We spread across many distinct
   *  mints instead of re-trading the same coin. */
  traded: boolean;
}

/** What we remember about a position we hold, keyed by mint. */
interface HeldInfo {
  /** Price at the moment our buy was decided (the reserves we saw then). */
  entryPrice: Price;
  /** Highest price seen since entry. */
  peakPrice: Price;
  /** Slot the buy was decided on. */
  entrySlot: number;
}

const mints = new Map<string, MintMemory>();
const held = new Map<string, HeldInfo>();
/** Mints we have actually held a position in (vs. buys that never landed). */
const everHeld = new Set<string>();

function memoryFor(mint: string): MintMemory {
  let m = mints.get(mint);
  if (m === undefined) {
    m = {
      createPrice: null,
      createdSlot: null,
      recentPrices: [],
      recentBuys: [],
      recentVolumes: [],
      trades: 0,
      traded: false,
    };
    mints.set(mint, m);
  }
  return m;
}

/** Record one trade into a mint's short memory, keeping the windows bounded. */
function recordTrade(m: MintMemory, price: Price, isBuy: boolean, volumeLamports: bigint): void {
  m.trades += 1;
  m.recentPrices.push(price);
  m.recentBuys.push(isBuy);
  m.recentVolumes.push(volumeLamports);
  while (m.recentPrices.length > DOMINANCE_LOOKBACK_TRADES) {
    m.recentPrices.shift();
    m.recentBuys.shift();
    m.recentVolumes.shift();
  }
}

/** Price change over the last MOMENTUM_LOOKBACK_TRADES trades, in bps. */
function recentMomentumBps(m: MintMemory): bigint {
  const n = m.recentPrices.length;
  if (n < MOMENTUM_LOOKBACK_TRADES + 1) return 0n;
  const now = m.recentPrices[n - 1];
  const back = m.recentPrices[n - 1 - MOMENTUM_LOOKBACK_TRADES];
  return changeBps(now, back);
}

/** Buy-side dominance of the recent window: [buy trade count, buy volume, sell volume]. */
function recentFlow(m: MintMemory): [number, bigint, bigint] {
  let buys = 0;
  let buyVol = 0n;
  let sellVol = 0n;
  for (let i = 0; i < m.recentBuys.length; i += 1) {
    if (m.recentBuys[i]) {
      buys += 1;
      buyVol += m.recentVolumes[i];
    } else {
      sellVol += m.recentVolumes[i];
    }
  }
  return [buys, buyVol, sellVol];
}

// ---------------------------------------------------------------------------
// The strategy: one batch, one decision.
// ---------------------------------------------------------------------------

function decideOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];

  // 0. Forget entries whose buys never landed, so a rejected ticket does not
  //    block the mint forever.
  cleanupDeadEntries(state);

  // 1. Fold this batch's events into memory first (state already applied them
  //    to its own curves; here we keep the strategy's own short windows).
  for (const event of batch.events) {
    if (event.event === "CreateEvent") {
      const m = memoryFor(event.mint);
      m.createdSlot = event.slot;
      m.createPrice = {
        quote: BigInt(event.virtual_quote_reserves),
        token: BigInt(event.virtual_token_reserves),
      };
    } else if (event.event === "TradeEvent") {
      const m = memoryFor(event.mint);
      recordTrade(
        m,
        {
          quote: BigInt(event.virtual_quote_reserves),
          token: BigInt(event.virtual_token_reserves),
        },
        event.is_buy,
        BigInt(event.sol_amount),
      );
    }
    // CompleteEvent: nothing to record; state.curves already marks it complete.
  }

  // 2. Exits first: manage what we hold before spending anything new.
  //    Marks carry the latest reserves for held mints; fall back to the
  //    curve state when a mark is absent.
  for (const [mint, holding] of state.positions) {
    everHeld.add(mint);
    if (hasPendingSell(state, mint)) continue; // an exit is already in flight
    const info = held.get(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue; // harness closes completes
    const price: Price = {
      quote: curve.virtual_quote_reserves,
      token: curve.virtual_token_reserves,
    };
    if (info === undefined) {
      // A position we hold without entry info (should not happen: our buys
      // record it — but a fill can land a batch after we decided). Anchor the
      // entry at our average cost instead of skipping the exit logic.
      held.set(mint, {
        entryPrice: price,
        peakPrice: price,
        entrySlot: state.slot,
      });
      continue;
    }
    // Track the peak since entry.
    if (changeBps(price, info.peakPrice) > 0n) info.peakPrice = price;

    const pnlBps = changeBps(price, info.entryPrice);
    const dropFromPeakBps = changeBps(price, info.peakPrice);
    const heldSlots = state.slot - info.entrySlot;
    const upFromEntry = pnlBps;

    let exit = false;
    if (upFromEntry >= TAKE_PROFIT_BPS) exit = true; // take profit
    else if (upFromEntry <= STOP_LOSS_BPS) exit = true; // tight stop
    else if (upFromEntry >= TRAILING_ARM_BPS && dropFromPeakBps <= -TRAILING_DROP_BPS) exit = true; // give back gains
    else if (dropFromPeakBps <= -REVERSAL_DROP_BPS && upFromEntry >= 0n) exit = true; // reversal off the peak
    else if (heldSlots >= MAX_HOLD_SLOTS) exit = true; // time is up

    if (exit) {
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      // Keep the held entry until the fill lands: the pending-sell guard
      // above stops a duplicate exit, and cleanupDeadEntries clears the
      // bookkeeping once the position is actually gone.
    }
  }

  // 3. Entries: only for mints that traded in this batch, only while we have a
  //    free position slot, and only while free cash covers the ticket.
  //    Orders placed this batch are not in state.pending yet, so track the
  //    cash they commit and the mints they buy locally.
  const openPositions = state.committedPositionCount();
  const freeSlots = MAX_OPEN_POSITIONS - openPositions;
  if (freeSlots <= 0) return orders;
  let cashLeft = state.freeCashLamports() - state.txFeeLamports();
  if (cashLeft < BUY_SIZE_LAMPORTS) return orders;

  let entriesPlaced = 0;
  const buyingThisBatch = new Set<string>();
  for (const event of batch.events) {
    if (entriesPlaced >= freeSlots) break;
    if (event.event !== "TradeEvent") continue;
    const mint = event.mint;
    if (buyingThisBatch.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    if (hasPendingBuy(state, mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const m = mints.get(mint);
    if (m === undefined || m.traded) continue;
    if (m.createPrice === null) continue; // only trade curves we saw created
    if (m.trades < MIN_TRADES_TO_ENTER || m.trades > MAX_TRADES_TO_ENTER) continue;
    if (curve.real_quote_reserves < MIN_REAL_RESERVES_LAMPORTS) continue;

    const price: Price = {
      quote: curve.virtual_quote_reserves,
      token: curve.virtual_token_reserves,
    };
    // Momentum: rising off creation, but not already far gone.
    const riseBps = changeBps(price, m.createPrice);
    if (riseBps < MIN_RISE_FROM_CREATE_BPS || riseBps > MAX_RISE_FROM_CREATE_BPS) continue;
    // Still climbing over the last few trades.
    if (recentMomentumBps(m) < MIN_MOMENTUM_BPS) continue;
    // Buyers in control of the recent flow.
    const [buyCount, buyVol, sellVol] = recentFlow(m);
    if (buyCount < MIN_BUY_SHARE_OF_TRADES) continue;
    if (sellVol > 0n && buyVol * 10_000n < sellVol * BigInt(MIN_BUY_VOLUME_RATIO_BPS)) continue;

    // Size: the fixed ticket, capped by the harness per-mint cap and by the
    // cash still free after this batch's earlier buys.
    const cap = state.maxBuyLamports(mint);
    let size = BUY_SIZE_LAMPORTS;
    if (size > cap) size = cap;
    if (size > cashLeft) size = cashLeft;
    // A round trip only counts at 0.01 SOL; never send a ticket below it.
    if (size < 10_000_000n) continue;
    if (size <= 0n) continue;

    orders.push({
      side: "buy",
      mint,
      quote_lamports: size,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    // Remember the entry now; the fill confirms the position next batch.
    held.set(mint, { entryPrice: price, peakPrice: price, entrySlot: state.slot });
    m.traded = true;
    buyingThisBatch.add(mint);
    cashLeft -= size + state.txFeeLamports();
    entriesPlaced += 1;
  }

  return orders;
}

// ---------------------------------------------------------------------------
// Wire-up.
// ---------------------------------------------------------------------------

await runBot({
  onHello(state) {
    console.error(
      `pumpfun-momentum-bot: hello, capital ${state.hello.capital.lamports} lamports, ` +
        `max ${state.hello.caps.max_open_positions} positions, ` +
        `latency ${state.hello.latency_slots} slots`,
    );
  },
  onBatch(state, batch) {
    return decideOrders(state, batch);
  },
  onDone(state, done) {
    console.error(
      `pumpfun-momentum-bot: done (${done.reason}), ` +
        `cash ${state.cash} lamports, ${state.positions.size} positions left, ` +
        `${mints.size} mints seen`,
    );
  },
});
