// Strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev data says (event studies over every coin of the dev window): after the 1.25% curve fee
// on each side and the tx fees, no simple signal (reserve level, 1/10/50-slot momentum, dips, drawdown
// from the peak, age, buyer breadth, net flow, quiet gaps) has a positive mean forward return, and no
// stop / trailing / take-profit exit turns the fat right tail into a positive mean. So this bot does
// not chase volume. It does two things:
//
//  1. Probes: the ranking puts entries with a round trip of at least 0.01 SOL on at least 20 coins
//     above every entry without. Each probe buys PROBE_LAMPORTS of a quiet, established curve (no
//     recorded trade for a while: the price barely drifts over the few slots held) and sells it whole
//     as soon as the buy has landed, so a probe costs about its fees and nothing else.
//  2. A few bounded bets: one position at a time on a calm, deep, mid-curve coin trading a little
//     under its peak (the bucket whose drift is closest to zero), closed on a net take-profit, a stop
//     or a time limit. The bets stop for good once they have banked BET_TARGET or lost BET_LOSS_CAP.
//
// Deterministic by construction: no clock, no randomness, only insertion-ordered maps fed by batches.

export interface WireOrder {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

export interface Params {
  /** Coins to complete a qualifying round trip on (the bar is 20; the rest is margin). */
  probeTarget: number;
  /** Probe round trips in flight at once. */
  maxProbes: number;
  /** Slots without a recorded trade before a curve counts as quiet. */
  quietSlots: number;
  /** Real SOL a curve must hold to be probed (the 1% size cap must cover the probe). */
  probeMinRq: number;
  /** Slots since its CreateEvent before a curve may be probed. */
  probeMinAge: number;
  /** Bets: on or off, size and exits. */
  bets: boolean;
  betSol: number;
  betCapShare: number;
  betMinRq: number;
  betMaxRq: number;
  betMinAge: number;
  takeProfit: number;
  stopLoss: number;
  maxHold: number;
  betTarget: number;
  betLossCap: number;
  maxBets: number;
}

export const DEFAULT_PARAMS: Params = {
  probeTarget: 24,
  maxProbes: 2,
  quietSlots: 25,
  probeMinRq: 1.3,
  probeMinAge: 100,
  bets: true,
  betSol: 0.4,
  betCapShare: 0.98,
  betMinRq: 30,
  betMaxRq: 62,
  betMinAge: 200,
  takeProfit: 0.06,
  stopLoss: 0.25,
  maxHold: 500,
  betTarget: 0.016,
  betLossCap: 0.06,
  maxBets: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const PROBE_LAMPORTS = 10_200_000n;
const MIN_ROUND_TRIP = 10_000_000n;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number;
  complete: boolean;
  vq: number;
  vt: number;
  rq: number;
  lastSlot: number;
  peak: number;
  tape: Tick[];
  tries: number;
  probed: boolean;
}

interface Hold {
  kind: 'probe' | 'bet';
  opened: number;
  /** buying: buy in flight; held: tokens in the account; selling: sell in flight. */
  stage: 'buying' | 'held' | 'selling';
  spent: bigint;
}

interface Sent {
  mint: string;
  side: 'buy' | 'sell';
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const holds = new Map<string, Hold>();
  const sent = new Map<string, Sent>();
  const doneCoins = new Set<string>();
  let nextId = 1;
  let firstSlot = -1;
  let txFee = 105_000;
  let maxOpen = 5;
  let capBps = 100;
  let maxOrders = 16;
  let betPnl = 0;
  let betsDone = 0;

  const closeHold = (mint: string, h: Hold, proceeds: number): void => {
    if (h.kind === 'probe') {
      if (h.spent >= MIN_ROUND_TRIP) doneCoins.add(mint);
    } else {
      betPnl += (proceeds - Number(h.spent)) / LAMPORTS;
      betsDone++;
    }
    holds.delete(mint);
  };

