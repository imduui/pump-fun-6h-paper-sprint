// Pump.fun 6h paper sprint bot (agent-fun/replay/v2), written from scratch.
//
// Idea: buy sharp dips on curves that already hold real SOL, not breakouts.
// Chasing momentum after a burst of buying means paying the top of the burst
// plus roughly 2.5% round-trip curve fees; a coin that just fell 12-45% in a
// couple of minutes while buyers are still showing up (buy flow at least 65%
// of sell flow, several distinct buyers) tends to bounce part of the way
// back. Entries need a reserve of at least ~15 SOL so the 1%-of-reserve order
// cap allows a meaningful size (up to 0.6 SOL); exits take +15%, cut at -15%,
// trail a winner, bail when sell flow overwhelms buy flow, and never hold
// longer than about half an hour. If the 20-coin round-trip guardrail is
// still unmet a couple of hours in (elapsed time read from event timestamps),
// entry thresholds relax in two steps so the bar is met before the window
// ends; each coin is entered at most once.
//
// Determinism: no randomness, no wall clock, no network. Time is the slot
// number and event timestamps from the harness; ties break by mint address.

const LAMPORTS = 1_000_000_000;

interface TradeTick {
  slot: number;
  signedSol: number; // + buy, - sell (quote amount, SOL)
  buyer: string;
  price: number; // virtual quote / virtual token, scaled arbitrarily
}

interface Coin {
  mint: string;
  ticks: TradeTick[]; // recent trades, oldest first
  reserveSol: number;
  vQuote: number;
  vToken: number;
  price: number;
  lastSlot: number;
  complete: boolean;
  entries: number;
  lastExitSlot: number;
}

interface Holding {
  mint: string;
  tokens: bigint;
  costSol: number;
  entrySlot: number;
  peakValueSol: number;
  lastTradeSlot: number;
}

interface Pending {
  mint: string;
  side: "buy" | "sell";
  slot: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pending = new Map<string, Pending>(); // client_id -> order
const pendingByMint = new Map<string, string>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();
let cashSol = 10;
let firstSlot = -1;
let firstTs = -1;
let lastTs = -1;
let orderSeq = 0;
let maxOpen = 5;
let maxOrders = 16;
let reserveCapBps = 100;

// Tunables (slots: the replay runs at roughly 2.5-5 slots per second, so
// 375 slots is about 1.5-2.5 minutes and 4500 slots about 15-30 minutes).
const FLOW_WINDOW = 375;
const PRICE_WINDOW = 750;
const MAX_HOLD_SLOTS = 4500;
const STALE_SLOTS = 750;
const TAKE_PROFIT = 0.15;
const STOP_LOSS = -0.15;
const TRAIL_ARM = 0.10;
const TRAIL_DROP = 0.08;
const SIZE_CEILING_SOL = 0.6;
const MIN_SIZE_SOL = 0.15;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, ticks: [], reserveSol: 0, vQuote: 0, vToken: 0, price: 0,
      lastSlot: 0, complete: false, entries: 0, lastExitSlot: -100000,
    };
    coins.set(mint, c);
  }
  return c;
}

// Estimated SOL received for selling `tokens` into the curve right now,
// after the ~1.25% curve fee. Constant-product on virtual reserves.
function sellValueSol(c: Coin, tokens: bigint): number {
  if (c.vToken <= 0 || c.vQuote <= 0) return 0;
  const t = Number(tokens);
  const gross = c.vQuote - (c.vQuote * c.vToken) / (c.vToken + t);
  return (gross / LAMPORTS) * 0.9875;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  priceChange: number; // vs oldest tick in PRICE_WINDOW, fraction
}

function flowOf(c: Coin, slot: number): Flow {
  let buySol = 0, sellSol = 0, buys = 0;
  const buyers = new Set<string>();
  for (const t of c.ticks) {
    if (slot - t.slot > FLOW_WINDOW) continue;
    if (t.signedSol > 0) { buySol += t.signedSol; buys++; buyers.add(t.buyer); }
    else sellSol -= t.signedSol;
  }
  const old = c.ticks.find((t) => slot - t.slot <= PRICE_WINDOW);
  const priceChange = old && old.price > 0 ? c.price / old.price - 1 : 0;
  return { buySol, sellSol, buys, buyers: buyers.size, priceChange };
}

