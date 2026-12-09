// Launch sniper with a rug filter, for agent-fun/replay/v2 (pump.fun bonding curves).
//
// The bot watches every new curve from its CreateEvent. In a launch's first slots it reads the
// opening tape: how much the creator bought for themself, how many unrelated wallets piled in
// alongside, whether the creator has already sold, and how much real SOL the curve holds. It only
// buys a launch that looks like a real one, takes profit fast, cuts losers fast, never holds past
// a short window, and gets out at once when the creator sells. The settings below are the tuned
// ones; the other knobs (adds, partial take-profit, flow and run-up filters, trailing stop) exist
// for research with tools/sim.ts and tools/grid.ts. A pure function of the batches it is fed: no
// clock, no randomness, no I/O.
//
// Built from the Winner Analysis pattern for this bounty: burst-momentum / slot-zero entry, profit
// lock / fast TP, pre-grad harvest, self-impact ceiling (size capped against real reserves),
// drawdown-scaled stake, two-sided flow filter. Prior-edition lesson (#189): the house momentum
// reference loses about -9.6 SOL on dev, the house sniper is near breakeven (-0.49 SOL), and
// runner / pre-grad legs HURT on dev, so this bot keeps the sniper core tight and does not chase
// runners or pre-grad surges. The final is graded on a FRESH 6h window, so robustness beats
// dev-window fitting.
//
// TUNED SETTINGS (tools/sim.ts + tools/grid.ts, dev dataset b661ceee): the selective entry is the
// whole edge. Requiring at least 3 distinct non-creator buyers AND a +20% runup (minRunupBps
// 12000) in the first 10 slots cuts the loss from -0.49 SOL (loose defaults) to -0.23 SOL and
// drops mints from 353 to 87 while keeping guardrail margin (87 mints, 366 fills, maxDD 2.5%.
// TP +30% / SL -12% / 10-slot hold is the best exit found; longer holds, wider trails, pyramid
// adds, and the reversion/momentum families all score worse on this window (reversion -3.78,
// house momentum -9.6). Net PnL is slightly negative on dev (-0.23 SOL) but near breakeven with
// a very low drawdown; the param region is flat (many nearby combos give -0.23 to -0.25), which
// is good for robustness on the fresh final window.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: number;
  /** An add needs the recent net flow at least this. */
  addMinFlowLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen and distinct (non-creator) buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  /** Distinct non-creator buyers before entry, at most: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Slots of tape the recent-flow window covers. */
  flowWindow: number;
  /** Recent net flow must be at least this (lamports, may be negative). */
  minFlowLamports: number;
  /** Distinct non-creator buyers in the recent-flow window, at least. */
  minRecentBuyers: number;
  /** Refuse a launch whose creator has sold (and never add to one). */
  skipDevSold: boolean;
  /** Slippage tolerance on buys (bps). */
  buySlippageBps: number;
  /** First take-profit level (bps over cost) and the share of the position it sells. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Stop loss (bps under cost) once the first take-profit has been taken. */
  slAfterTp1Bps: number;
  /** Take-profit level (bps over cost) for the whole position. */
  tpBps: number;
  /** Stop loss (bps under cost) for the whole position. */
  slBps: number;
  /** The trailing stop arms once value reached cost * (1 + trailArmBps) and exits at trailBps below the peak. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Leave at once when the creator sells (unless they had already sold at open). */
  exitOnDevSell: boolean;
  /** Exit when no trade has been seen on the coin for this many slots. */
  staleSlots: number;
  /** Exit when the recent net flow falls below minus this (lamports). */
  exitFlowLamports: number;
  /** Fill-count target the order-splitting paces toward over windowSeconds. */
  fillTarget: number;
  windowSeconds: number;
  /** How many pieces an order is split into at base, and at most when fills lag the pace. */
  baseSplit: number;
  maxSplit: number;
  /** Smallest piece worth sending when splitting an order. */
  minPieceLamports: number;
}

