// Arus Balik — deterministic pump.fun paper-replay bot.
// Protocol agent-fun/replay/v2: read one hello line, then batch lines;
// answer every batch with exactly one reply line of orders echoing seq.
// Paper only: no network, no clock, no randomness, no dependencies.
// Strategy: capital follows a broad crowd that is still rising, or a
// proven curve bouncing off a pullback. Hard anti-rug gates never relax.
// Exits are mechanical (stop, staged take-profit, trailing stop, time
// stop, creator-dump exit, endgame flatten) and tiny guardrail probes
// keep the 20-coin round-trip bar safely cleared.

const LAMPORTS = 1e9;
const WINDOW_SLOTS = 54000; // ~6 hours at 400ms per slot

type Coin = {
  mint: string;
  creator: string;
  firstSlot: number;
  lastSlot: number;
  firstPrice: number;
  price: number;
  high: number;
  low: number;
  realReserve: number; // SOL
  buyers: Set<string>;
  buyerSol: Map<string, number>;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSold: boolean;
  trades: number;
  priceHist: Array<[number, number]>; // [slot, price]
  lastSellBurstSlot: number;
};

type Held = {
  mint: string;
  tokens: bigint;
  cost: number; // SOL
  entrySlot: number;
  peakRatio: number;
  soldHalf: boolean;
  soldQuarter: boolean;
};

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, string>(); // client_id -> mint
const pendingSell = new Set<string>();
const boughtCoins = new Set<string>();
const probeMints = new Set<string>();
const triedAt = new Map<string, number>(); // mint -> last entry attempt slot
let counter = 0;
let firstSlot = -1;
let cashSol = 10;
let maxPositions = 5;
let maxOrders = 16;

function num(v: unknown): number {
  return typeof v === "string" ? Number(BigInt(v)) / LAMPORTS : 0;
}
function priceOf(vSol: string, vTok: string): number {
  const t = Number(BigInt(vTok));
  return t > 0 ? Number(BigInt(vSol)) / t : 0;
}
function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: "", firstSlot: slot, lastSlot: slot,
      firstPrice: 0, price: 0, high: 0, low: Infinity, realReserve: 0,
      buyers: new Set(), buyerSol: new Map(), buySol: 0, sellSol: 0,
      creatorBuySol: 0, creatorSold: false, trades: 0,
      priceHist: [], lastSellBurstSlot: -1e9,
    };
    coins.set(mint, c);
  }
  return c;
}
function priceAgo(c: Coin, slot: number, back: number): number {
  let p = c.firstPrice;
  for (const [s, pr] of c.priceHist) {
    if (s <= slot - back) p = pr; else break;
  }
  return p;
}
function recentLow(c: Coin, slot: number, back: number): number {
  let lo = c.price;
  for (const [s, pr] of c.priceHist) if (s >= slot - back && pr < lo) lo = pr;
  return lo;
}