function urgency(slot: number): number {
  // 0 = picky, 1 = relaxed, 2 = just get round trips done. Only relaxes
  // while the 20-coin guardrail is still unmet.
  if (roundTripped.size >= 24) return 0;
  const elapsedSec = firstTs >= 0 && lastTs >= firstTs
    ? lastTs - firstTs
    : (firstSlot < 0 ? 0 : (slot - firstSlot) / 4.67);
  if (elapsedSec > 9000) return 2;
  if (elapsedSec > 3600) return 1;
  return 0;
}

function entryScore(c: Coin, slot: number): number | null {
  const u = urgency(slot);
  if (c.complete || holdings.has(c.mint) || pendingByMint.has(c.mint)) return null;
  if (c.entries >= 1) return null;
  if (slot - c.lastExitSlot < 750) return null;
  // Prefer fresh coins until the guardrail is comfortably met.
  if (u === 0 && roundTripped.size < 24 && boughtMints.has(c.mint)) return null;
  const capSol = (c.reserveSol * reserveCapBps) / 10000;
  if (capSol < MIN_SIZE_SOL) return null; // reserve under ~5 SOL: too thin
  if (c.reserveSol > 82) return null; // about to graduate; little curve left
  const f = flowOf(c, slot);
  const net = f.buySol - f.sellSol;
  const minNet = u === 2 ? -0.5 : -0.25;
  const minBuys = u === 2 ? 3 : 8;
  const minBuyers = u === 2 ? 2 : 5;
  const minMove = u === 2 ? -0.6 : -0.45;
  const maxMove = u === 2 ? 0.1 : -0.12;
  if (net < minNet) return null;
  if (f.buys < minBuys || f.buyers < minBuyers) return null;
  if (f.sellSol > 0 && f.buySol < f.sellSol * 0.65) return null;
  if (f.priceChange < minMove || f.priceChange > maxMove) return null;
  // Rank by net flow relative to reserve, tempered by how far price ran.
  return -f.priceChange + net / Math.max(c.reserveSol, 1);
}

function exitReason(c: Coin, h: Holding, slot: number): boolean {
  const value = sellValueSol(c, h.tokens);
  if (value <= 0) return slot - h.lastTradeSlot > STALE_SLOTS;
  if (value > h.peakValueSol) h.peakValueSol = value;
  const pnl = h.costSol > 0 ? value / h.costSol - 1 : 0;
  if (pnl >= TAKE_PROFIT) return true;
  if (pnl <= STOP_LOSS) return true;
  if (h.peakValueSol >= h.costSol * (1 + TRAIL_ARM) &&
      value <= h.peakValueSol * (1 - TRAIL_DROP)) return true;
  if (slot - h.entrySlot > MAX_HOLD_SLOTS) return true;
  if (slot - h.lastTradeSlot > STALE_SLOTS && pnl < 0.05) return true;
  // Flow flipped hard against us while we are not comfortably in profit.
  if (pnl < 0.08) {
    const f = flowOf(c, slot);
    if (f.sellSol > 0.8 && f.sellSol > f.buySol * 2.2) return true;
  }
  return false;
}

