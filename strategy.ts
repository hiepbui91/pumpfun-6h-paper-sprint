// Flash-snipe: an early-entry paper trader for the pump.fun bonding-curve replay.
//
// Read of the dev window (24h of pump.fun chain data, ~128k events):
//   - A fresh coin's whole pump usually plays out within the first few dozen slots
//     after its CreateEvent. By the time a 30-slot momentum window confirms a 5%+
//     rise, the top is already in and the price decays back toward launch. So this
//     bot buys BEFORE the run, while the price is still hugging launch, and only
//     when the very first trades already show genuine dispersed buying.
//   - Most coins never run at all, so every ticket is kept small and every exit is
//     fast. One bad coin can cost at most a few percent of one small stake.
//   - Fees set the floor: ~1.25% curve fee each way plus 0.000105 SOL of tx fees
//     per order. A round trip on a 0.012 SOL ticket needs roughly +5% just to break
//     even, which is why the take-profit sits well above that and the stop sits
//     just below it, and why no ticket is ever sent below 0.012 SOL: the guardrail
//     counts only round trips of at least 0.01 SOL, so a sub-0.01 buy would burn
//     fees for nothing.
//
// Entry checklist for a fresh coin (all must hold on the deciding batch):
//   * age since CreateEvent <= maxAgeSlots (the pump window);
//   * price still within [minRel, 1 + maxUp] of its launch price (never chase a
//     coin that already ran, never catch one already fading);
//   * at least minBuys buy trades from at least minBuyers distinct wallets, with
//     net inflow >= minNetSol since launch (real dispersed demand, not one wallet);
//   * real SOL reserves >= minRqSol and the 1%-of-reserve size cap allows at
//     least 0.012 SOL, so the round trip counts toward the 20-coin guardrail;
//   * a free open-position slot and room under the exposure cap.
//
// Exits (first trigger wins, whole position, sell at max slippage so the exit
// itself is never refused on price): take-profit, hard stop-loss, a trailing
// stop that arms once the position is up trailArm and then trails by `trail`,
// a dump exit when net flow over the last fadeWindow slots turns sharply
// negative, and a hard max-hold timeout. A coin that ran away or faded before
// entry is marked done and never revisited (base setting); the reenter variant
// allows one second entry if the price comes back to launch with fresh flow.
//
// Deterministic by construction: no clock, no randomness, no environment reads;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface FlashParams {
  /** Buy trades seen since the CreateEvent before an entry is allowed. */
  minBuys: number;
  /** Distinct buying wallets seen since the CreateEvent. */
  minBuyers: number;
  /** Net buy SOL (buys minus sells) since the CreateEvent. */
  minNetSol: number;
  /** Entry only within this many slots after the CreateEvent. */
  maxAgeSlots: number;
  /** Entry only while price <= launch price * (1 + maxUp). */
  maxUp: number;
  /** Entry only while price >= launch price * minRel. */
  minRel: number;
  /** Minimum real SOL reserves at entry. */
  minRqSol: number;
  /** SOL staked in one coin (the 1% reserve cap usually binds first). */
  stakeSol: number;
  /** Smallest buy worth sending; also the guardrail floor (must exceed 0.01). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell all once close value >= cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell all once close value <= cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once close value >= cost * (1 + trailArm). */
  trailArm: number;
  /** Once armed, sell when close value falls this far below its peak. */
  trail: number;
  /** Exit after this many slots held. */
  maxHoldSlots: number;
  /** Net SOL over the fade window that triggers a dump exit. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Most SOL at cost across all open positions at once. */
  maxExposureSol: number;
  /** Allow one second entry per coin after an exit (false = one shot only). */
  reenter: boolean;
}

export const DEFAULT_PARAMS: FlashParams = {
  minBuys: 3,
  minBuyers: 3,
  minNetSol: 0.1,
  maxAgeSlots: 150,
  maxUp: 0.18,
  minRel: 1.0,
  minRqSol: 0.5,
  stakeSol: 0.1,
  minBuySol: 0.0105,
  buySlipBps: 10_000,
  takeProfit: 0.2,
  stopLoss: 0.06,
  trailArm: 0.06,
  trail: 0.05,
  maxHoldSlots: 60,
  fadeWindow: 10,
  fadeNetSol: -1,
  maxExposureSol: 0.5,
  reenter: false,
};

const LAMPORTS = 1e9;
/** Bonding-curve fee taken on each side, as a share of the quote amount. */
const CURVE_FEE = 0.0125;

interface CoinTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface WatchedCoin {
  born: number | null;
  launchPrice: number;
  tape: CoinTrade[];
  /** Entry decided (entered, ran away, or faded): never consider again, unless reenter. */
  closed: boolean;
  entries: number;
}

