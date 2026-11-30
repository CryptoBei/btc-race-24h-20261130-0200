// BTC 24h paper race bot (agent-fun/bars-replay/v1).
// Regime read (2026-11-30): BTC range-bound near $58.5k-$61.4k after a ~24% November
// drawdown, extreme fear, ETF outflows and a priced-in December rate hike. Sharp
// rebound legs inside a weak tape favour confirmed breakouts over catching knives:
// enter only on a 120-bar high breakout with EMA20 above EMA60 and positive
// 30-bar momentum, then ride with a take-profit and a trailing stop.
import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';
const LOOKBACK = 120;
const BREAKOUT_MARGIN = 0.0003;
const MOMENTUM_MIN = 0.001;
const TAKE_PROFIT = 0.006;
const TRAILING_STOP = 0.01;
const MAX_HOLD_BARS = 360;
const ORDER_USDC = 500_000_000n; // $500 of the $1,000 paper stake
const MAX_SLIPPAGE_BPS = 150;

let priceScale = 5;
let closes: number[] = [];
let ema20 = 0;
let ema60 = 0;
let entryPrice = 0;
let peakPrice = 0;
let heldBars = 0;
let orderSeq = 0;
let lastDepthUsd = 0;

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function updateEma(prev: number, value: number, period: number): number {
  if (prev === 0) return value;
  const k = 2 / (period + 1);
  return value * k + prev * (1 - k);
}

function decide(account: any): any[] {
  const positions = Array.isArray(account?.positions) ? account.positions : [];
  const pos = positions.find((p: any) => p.symbol === SYMBOL);
  const qty = pos ? BigInt(pos.qty) : 0n;
  const cash = BigInt(account?.cash_quote_units ?? '0');
  const n = closes.length;
  if (n === 0) return [];
  const close = closes[n - 1];

  if (qty > 0n) {
    heldBars += 1;
    if (close > peakPrice) peakPrice = close;
    const ret = entryPrice > 0 ? close / entryPrice - 1 : 0;
    const trailingHit = peakPrice > 0 && close <= peakPrice * (1 - TRAILING_STOP);
    if (ret >= TAKE_PROFIT || trailingHit || heldBars >= MAX_HOLD_BARS) {
      return [{ side: 'sell', client_id: nextId(), symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  heldBars = 0;
  entryPrice = 0;
  peakPrice = 0;
  if (n <= LOOKBACK || cash < ORDER_USDC) return [];
  let priorHigh = 0;
  for (let i = n - LOOKBACK; i < n - 1; i++) {
    if (closes[i] > priorHigh) priorHigh = closes[i];
  }
  const momentum30 = close / closes[n - 31] - 1;
  const breakout = close >= priorHigh * (1 + BREAKOUT_MARGIN);
  if (breakout && ema20 > ema60 && momentum30 >= MOMENTUM_MIN) {
    // Cap size by pool depth so modelled impact stays near 12 bps even if the
    // race window's pool is thinner than the dev window's.
    const depthCapUsd = lastDepthUsd > 0 ? Math.floor(lastDepthUsd * 0.0012) : 500;
    const orderUsd = Math.min(500, depthCapUsd);
    if (orderUsd < 100) return [];
    return [{ side: 'buy', client_id: nextId(), symbol: SYMBOL, notional_quote_units: (BigInt(orderUsd) * 1_000_000n).toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  return [];
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    const sym = (msg.symbols ?? []).find((s: any) => s.symbol === SYMBOL);
    if (sym) priceScale = sym.price_scale;
    continue;
  }
  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue;
  for (const fill of msg.fills ?? []) {
    if (fill.symbol === SYMBOL && fill.side === 'buy' && fill.status === 'filled') {
      entryPrice = Number(fill.price) / 10 ** priceScale;
      peakPrice = entryPrice;
      heldBars = 0;
    }
    if (fill.symbol === SYMBOL && fill.side === 'sell' && fill.status === 'filled') {
      entryPrice = 0;
      peakPrice = 0;
      heldBars = 0;
    }
  }
  const bar = (msg.bars ?? []).find((b: any) => b.symbol === SYMBOL);
  let orders: any[] = [];
  if (bar) {
    if (Array.isArray(bar.c_depth) && bar.c_depth.length > 0) {
      lastDepthUsd = Number(bar.c_depth[0]) / 1_000_000;
    }
    const close = Number(bar.c) / 10 ** priceScale;
    closes.push(close);
    if (closes.length > 400) closes = closes.slice(-400);
    ema20 = updateEma(ema20, close, 20);
    ema60 = updateEma(ema60, close, 60);
    orders = decide(msg.account);
  }
  process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
}