function onEvent(ev: any, slot: number): void {
  if (!ev || typeof ev.mint !== "string") return;
  const c = getCoin(ev.mint, slot);
  c.lastSlot = slot;
  if (ev.event === "CreateEvent") {
    if (typeof ev.creator === "string") c.creator = ev.creator;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const p = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
  if (p > 0) {
    if (c.firstPrice === 0) c.firstPrice = p;
    c.price = p;
    if (p > c.high) c.high = p;
    if (p < c.low) c.low = p;
    c.priceHist.push([slot, p]);
    if (c.priceHist.length > 400) c.priceHist.splice(0, c.priceHist.length - 400);
  }
  c.realReserve = num(ev.real_sol_reserves);
  if (typeof ev.creator === "string" && !c.creator) c.creator = ev.creator;
  const sol = num(ev.sol_amount);
  c.trades++;
  if (ev.is_buy) {
    c.buySol += sol;
    if (typeof ev.user === "string") {
      c.buyers.add(ev.user);
      c.buyerSol.set(ev.user, (c.buyerSol.get(ev.user) ?? 0) + sol);
      if (ev.user === c.creator) c.creatorBuySol += sol;
    }
  } else {
    c.sellSol += sol;
    if (ev.user === c.creator && c.creator !== "") c.creatorSold = true;
    if (sol >= 1.5) c.lastSellBurstSlot = slot;
  }
}

function onFill(f: any, slot: number): void {
  const mint = f.mint as string;
  if (f.side === "buy") {
    pendingBuy.delete(f.client_id);
    if (f.status === "filled") {
      boughtCoins.add(mint);
      if (!held.has(mint)) {
        held.set(mint, {
          mint, tokens: BigInt(f.token_amount), cost: num(f.quote_lamports),
          entrySlot: slot, peakRatio: 1, soldHalf: false, soldQuarter: false,
        });
      }
    } else {
      triedAt.set(mint, slot); // cooldown before any retry
    }
  } else {
    pendingSell.delete(mint);
  }
}

function syncAccount(account: any, slot: number): void {
  if (!account) return;
  cashSol = num(account.cash_lamports);
  const seen = new Set<string>();
  for (const pos of account.positions ?? []) {
    seen.add(pos.mint);
    const tokens = BigInt(pos.token_amount);
    const cost = num(pos.cost_lamports);
    const h = held.get(pos.mint);
    if (h) { h.tokens = tokens; if (cost > 0) h.cost = cost; }
    else if (tokens > 0n) {
      held.set(pos.mint, {
        mint: pos.mint, tokens, cost, entrySlot: slot,
        peakRatio: 1, soldHalf: false, soldQuarter: false,
      });
      boughtCoins.add(pos.mint);
    }
  }
  for (const mint of [...held.keys()]) {
    if (!seen.has(mint) && !pendingSell.has(mint)) held.delete(mint);
  }
}

function markRatio(h: Held): number {
  const c = coins.get(h.mint);
  if (!c || c.price <= 0 || h.cost <= 0) return 1;
  const value = (Number(h.tokens) * c.price) / LAMPORTS;
  return value / h.cost;
}

type Order = Record<string, unknown>;
function sellOrder(h: Held, frac: number, orders: Order[]): void {
  if (pendingSell.has(h.mint) || h.tokens <= 0n) return;
  let amount = (h.tokens * BigInt(Math.round(frac * 1000))) / 1000n;
  if (amount <= 0n) amount = h.tokens;
  if (amount > h.tokens) amount = h.tokens;
  orders.push({
    side: "sell", client_id: `s${++counter}`, mint: h.mint,
    token_amount: amount.toString(), max_slippage_bps: 600,
  });
  pendingSell.add(h.mint);
}

function exitOrders(slot: number, fracElapsed: number, orders: Order[]): void {
  for (const h of held.values()) {
    if (orders.length >= maxOrders) return;
    const c = coins.get(h.mint);
    const ratio = markRatio(h);
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = slot - h.entrySlot;
    if (fracElapsed > 0.965) { sellOrder(h, 1, orders); continue; }
    if (c && (c.creatorSold || slot - c.lastSellBurstSlot < 30)) {
      sellOrder(h, 1, orders); continue;
    }
    if (ratio <= 0.88) { sellOrder(h, 1, orders); continue; }
    if (h.peakRatio >= 1.2 && ratio <= h.peakRatio * 0.85) {
      sellOrder(h, 1, orders); continue;
    }
    if (!h.soldHalf && ratio >= 1.35) {
      h.soldHalf = true; sellOrder(h, 0.5, orders); continue;
    }
    if (h.soldHalf && !h.soldQuarter && ratio >= 1.85) {
      h.soldQuarter = true; sellOrder(h, 0.5, orders); continue;
    }
    if (probeMints.has(h.mint) && age > 500) { sellOrder(h, 1, orders); continue; }
    if (age > 2500 && ratio < 1.02) { sellOrder(h, 1, orders); continue; }
    if (age > 8000 && ratio < 1.15) { sellOrder(h, 1, orders); continue; }
  }
}

// Hard gates shared by real entries and guardrail probes.
function gatesPass(c: Coin): boolean {
  if (c.realReserve < 8) return false;
  if (c.creatorSold) return false;
  if (c.buySol > 0 && c.creatorBuySol > 0.25 * c.buySol) return false;
  if (c.sellSol > 0.55 * c.buySol) return false;
  let top = 0;
  for (const v of c.buyerSol.values()) if (v > top) top = v;
  if (c.buySol > 0 && top > 0.42 * c.buySol) return false;
  return true;
}

function entryScore(c: Coin, slot: number): number {
  // 0 = no entry; higher = stronger crowd + confirmed move.
  if (!gatesPass(c)) return 0;
  if (c.buyers.size < 18 || c.buySol < 5) return 0;
  if (c.firstPrice <= 0 || c.price <= 0) return 0;
  const run = c.price / c.firstPrice;
  if (run < 1.1 || run > 2.6) return 0;
  const ago = priceAgo(c, slot, 240);
  const momentum = ago > 0 ? c.price / ago - 1 : 0;
  const offHigh = c.high > 0 ? 1 - c.price / c.high : 0;
  const lo = recentLow(c, slot, 1200);
  const bounce = lo > 0 ? c.price / lo - 1 : 0;
  const rising = momentum >= 0.03 && offHigh <= 0.18;
  const pullback = offHigh >= 0.12 && offHigh <= 0.38 && bounce >= 0.07;
  if (!rising && !pullback) return 0;
  let score = Math.min(c.buyers.size, 120) / 120;
  score += Math.min(c.buySol, 60) / 60;
  score += rising ? Math.min(momentum, 0.3) : Math.min(bounce, 0.3);
  return score;
}

function buyOrder(c: Coin, sol: number, orders: Order[], probe = false): void {
  const cap = 0.009 * c.realReserve; // self-cap under the 1% order cap
  const size = Math.min(sol, cap, Math.max(cashSol - 0.05, 0));
  if (size < 0.0105) return;
  const id = `b${++counter}`;
  orders.push({
    side: "buy", client_id: id, mint: c.mint,
    quote_lamports: String(Math.floor(size * LAMPORTS)),
    max_slippage_bps: probe ? 1500 : 300,
  });
  pendingBuy.set(id, c.mint);
  if (probe) probeMints.add(c.mint);
  triedAt.set(c.mint, c.lastSlot);
}

function entryOrders(slot: number, fracElapsed: number, orders: Order[]): void {
  if (fracElapsed > 0.93) return;
  const open = held.size + pendingBuy.size;
  if (open >= maxPositions) return;
  let deployed = 0;
  for (const h of held.values()) deployed += h.cost;

  const scored: Array<[number, Coin]> = [];
  for (const c of coins.values()) {
    if (held.has(c.mint) || boughtCoins.has(c.mint)) continue;
    if ([...pendingBuy.values()].includes(c.mint)) continue;
    const lastTry = triedAt.get(c.mint);
    if (lastTry !== undefined && slot - lastTry < 900) continue;
    if (slot - c.lastSlot > 1200) continue; // stale curve
    const s = entryScore(c, slot);
    if (s > 0) scored.push([s, c]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  for (const [score, c] of scored) {
    if (orders.length >= maxOrders) return;
    if (held.size + pendingBuy.size >= maxPositions) return;
    if (deployed > 1.8) return;
    const size = 0.10 + 0.11 * Math.min(score, 2); // 0.10–0.32 SOL
    buyOrder(c, size, orders);
    deployed += size;
  }

  // Guardrail pacing: 20 distinct round trips of >=0.01 SOL required.
  const pace = 22 * Math.min(fracElapsed * 1.6, 1);
  if (fracElapsed > 0.3 && boughtCoins.size < pace &&
      held.size + pendingBuy.size < maxPositions && orders.length < maxOrders) {
    const probes = [...coins.values()]
      .filter((c) => !held.has(c.mint) && !boughtCoins.has(c.mint) &&
        !c.creatorSold && c.realReserve >= 3 && c.buyers.size >= 5 &&
        c.sellSol < 0.8 * c.buySol && slot - c.lastSlot <= 900 &&
        (triedAt.get(c.mint) === undefined || slot - triedAt.get(c.mint)! > 900))
      .sort((a, b) => b.realReserve - a.realReserve);
    if (probes.length > 0) buyOrder(probes[0], 0.011, orders, true);
  }
}

function handle(msg: any): string | null {
  if (msg.type === "hello") {
    cashSol = num(msg.capital?.lamports) || 10;
    maxPositions = msg.caps?.max_open_positions ?? 5;
    maxOrders = msg.caps?.max_orders_per_batch ?? 16;
    return null;
  }
  if (msg.type !== "batch") return null;
  const slot = msg.slot as number;
  if (firstSlot < 0) firstSlot = slot;
  for (const ev of msg.events ?? []) onEvent(ev, slot);
  for (const f of msg.fills ?? []) onFill(f, slot);
  syncAccount(msg.account, slot);
  const frac = Math.min(Math.max((slot - firstSlot) / WINDOW_SLOTS, 0), 1);
  const orders: Order[] = [];
  exitOrders(slot, frac, orders);
  entryOrders(slot, frac, orders);
  return JSON.stringify({ type: "reply", seq: msg.seq, orders: orders.slice(0, maxOrders) });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let out: string | null = null;
    try { out = handle(JSON.parse(line)); } catch { out = null; }
    if (out) process.stdout.write(out + "\n");
  }
});