  return {
    onHello(hello: any): void {
      txFee = Number(hello.fees.base_fee_lamports) + Number(hello.fees.priority_fee_lamports);
      maxOpen = hello.caps.max_open_positions;
      capBps = hello.caps.max_order_bps_of_real_reserve;
      maxOrders = hello.caps.max_orders_per_batch;
    },

    onBatch(batch: any): WireOrder[] {
      const now: number = batch.slot;
      if (firstSlot < 0) firstSlot = now;

      // 1. Fills since the last batch.
      for (const f of batch.fills) {
        const h = holds.get(f.mint);
        const mine = sent.get(f.client_id);
        sent.delete(f.client_id);
        if (h === undefined) continue;
        if (mine === undefined) {
          // A harness close (_complete_, _flatten_, _writeoff_): the position is gone.
          closeHold(f.mint, h, Number(f.quote_lamports));
          continue;
        }
        if (mine.side === 'buy') {
          if (f.status === 'filled') {
            h.stage = 'held';
            h.spent = BigInt(f.quote_lamports);
          } else {
            // Rejected (slippage, caps) or failed (tx): nothing was bought. A probe's coin may be
            // tried again, up to 3 times, so a thin window still reaches the 20-coin bar.
            const c = coins.get(f.mint);
            if (c !== undefined && h.kind === 'probe') {
              c.tries++;
              c.probed = false;
            }
            holds.delete(f.mint);
          }
        } else if (f.status === 'filled') {
          closeHold(f.mint, h, Number(f.quote_lamports));
        } else {
          h.stage = 'held';
        }
      }

      // 2. This slot's events.
      const traded: string[] = [];
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            created: e.slot,
            complete: false,
            vq: Number(e.virtual_quote_reserves ?? e.virtual_sol_reserves),
            vt: Number(e.virtual_token_reserves),
            rq: 0,
            lastSlot: e.slot,
            peak: 0,
            tape: [],
            tries: 0,
            probed: false,
          });
          continue;
        }
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        if (e.event === 'CompleteEvent') {
          c.complete = true;
          continue;
        }
        c.vq = Number(e.virtual_quote_reserves ?? e.virtual_sol_reserves);
        c.vt = Number(e.virtual_token_reserves);
        c.rq = Number(e.real_quote_reserves ?? e.real_sol_reserves) / LAMPORTS;
        c.lastSlot = e.slot;
        const price = c.vq / c.vt;
        if (price > c.peak) c.peak = price;
        c.tape.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user, price });
        if (c.tape.length > 400) c.tape.splice(0, 200);
        if (traded.length === 0 || traded[traded.length - 1] !== e.mint) traded.push(e.mint);
      }

      // 3. Positions as the account reports them.
      const tokensOf = new Map<string, string>();
      for (const pos of batch.account.positions) if (pos.token_amount !== '0') tokensOf.set(pos.mint, pos.token_amount);
      const marks = new Map<string, any>();
      for (const m of batch.marks) marks.set(m.mint, m);

      const orders: WireOrder[] = [];
      const push = (o: WireOrder): void => {
        orders.push(o);
        sent.set(o.client_id, { mint: o.mint, side: o.side });
      };

      // 4. Exits.
      for (const [mint, h] of holds) {
        if (h.stage !== 'held' || orders.length >= maxOrders) continue;
        const tokens = tokensOf.get(mint);
        const c = coins.get(mint);
        if (tokens === undefined || c === undefined || c.complete) continue;
        let exit = h.kind === 'probe';
        if (!exit) {
          const mk = marks.get(mint);
          const vq = mk ? Number(mk.virtual_quote_reserves) : c.vq;
          const vt = mk ? Number(mk.virtual_token_reserves) : c.vt;
          const t = Number(tokens);
          const value = ((t * vq) / (vt + t)) * (1 - CURVE_FEE) - txFee;
          const cost = Number(h.spent);
          // Take profit at the smallest gain that pays for the probes (betTarget, in SOL), or at the
          // percentage target if that comes first; stop on the loss limit or the time limit.
          const gain = value - cost;
          const won = gain >= (p.betTarget - betPnl) * LAMPORTS || value >= cost * (1 + p.takeProfit);
          exit = won || value <= cost * (1 - p.stopLoss) || now - h.opened > p.maxHold;
        }
        if (!exit) continue;
        h.stage = 'selling';
        push({ side: 'sell', client_id: `s${nextId++}`, mint, token_amount: tokens, max_slippage_bps: 10_000 });
      }

      // 5. Entries.
      let open = holds.size;
      let probes = 0;
      let betOpen = false;
      for (const h of holds.values()) {
        if (h.kind === 'probe') probes++;
        else betOpen = true;
      }

      // 5a. A bounded bet on a calm, deep curve a little under its peak.
      // Betting ends for good once half the target is banked (a win a little short of it still
      // covers the probes), the loss cap is hit or the bets are used up.
      const betsLive = p.bets && betPnl < p.betTarget / 2 && betPnl > -p.betLossCap && betsDone < p.maxBets;
      if (betsLive && !betOpen && open < maxOpen) {
        for (const mint of traded) {
          const c = coins.get(mint)!;
          if (c.complete || holds.has(mint) || orders.length >= maxOrders) continue;
          if (c.rq < p.betMinRq || c.rq > p.betMaxRq || now - c.created < p.betMinAge) continue;
          const price = c.vq / c.vt;
          const dd = price / c.peak - 1;
          if (dd > -0.03 || dd < -0.3) continue;
          let net = 0;
          let p10 = price;
          const buyers = new Set<string>();
          for (let i = c.tape.length - 1; i >= 0; i--) {
            const tk = c.tape[i]!;
            if (tk.slot <= now - 40) break;
            net += tk.buy ? tk.sol : -tk.sol;
            if (tk.buy) buyers.add(tk.user);
            if (tk.slot > now - 10) p10 = tk.price;
          }
          if (buyers.size < 4 || net < 0) continue;
          const r10 = price / p10 - 1;
          if (r10 > 0.08 || r10 < -0.08) continue;
          const cap = (c.rq * capBps) / 10_000;
          const sol = Math.min(p.betSol, cap * p.betCapShare);
          const lamports = BigInt(Math.floor(sol * LAMPORTS));
          holds.set(mint, { kind: 'bet', opened: now, stage: 'buying', spent: 0n });
          push({ side: 'buy', client_id: `b${nextId++}`, mint, quote_lamports: lamports.toString(), max_slippage_bps: 200 });
          open++;
          break;
        }
      }

      // 5b. Probes, on the quietest eligible curves first; the quiet bar relaxes as the run goes on.
      const reserve = betsLive ? 1 : 0;
      if (doneCoins.size + probes < p.probeTarget) {
        const elapsed = now - firstSlot;
        const quiet = elapsed > 15_000 ? 0 : elapsed > 6_000 ? 5 : p.quietSlots;
        for (const [mint, c] of coins) {
          if (probes >= p.maxProbes || open >= maxOpen - reserve || orders.length >= maxOrders) break;
          if (doneCoins.size + probes >= p.probeTarget) break;
          if (c.complete || c.probed || c.tries >= 3 || holds.has(mint)) continue;
          if (c.rq < p.probeMinRq || now - c.created < p.probeMinAge || now - c.lastSlot < quiet) continue;
          c.probed = true;
          holds.set(mint, { kind: 'probe', opened: now, stage: 'buying', spent: 0n });
          push({ side: 'buy', client_id: `p${nextId++}`, mint, quote_lamports: PROBE_LAMPORTS.toString(), max_slippage_bps: 300 });
          probes++;
          open++;
        }
      }
      return orders;
    },
  };
}
