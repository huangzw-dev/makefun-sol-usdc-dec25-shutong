// Author: 书童. Slow Hands, Clean Hours (Dec 25): hourly SOL/USDC paper bot
// on solana-bars-1h (forward 1h bars, ranked by net PnL; reward needs beating
// buy-and-hold). The patient cut: invested early like buy-and-hold, then slow
// averages and wide bands make exits rare — a confirmed downtrend, a -9%
// stop, or a trailing exit after +12%. Fewer trades, less fee drag.
// Long only, paper only, deterministic: no clock, no randomness.
import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 12;
const SLOW = 30;
const BAND = 0.009;
const MIN_HOLD = 12;
const COOLDOWN = 12;
const STOP_PCT = 91n;
const TRAIL_ARM_PCT = 112n;
const TRAIL = 0.95;
const RECOVERY_MOM = 0.03;

type Track = { closes: number[]; peak: number; enteredAt: number; exitedAt: number; down: number };
const tracks = new Map<string, Track>();

function ema(xs: number[], n: number): number {
  const k = 2 / (Math.min(n, xs.length) + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e = xs[i] * k + e * (1 - k);
  return e;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const t = tracks.get(bar.symbol) ?? { closes: [], peak: 0, enteredAt: -1, exitedAt: -999, down: 0 };
      t.closes.push(Number(bar.c));
      if (t.closes.length > 120) t.closes.shift();
      tracks.set(bar.symbol, t);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const buys: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const t = tracks.get(symbol)!;
      const xs = t.closes;
      const now = xs[xs.length - 1];
      const fast = ema(xs, FAST);
      const slow = ema(xs, SLOW);
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (t.enteredAt < 0) { t.enteredAt = state.seq; t.peak = now; }
        if (now > t.peak) t.peak = now;
        const value = state.value(symbol, held.qty);
        const trendDown = xs.length >= SLOW && fast < slow * (1 - BAND) && now < slow * (1 - BAND * 1.5);
        t.down = trendDown ? t.down + 1 : 0;
        const stopped = value * 100n <= held.cost * STOP_PCT;
        const trailed = value * 100n >= held.cost * TRAIL_ARM_PCT && now <= t.peak * TRAIL;
        if ((t.down >= 3 && state.seq - t.enteredAt >= MIN_HOLD) || stopped || trailed) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: 200 });
          t.enteredAt = -1;
          t.exitedAt = state.seq;
          t.peak = 0;
          t.down = 0;
        }
      } else if (state.seq - t.exitedAt > COOLDOWN) {
        const mom8 = xs.length > 8 ? now / xs[xs.length - 9] - 1 : 0;
        const trendUp = xs.length >= 16 && fast > slow * (1 + BAND) && now > slow;
        const recovery = xs.length > 8 && mom8 > RECOVERY_MOM && now > fast && now > slow;
        const early = t.exitedAt < 0 && xs.length < SLOW;
        if (early || trendUp || recovery) buys.push(symbol);
      }
    }
    // A sell's proceeds never fund a buy in the same reply, so room and cash
    // are counted before sells settle: conservative, never rejected for cash.
    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    let room = Math.min(state.hello.symbols.length, caps.max_open_positions) - state.positions.size;
    let cash = state.cash;
    for (const symbol of buys) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = state.weightRoom(symbol);
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
      const impact = state.impactBps(symbol, slice);
      if (impact !== null && impact > 120n) continue; // patient bot, patient fills
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: 200 });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
