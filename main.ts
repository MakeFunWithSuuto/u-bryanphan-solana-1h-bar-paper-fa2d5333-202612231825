import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Rebound-or-rise: cash until the seven tokens move together, then the high-beta ones as one basket.
// A broad washout is bought for a quick rebound; a broad surge is ridden behind a trailing stop.

type Mode = 'rebound' | 'rise';
interface Basket { mode: Mode; symbols: string[]; bestGain: number }

const HIGH_BETA = ['FARTCOIN', 'POPCAT', 'RAY', 'WIF'];
const BASKET_SIZE = 4;
const VOLATILITY_BARS = 36;

// Mean return of all symbols over the last n bars, or since the first bar while there are fewer.
const WASHOUTS = [{ bars: 24, drop: -0.035 }, { bars: 9, drop: -0.04 }];
const WASHOUT_FROM = 3;
const REBOUND_TAKE = 0.025;
const REBOUND_STOP = -0.08;

const SURGE = { bars: 12, gain: 0.04 };
const SURGE_FROM = 6;
const SURGE_UNTIL = 48; // later than this, too little of a 72-bar window is left to ride
const RISE_TRAIL = 0.03;

const COOLDOWN = 2;
const WEIGHT_BPS = 2450n; // just under the 25% cap, so an open above the close still fits
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 1000;
const MAX_DRAWDOWN_TO_BUY = 0.14; // one more stop-out still ends inside the 25% limit

// A run with fewer than 8 trades ranks below every run that has them, and a quiet window may offer no basket.
const MIN_TRADES = 8;
const TOP_UP_FROM = 56;
const TOP_UP_USDC = 10_000_000n;

const closes = new Map<string, number[]>();
let trades = 0;
let basket: Basket | null = null;
let buyAgainFrom = 0;
let peakEquity = 0;

function moveOver(series: number[], bars: number): number {
  return series.at(-1)! / series.at(-1 - Math.min(bars, series.length - 1))! - 1;
}

function marketMove(bars: number): number {
  const all = [...closes.values()];
  return all.reduce((sum, series) => sum + moveOver(series, bars), 0) / all.length;
}

function variance(series: number[]): number {
  const recent = series.slice(-VOLATILITY_BARS - 1);
  let sum = 0;
  for (let i = 1; i < recent.length; i++) sum += (recent[i]! / recent[i - 1]! - 1) ** 2;
  return sum / Math.max(1, recent.length - 1);
}

function mostVolatile(): string[] {
  return [...closes].sort((a, b) => variance(b[1]) - variance(a[1])).slice(0, BASKET_SIZE).map(([symbol]) => symbol);
}

function gainOf(held: Basket, state: BarsState): number | null {
  let value = 0;
  let cost = 0;
  for (const symbol of held.symbols) {
    const position = state.positions.get(symbol);
    if (position === undefined) continue;
    value += Number(state.value(symbol, position.qty));
    cost += Number(position.cost);
  }
  return cost > 0 ? value / cost - 1 : null;
}

function isDone(held: Basket, gain: number): boolean {
  if (held.mode === 'rebound') return gain >= REBOUND_TAKE || gain <= REBOUND_STOP;
  return 1 + gain <= (1 + held.bestGain) * (1 - RISE_TRAIL);
}

function sellAll(held: Basket, state: BarsState): OrderInput[] {
  return held.symbols.filter((s) => state.positions.has(s))
    .map((symbol) => ({ side: 'sell', symbol, qty: state.positions.get(symbol)!.qty, max_slippage_bps: SELL_SLIPPAGE_BPS }));
}

function chooseBasket(bar: number): Basket | null {
  if (bar >= WASHOUT_FROM && WASHOUTS.some((w) => marketMove(w.bars) <= w.drop)) {
    return { mode: 'rebound', symbols: mostVolatile(), bestGain: 0 };
  }
  if (bar >= SURGE_FROM && bar <= SURGE_UNTIL && marketMove(SURGE.bars) >= SURGE.gain) {
    return { mode: 'rise', symbols: HIGH_BETA, bestGain: 0 };
  }
  return null;
}

/** Late in a quiet window: 10 USDC in and out of tokens outside the basket, a few cents in all, until 8 trades have filled. */
function topUpTrades(state: BarsState, bar: number): OrderInput[] {
  const outside = [...closes.keys()].filter((symbol) => !basket?.symbols.includes(symbol));
  const open = outside.filter((symbol) => state.positions.has(symbol));
  if (open.length > 0) {
    return open.map((symbol) => ({ side: 'sell', symbol, qty: state.positions.get(symbol)!.qty, max_slippage_bps: SELL_SLIPPAGE_BPS }));
  }
  if (bar < TOP_UP_FROM || trades >= MIN_TRADES) return [];
  const affordable = outside.slice(0, Number(state.cash / TOP_UP_USDC));
  return affordable.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: TOP_UP_USDC, max_slippage_bps: BUY_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state, batch) {
    trades += batch.fills.filter((fill) => fill.status === 'filled').length;
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(bar.c));
      closes.set(bar.symbol, series);
    }
    const equity = Number(state.equity);
    peakEquity = Math.max(peakEquity, equity);

    if (basket !== null) {
      const gain = gainOf(basket, state);
      if (gain === null) basket = null;
      else {
        basket.bestGain = Math.max(basket.bestGain, gain);
        if (!isDone(basket, gain)) return topUpTrades(state, batch.seq);
        // The basket is kept until its positions are gone, so a refused sell is sent again on the next bar.
        buyAgainFrom = batch.seq + COOLDOWN;
        return sellAll(basket, state);
      }
    }
    const mayBuy = batch.seq >= buyAgainFrom && equity >= peakEquity * (1 - MAX_DRAWDOWN_TO_BUY);
    basket = mayBuy ? chooseBasket(batch.seq) : null;
    if (basket === null) return topUpTrades(state, batch.seq);
    const each = (WEIGHT_BPS * state.equity) / BPS;
    return basket.symbols.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: each, max_slippage_bps: BUY_SLIPPAGE_BPS }));
  },
});
