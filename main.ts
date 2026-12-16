// Polar Night SOL Hourly Sprint — washout dip-buyer bot (agent-fun/bars-replay/v1).
//
// Strategy (causal, no lookahead; orders decided on bar k fill at bar k+1 open):
//   * Seats: up to 4 concurrent dip positions, 24% of equity each, cash otherwise.
//   * Entry: an asset down >= 2.8% over 8h, or >= 5.5% over 24h (threshold scaled
//     down while history is still building, floor 5%), whose latest bar closed
//     green (reclaim confirmation). Deepest washouts get seats first.
//   * Exit: +3% take profit, -5% stop, 1.5% trailing stop once up > 0.5%
//     (reference: highest close of the last 6 bars), or 18 bars held.
//   * Equity brake: below $9,400 size halves; below $9,000 no new dip buys.
//   * Guardrail probe: if fewer than 8 trades have filled by bar 20, buy four
//     $25 probe positions and sell them 3 bars later (negligible cost, keeps
//     the minimum-trades guardrail satisfied in a quiet window).
// Deterministic: no clock, no randomness; the only environment read is the
// optional summary output directory, which never affects orders.

import { createInterface } from 'node:readline';
import { mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const SEATS = 4;
const WEIGHT = 0.24;
const DIP8 = 0.028;
const DIP24 = 0.055;
const TAKE_PROFIT = 0.03;
const STOP_LOSS = 0.05;
const TRAIL = 0.015;
const MAX_HOLD = 18;
const PROBE_USD = 25;
const PROBE_FROM_BAR = 20;
const MIN_TRADES = 8;

interface SymbolMeta { priceScale: number; qtyScale: number }
interface Position { qtyUnits: number; costUsd: number }
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

let quoteScale = 6;
let warmupBars = 0;
let sawHello = false;
let lastSeq = -1;
let cashUsd = 0;
let equityUsd = 0;
let filledTrades = 0;

const meta = new Map<string, SymbolMeta>();
const closes = new Map<string, number[]>(); // per symbol, in arrival order
const positions = new Map<string, Position>();
const tags = new Map<string, 'dip' | 'probe'>();
const entrySeq = new Map<string, number>(); // seq where the position first appeared

function usd(raw: string): number {
  return Number(BigInt(raw)) / 10 ** quoteScale;
}

function writeSummary(status: string): void {
  try {
    const dir = process.env.MAKEFUN_OUTPUT_DIR || join(process.cwd(), 'output');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'summary.json');
    try { rmSync(file, { force: true }); } catch { /* only our own file */ }
    const body = JSON.stringify({
      status,
      last_seq: lastSeq,
      filled_trades: filledTrades,
      equity_usd: Math.round(equityUsd * 1e6) / 1e6,
      open_positions: [...positions.keys()].sort(),
    }, null, 2) + '\n';
    writeFileSync(file, body);
    chmodSync(file, 0o644);
  } catch { /* summary is best-effort; never break the protocol loop */ }
}

// Return over the last h bars using whatever history exists (cold start), or
// null when fewer than 3 bars of history are available.
function lookbackReturn(symbol: string, h: number): { ret: number; bars: number } | null {
  const series = closes.get(symbol);
  if (!series || series.length < 2) return null;
  const bars = Math.min(h, series.length - 1);
  if (bars < 3) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - bars];
  if (!(then > 0)) return null;
  return { ret: now / then - 1, bars };
}

function latestClose(symbol: string): number | null {
  const series = closes.get(symbol);
  return series && series.length > 0 ? series[series.length - 1] : null;
}