interface OpenTrade {
  openedSlot: number;
  peakValue: number;
  investedSol: number;
  wantsOut: boolean;
  sawFill: boolean;
}

export function createFlashStrategy(p: FlashParams = DEFAULT_PARAMS): Bot {
  const book = new Map<Pubkey, WatchedCoin>();
  const open = new Map<Pubkey, OpenTrade>();

  const watch = (mint: Pubkey): WatchedCoin => {
    let w = book.get(mint);
    if (w === undefined) {
      w = { born: null, launchPrice: 0, tape: [], closed: false, entries: 0 };
      book.set(mint, w);
    }
    return w;
  };

  /** What `tokens` would fetch right now, in SOL, after curve and tx fees. */
  const exitValueSol = (state: BotState, mint: Pubkey, tokens: bigint, txSol: number): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    const n = Number(tokens);
    if (vt + n <= 0) return 0;
    return ((n * vq) / (vt + n) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
  };

  /** Net SOL flow (buys minus sells) on a coin over the last `w` slots. */
  const recentFlow = (w: WatchedCoin, now: number, window: number): number => {
    let net = 0;
    for (let i = w.tape.length - 1; i >= 0; i--) {
      const tr = w.tape[i]!;
      if (tr.slot <= now - window) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const touched = new Set<Pubkey>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const w = watch(e.mint);
          w.born = e.slot;
          w.launchPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const w = watch(e.mint);
          w.tape.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
          });
          touched.add(e.mint);
        }
      }
      // Tapes only need the entry window plus the fade window.
      const keepFor = Math.max(p.maxAgeSlots, p.fadeWindow) + 5;
      for (const mint of touched) {
        const w = book.get(mint)!;
        let cut = 0;
        while (cut < w.tape.length && w.tape[cut]!.slot <= now - keepFor) cut++;
        if (cut > 0) w.tape.splice(0, cut);
      }

      const inFlight = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        inFlight.set(po.order.mint, (inFlight.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const batchCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // --- Exits first: a slot freed here can be re-entered on the same batch. ---
      for (const [mint, trade] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!inFlight.has(mint)) {
            open.delete(mint);
            const w = watch(mint);
            if (trade.sawFill && !p.reenter) w.closed = true;
          }
          continue;
        }
        trade.sawFill = true;
        if (curve === undefined || curve.complete) continue;
        const value = exitValueSol(state, mint, pos.token_amount, txSol);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > trade.peakValue) trade.peakValue = value;
        let leave = trade.wantsOut;
        const w = watch(mint);
        if (!leave && value >= cost * (1 + p.takeProfit)) leave = true;
        if (!leave && value <= cost * (1 - p.stopLoss)) leave = true;
        if (!leave && trade.peakValue >= cost * (1 + p.trailArm) && value <= trade.peakValue * (1 - p.trail)) leave = true;
        if (!leave && recentFlow(w, now, p.fadeWindow) <= p.fadeNetSol) leave = true;
        if (!leave && now - trade.openedSlot > p.maxHoldSlots) leave = true;
        if (!leave) continue;
        trade.wantsOut = true;
        let sellFlying = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellFlying = true;
        }
        if (sellFlying) continue;
        if (orders.length >= batchCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Entries: one small flash snipe per fresh coin with real early buy flow. ---
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, trade] of open) {
        exposure += Math.max(trade.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of touched) {
        if (orders.length >= batchCap) break;
        if (freeSlots <= 0 || exposure >= p.maxExposureSol) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (open.has(mint) || inFlight.has(mint)) continue;
        const w = book.get(mint)!;
        if (w.closed || (!p.reenter && w.entries > 0)) continue;
        if (p.reenter && w.entries >= 2) continue;
        if (w.born === null || w.launchPrice <= 0) continue;
        const age = now - w.born;
        if (age > p.maxAgeSlots) {
          w.closed = true;
          continue;
        }
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rel = price / w.launchPrice;
        if (rel > 1 + p.maxUp) {
          // Already ran without us: never chase it.
          w.closed = true;
          continue;
        }
        if (rel < p.minRel) {
          // Fading before we got in: the surge is over.
          w.closed = true;
          continue;
        }
        let buys = 0;
        let net = 0;
        const buyers = new Set<string>();
        for (const tr of w.tape) {
          if (tr.buy) {
            buys++;
            buyers.add(tr.user);
            net += tr.sol;
          } else {
            net -= tr.sol;
          }
        }
        if (buys < p.minBuys || buyers.size < p.minBuyers || net < p.minNetSol) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        freeSol -= amount + txSol;
        exposure += amount;
        freeSlots--;
        open.set(mint, { openedSlot: now, peakValue: 0, investedSol: amount, wantsOut: false, sawFill: false });
        w.entries++;
      }
      return orders;
    },
  };
}