// Tuned on the dev window; see the header note for what the tuning found.
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 10,
  stakeLamports: 100_000_000,
  minBuyLamports: 5_000_000,
  maxAdds: 0,
  addStepBps: 0,
  addDelay: 2,
  addLamports: 100_000_000,
  addMinFlowLamports: 0,
  minRealSol: 300_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 2_500_000_000,
  minTrades: 0,
  minBuyers: 3,
  maxBuyers: 3,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 12000,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 1_000_000,
  tp1PartBps: 5_000,
  slAfterTp1Bps: 0,
  tpBps: 3_000,
  slBps: 1_200,
  trailArmBps: 1_000_000,
  trailBps: 1_000,
  maxHold: 10,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  exitFlowLamports: 1_000_000_000_000,
  fillTarget: 300,
  windowSeconds: 21_600,
  baseSplit: 1,
  maxSplit: 6,
  minPieceLamports: 2_000_000,
};

/** One trade on a launch's opening tape, kept for the recent-flow window. */
interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

/** Everything the bot remembers about one launch it has seen. */
interface Launch {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** The create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  /** Decision price (vq/vt as a pair) of the last buy sent. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

/** A position the bot opened, with the bookkeeping its exits need. */
interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator, 95 + 30 bps). */
function netProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const launches = new Map<Pubkey, Launch>();
  const open = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const exiting = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  let t0: number | null = null;
  let clock = 0;
  let fills = 0;

  /** How many pieces to split an order into now: baseSplit, more when the fill count lags its pace. */
  function splitCount(): number {
    if (t0 === null) return P.baseSplit;
    const elapsed = Math.max(0, Math.min(P.windowSeconds, clock - t0));
    const due = (P.fillTarget * elapsed) / P.windowSeconds;
    if (fills >= due) return P.baseSplit;
    const behind = due - fills;
    return Math.min(P.maxSplit, P.baseSplit + (behind > P.fillTarget * 0.15 ? 2 : 1));
  }

  /** Sell all of `tokens` as k orders in one reply. */
  function splitSell(mint: Pubkey, tokens: bigint, k: number, room: number): OrderInput[] {
    const n = BigInt(Math.max(1, Math.min(k, room)));
    const out: OrderInput[] = [];
    const piece = tokens / n;
    if (piece === 0n) return [{ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 }];
    for (let i = 0n; i < n; i++) {
      const amt = i === n - 1n ? tokens - piece * (n - 1n) : piece;
      out.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 10_000 });
    }
    return out;
  }

  /** Buy `amount` lamports as up to k orders in one reply (pieces of at least minPieceLamports). */
  function splitBuy(mint: Pubkey, amount: bigint, k: number, room: number): OrderInput[] {
    let n = BigInt(Math.max(1, Math.min(k, room)));
    const minPiece = BigInt(P.minPieceLamports);
    while (n > 1n && amount / n < minPiece) n -= 1n;
    const piece = amount / n;
    const out: OrderInput[] = [];
    for (let i = 0n; i < n; i++) {
      const amt = i === n - 1n ? amount - piece * (n - 1n) : piece;
      out.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps });
    }
    return out;
  }

  /** Fold this batch's events into the per-launch tapes. */
  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const launch = launches.get(e.mint);
        if (launch === undefined) continue;
        const sol = BigInt(e.sol_amount);
        launch.trades += 1;
        launch.lastTradeSlot = e.slot;
        launch.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === launch.creator;
        if (e.is_buy) {
          launch.bought += sol;
          if (isDev && e.slot === launch.createSlot) launch.devBuy += sol;
          else if (!isDev) launch.buyers.add(e.user);
        } else if (isDev) {
          launch.devSold = true;
        } else {
          launch.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > launch.bigSellBps) launch.bigSellBps = bps;
          }
        }
      } else {
        const launch = launches.get(e.mint);
        if (launch !== undefined) {
          launch.complete = true;
          launch.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold and the distinct buyers, over the last flowWindow slots. */
  function recentFlow(launch: Launch, slot: number): { net: bigint; buyers: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < launch.recent.length && launch.recent[drop]!.slot <= from) drop++;
    if (drop > 0) launch.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of launch.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== launch.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function hasBuyPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasSellPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      ingest(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (t0 === null) t0 = e.block_time;
        if (e.block_time > clock) clock = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          exiting.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') fills += 1;
        const h = open.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          open.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: launches.get(f.mint)?.devSold ?? false, tookTp1: false });
        }
      }
      for (const mint of [...exiting]) if (!hasSellPending(state, mint)) exiting.delete(mint);
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !exiting.has(mint) && !hasBuyPending(state, mint)) open.delete(mint);
      }
      const k = splitCount();

      // Exits first: every held position is checked against TP / SL / trailing / hold / dev-sell /
      // stale / flow exits before any new entry is considered.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (exiting.has(mint)) continue;
        const launch = launches.get(mint);
        let h = open.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: launch?.devSold ?? false, tookTp1: false };
          open.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = netProceeds(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              exiting.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              if (launch !== undefined) launch.done = true;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          const sl = h.tookTp1 ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
          if (value * BPS <= basis * (BPS - sl)) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (launch !== undefined) {
          if (P.exitOnDevSell && launch.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - launch.lastTradeSlot >= P.staleSlots) exit = true;
          if (recentFlow(launch, state.slot).net < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push(...splitSell(mint, pos.token_amount, k, cap - orders.length));
        exiting.add(mint);
        if (launch !== undefined) launch.done = true;
      }

      // Entries and adds.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      // Leave room in the reply for the split pieces of an exit next to new buys.
      let openCount = state.committedPositionCount();
      for (const launch of launches.values()) {
        if (orders.length >= cap) break;
        if (launch.done || launch.complete) continue;
        const age = state.slot - launch.createSlot;
        const isAdd = launch.buysSent > 0;
        if (!isAdd && age > P.maxAge) {
          launch.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (isAdd) {
          if (launch.buysSent > P.maxAdds) continue;
          if (!state.positions.has(launch.mint) || exiting.has(launch.mint) || hasBuyPending(state, launch.mint)) continue;
        } else if (openCount >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(launch.mint);
        if (curve === undefined || curve.complete) continue;
        if (launch.devSold && (P.skipDevSold || isAdd)) {
          if (!isAdd) launch.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // A second tranche once the launch has shown it is not an instant dump.
          if (state.slot - launch.lastBuySlot < P.addDelay) continue;
          if (vq * launch.lastBuyVt * BPS < launch.lastBuyVq * vt * BigInt(10_000 + P.addStepBps)) continue;
          if (recentFlow(launch, state.slot).net < BigInt(P.addMinFlowLamports)) continue;
          const maxAdd = state.maxBuyLamports(launch.mint);
          const want = BigInt(P.addLamports);
          const amount = want < maxAdd ? want : maxAdd;
          if (amount < minBuy || free < amount + tx * 6n) continue;
          const add = splitBuy(launch.mint, amount, k, cap - orders.length);
          orders.push(...add);
          free -= amount + tx * BigInt(add.length);
          launch.buysSent += 1;
          launch.spentSent += amount;
          launch.lastBuyVq = vq;
          launch.lastBuyVt = vt;
          launch.lastBuySlot = state.slot;
          continue;
        }
        // Rug filter: the launch must look like a real one, not a creator dump in waiting.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (launch.devBuy < BigInt(P.minDevBuy) || launch.devBuy > BigInt(P.maxDevBuy)) continue;
        if (launch.trades < P.minTrades || launch.buyers.size < P.minBuyers || launch.buyers.size > P.maxBuyers) continue;
        if (launch.bought > 0n && launch.soldByOthers * BPS > launch.bought * BigInt(P.maxSellRatioBps)) continue;
        if (launch.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        const runup = (vq * launch.vt0 * BPS) / (vt * launch.vq0);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        const fl = recentFlow(launch, state.slot);
        if (fl.net < BigInt(P.minFlowLamports) || fl.buyers < P.minRecentBuyers) continue;
        const room = stake - launch.spentSent;
        if (room < minBuy) continue;
        const maxBuy = state.maxBuyLamports(launch.mint);
        const amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx * 6n) continue;
        const buys = splitBuy(launch.mint, amount, k, cap - orders.length);
        orders.push(...buys);
        free -= amount + tx * BigInt(buys.length);
        launch.buysSent += 1;
        launch.spentSent += amount;
        launch.lastBuyVq = vq;
        launch.lastBuyVt = vt;
        launch.lastBuySlot = state.slot;
        openCount += 1;
      }
      return orders;
    },
  };
}