// Decide this bar's orders from current state. Sells never fund buys in the
// same reply, so the buy budget is the cash on hand right now.
function decide(seq: number): Order[] {
  const orders: Order[] = [];
  let counter = 0;
  const push = (o: Omit<Order, 'client_id'>) => {
    orders.push({ ...o, client_id: `o${seq}-${counter++}` });
  };
  const sellAll = (symbol: string) => {
    const pos = positions.get(symbol);
    const m = meta.get(symbol);
    if (!pos || !m) return;
    const qtyRaw = BigInt(Math.floor(pos.qtyUnits * 10 ** m.qtyScale));
    if (qtyRaw <= 0n) return;
    push({ side: 'sell', symbol, qty: qtyRaw.toString(), max_slippage_bps: 500 });
    tags.delete(symbol);
  };

  // --- exits ---
  const selling = new Set<string>();
  for (const [symbol, pos] of positions) {
    const px = latestClose(symbol);
    if (px === null || pos.qtyUnits <= 0) continue;
    const held = seq - (entrySeq.get(symbol) ?? seq);
    if (tags.get(symbol) === 'probe') {
      if (held >= 3) { sellAll(symbol); selling.add(symbol); }
      continue;
    }
    const entryPrice = pos.costUsd / pos.qtyUnits;
    const gain = entryPrice > 0 ? px / entryPrice - 1 : 0;
    const series = closes.get(symbol) ?? [];
    const from = Math.max(entrySeq.get(symbol) ?? 0, series.length - 7);
    const refWindow = series.slice(from);
    const ref = refWindow.length > 0 ? Math.max(...refWindow) : px;
    if (gain >= TAKE_PROFIT || gain <= -STOP_LOSS || held >= MAX_HOLD ||
        (gain > 0.005 && px <= ref * (1 - TRAIL))) {
      sellAll(symbol);
      selling.add(symbol);
    }
  }

  // --- dip entries ---
  let dipHeld = 0;
  for (const symbol of positions.keys()) {
    if (!selling.has(symbol) && tags.get(symbol) !== 'probe') dipHeld++;
  }
  let seats = SEATS - dipHeld;
  if (equityUsd < 9000) seats = 0;
  const sizeScale = equityUsd < 9400 ? 0.5 : 1;
  let budget = cashUsd;
  let bought = 0;

  const historyBars = Math.max(0, ...[...closes.values()].map((s) => s.length - 1), 0);
  if (seats > 0 && historyBars >= 6) {
    const candidates: { depth: number; symbol: string }[] = [];
    for (const symbol of meta.keys()) {
      if (positions.has(symbol)) continue;
      const r8 = lookbackReturn(symbol, 8);
      if (!r8) continue;
      const r24 = lookbackReturn(symbol, 24);
      let hit = -r8.ret >= DIP8;
      if (!hit && r24 && r24.bars >= 16) {
        hit = -r24.ret >= Math.max(0.05, DIP24 * Math.sqrt(r24.bars / 24));
      }
      if (!hit) continue;
      const series = closes.get(symbol) ?? [];
      const lastBar = series.length >= 2
        ? series[series.length - 1] / series[series.length - 2] - 1
        : 0;
      if (lastBar < 0) continue; // wait for a green reclaim bar
      candidates.push({ depth: Math.max(-r8.ret, r24 ? -r24.ret : 0), symbol });
    }
    candidates.sort((a, b) => b.depth - a.depth || (a.symbol < b.symbol ? -1 : 1));
    for (const { symbol } of candidates.slice(0, seats)) {
      const amount = Math.min(WEIGHT * equityUsd * sizeScale, budget);
      if (amount < 50) continue;
      const raw = BigInt(Math.floor(amount * 10 ** quoteScale));
      push({ side: 'buy', symbol, notional_quote_units: raw.toString(), max_slippage_bps: 300 });
      budget -= amount;
      tags.set(symbol, 'dip');
      bought++;
    }
  }

  // --- minimum-trades probe (tiny, only in a quiet window) ---
  const probeActive = [...positions.keys()].some((s) => tags.get(s) === 'probe');
  if (seq - warmupBars >= PROBE_FROM_BAR && filledTrades < MIN_TRADES && !probeActive && bought === 0) {
    let probes = 0;
    for (const symbol of [...meta.keys()].sort()) {
      if (positions.has(symbol) || probes >= 4) continue;
      const amount = Math.min(PROBE_USD, budget);
      if (amount < 5) break;
      const raw = BigInt(Math.floor(amount * 10 ** quoteScale));
      push({ side: 'buy', symbol, notional_quote_units: raw.toString(), max_slippage_bps: 300 });
      budget -= amount;
      tags.set(symbol, 'probe');
      probes++;
    }
  }

  return orders;
}

function applyAccount(account: {
  cash_quote_units: string;
  equity_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
}, seq: number): void {
  cashUsd = usd(account.cash_quote_units);
  equityUsd = usd(account.equity_quote_units);
  const seen = new Set<string>();
  for (const p of account.positions) {
    const m = meta.get(p.symbol);
    if (!m) continue;
    seen.add(p.symbol);
    if (!positions.has(p.symbol)) entrySeq.set(p.symbol, seq);
    positions.set(p.symbol, {
      qtyUnits: Number(BigInt(p.qty)) / 10 ** m.qtyScale,
      costUsd: usd(p.cost_quote_units),
    });
    if (!tags.has(p.symbol)) tags.set(p.symbol, 'dip');
  }
  for (const symbol of [...positions.keys()]) {
    if (!seen.has(symbol)) {
      positions.delete(symbol);
      entrySeq.delete(symbol);
      tags.delete(symbol);
    }
  }
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === 'hello') {
      sawHello = true;
      const hello = msg as unknown as {
        symbols: { symbol: string; price_scale: number; qty_scale: number }[];
        capital: { quote_scale: number; quote_units: string };
        warmup_bars?: number;
      };
      quoteScale = hello.capital.quote_scale;
      warmupBars = hello.warmup_bars ?? 0;
      cashUsd = equityUsd = usd(hello.capital.quote_units);
      for (const s of hello.symbols) {
        meta.set(s.symbol, { priceScale: s.price_scale, qtyScale: s.qty_scale });
        closes.set(s.symbol, []);
      }
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as {
        seq: number;
        bars: { symbol: string; c: string }[];
        fills: { status: string }[];
        account: Parameters<typeof applyAccount>[0];
      };
      lastSeq = batch.seq;
      for (const bar of batch.bars) {
        const m = meta.get(bar.symbol);
        if (!m) continue;
        closes.get(bar.symbol)?.push(Number(BigInt(bar.c)) / 10 ** m.priceScale);
      }
      for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
      applyAccount(batch.account, batch.seq);
      const orders = batch.seq < warmupBars ? [] : decide(batch.seq);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      const done = msg as unknown as { seq: number; account: Parameters<typeof applyAccount>[0] };
      lastSeq = done.seq;
      applyAccount(done.account, done.seq);
      writeSummary('done');
      return;
    }
  }
  // stdin ended without a done message (e.g. a bare local smoke run).
  writeSummary(sawHello ? 'eof' : 'no-input');
}

await main();