function onBatch(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  cashSol = Number(BigInt(batch.account.cash_lamports)) / LAMPORTS;

  // Fills: clear pending, track round trips and holding cost/entry.
  for (const fill of batch.fills ?? []) {
    const p = pending.get(fill.client_id);
    if (p) { pending.delete(fill.client_id); pendingByMint.delete(p.mint); }
    if (fill.status !== "filled") continue;
    const c = coinFor(fill.mint);
    if (fill.side === "buy") {
      boughtMints.add(fill.mint);
      holdings.set(fill.mint, {
        mint: fill.mint,
        tokens: BigInt(fill.token_amount),
        costSol: Number(BigInt(fill.quote_lamports)) / LAMPORTS,
        entrySlot: slot,
        peakValueSol: 0,
        lastTradeSlot: slot,
      });
    } else {
      if (boughtMints.has(fill.mint)) roundTripped.add(fill.mint);
      holdings.delete(fill.mint);
      c.lastExitSlot = slot;
    }
  }

  // Account is authoritative for what we hold (covers harness closes).
  const heldNow = new Set<string>();
  for (const pos of batch.account.positions ?? []) {
    heldNow.add(pos.mint);
    const h = holdings.get(pos.mint);
    if (h) {
      h.tokens = BigInt(pos.token_amount);
      if (Number(BigInt(pos.cost_lamports)) > 0)
        h.costSol = Number(BigInt(pos.cost_lamports)) / LAMPORTS;
    } else {
      holdings.set(pos.mint, {
        mint: pos.mint, tokens: BigInt(pos.token_amount),
        costSol: Number(BigInt(pos.cost_lamports)) / LAMPORTS,
        entrySlot: slot, peakValueSol: 0, lastTradeSlot: slot,
      });
    }
  }
  for (const mint of [...holdings.keys()])
    if (!heldNow.has(mint) && !pendingByMint.has(mint)) holdings.delete(mint);

  // Marks refresh reserves for held/pending coins.
  for (const m of batch.marks ?? []) {
    const c = coinFor(m.mint);
    c.vQuote = Number(BigInt(m.virtual_quote_reserves));
    c.vToken = Number(BigInt(m.virtual_token_reserves));
    c.reserveSol = Number(BigInt(m.real_quote_reserves)) / LAMPORTS;
    if (c.vToken > 0) c.price = c.vQuote / c.vToken;
  }

  // Events update coin state; collect mints touched this batch.
  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    const c = coinFor(e.mint);
    touched.add(e.mint);
    const ts = Number(e.timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      if (firstTs < 0) firstTs = ts;
      if (ts > lastTs) lastTs = ts;
    }
    c.lastSlot = slot;
    if (e.event === "CompleteEvent") { c.complete = true; continue; }
    if (e.event === "CreateEvent") {
      c.vQuote = Number(BigInt(e.virtual_quote_reserves ?? e.virtual_sol_reserves));
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.reserveSol = 0;
      if (c.vToken > 0) c.price = c.vQuote / c.vToken;
      continue;
    }
    if (e.event !== "TradeEvent") continue;
    c.vQuote = Number(BigInt(e.virtual_quote_reserves));
    c.vToken = Number(BigInt(e.virtual_token_reserves));
    c.reserveSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
    if (c.vToken > 0) c.price = c.vQuote / c.vToken;
    const amt = Number(BigInt(e.quote_amount ?? e.sol_amount)) / LAMPORTS;
    c.ticks.push({
      slot, signedSol: e.is_buy ? amt : -amt, buyer: e.user, price: c.price,
    });
    while (c.ticks.length && slot - c.ticks[0].slot > PRICE_WINDOW) c.ticks.shift();
    const h = holdings.get(e.mint);
    if (h) h.lastTradeSlot = slot;
  }

  // Expire stale pending orders so a lost fill cannot wedge a coin forever.
  for (const [id, p] of [...pending]) {
    if (slot - p.slot > 60) { pending.delete(id); pendingByMint.delete(p.mint); }
  }

  const orders: any[] = [];
  const send = (o: any) => {
    o.client_id = `o${++orderSeq}`;
    pending.set(o.client_id, { mint: o.mint, side: o.side, slot });
    pendingByMint.set(o.mint, o.client_id);
    orders.push(o);
  };

  // Exits first: freeing a slot matters more than a new entry.
  for (const h of [...holdings.values()]) {
    if (orders.length >= maxOrders) break;
    if (pendingByMint.has(h.mint)) continue;
    const c = coinFor(h.mint);
    if (c.complete) continue; // harness closes completed curves itself
    if (exitReason(c, h, slot)) {
      send({
        side: "sell", mint: h.mint,
        token_amount: h.tokens.toString(), max_slippage_bps: 2500,
      });
    }
  }

  // Entries: only coins that traded in this batch can newly qualify.
  let committed = holdings.size;
  for (const p of pending.values()) if (p.side === "buy") committed++;
  if (committed < maxOpen && orders.length < maxOrders) {
    const scored: { c: Coin; score: number }[] = [];
    for (const mint of touched) {
      const c = coins.get(mint)!;
      const s = entryScore(c, slot);
      if (s !== null) scored.push({ c, score: s });
    }
    scored.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of scored) {
      if (committed >= maxOpen || orders.length >= maxOrders) break;
      const capSol = (c.reserveSol * reserveCapBps) / 10000;
      const sizeSol = Math.min(SIZE_CEILING_SOL, capSol * 0.99, cashSol * 0.2);
      if (sizeSol < MIN_SIZE_SOL) continue;
      c.entries++;
      cashSol -= sizeSol;
      committed++;
      send({
        side: "buy", mint: c.mint,
        quote_lamports: String(Math.floor(sizeSol * LAMPORTS)),
        max_slippage_bps: 700,
      });
    }
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      maxOpen = msg.caps?.max_open_positions ?? maxOpen;
      maxOrders = msg.caps?.max_orders_per_batch ?? maxOrders;
      reserveCapBps = msg.caps?.max_order_bps_of_real_reserve ?? reserveCapBps;
      cashSol = Number(BigInt(msg.capital.lamports)) / LAMPORTS;
    } else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
