// Funding-harvest bot for predicted.gg (simulated trading, crypto only).
//
// Strategy: delta-neutral funding harvest with low volatility.
// For each of BTC and ETH, hold spot long + perpetual short of equal
// notional. When the hourly funding rate is positive, shorts receive
// funding from longs, while the spot leg hedges the perp's price risk,
// so the pair earns funding with (ideally) near-zero directional exposure.
//
// Node.js standard library only, zero dependencies. No secret is ever
// written to disk or logged; the API key comes from the environment.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Strategy parameters (constants, with rationale)
// ---------------------------------------------------------------------------

// Per-pair target notional as a fraction of equity. Two pairs (BTC, ETH)
// at 18% each mean spot occupies 36% of equity and perp shorts total 36%
// notional: meaningful funding income while keeping a large cash buffer
// against margin calls, price gaps between the legs, and fees.
export const TARGET_FRACTION_PER_PAIR = 0.18;

// Only build / maintain a pair while its hourly funding rate is above
// this (0.0005%/h ≈ 4.4%/yr). Below it, expected funding no longer
// clearly covers spread/fees and operational risk, so we stop adding.
export const FUNDING_OPEN_THRESHOLD = 0.000005;

// If funding turns negative beyond this (-0.0005%/h), the short leg is
// paying funding instead of receiving it: close the whole pair. The gap
// between the open and close thresholds is hysteresis, so a rate
// hovering near zero does not cause churn.
export const FUNDING_CLOSE_THRESHOLD = -0.000005;

// Build each pair in 3 batches (one spot + one perp order per pair per
// tick). Each opening order is therefore ~6% of equity, far below the
// platform's 25%-of-equity single-order cap, and a full build produces
// 2 pairs x 2 legs x 3 batches = 12 window fills (the bounty needs >= 10).
export const BATCHES_PER_PAIR = 3;

// Rebalance the perp leg when spot vs perp notional drift apart by more
// than 15% of the pair's target notional (e.g. after a price move).
export const REBALANCE_DEVIATION_FRACTION = 0.15;

// Hard drawdown stop: starting equity is $100,000. Below $99,000 we
// flatten everything and halt — the funding edge is small and steady,
// so a >1% loss means something is wrong and capital preservation wins.
export const EQUITY_FLOOR = 99000;

// Intraday stop: losing more than 0.8% in a single UTC day also
// flattens everything and halts.
export const DAILY_LOSS_LIMIT_FRACTION = 0.008;

// Ignore dust adjustments below this notional (USD).
export const MIN_ORDER_NOTIONAL = 10;

// Assets traded: spot symbol + perpetual symbol per pair.
export const PAIRS = [
  { asset: "BTC", spot: "BTC-USD", perp: "BTC-PERP.HYPERLIQUID" },
  { asset: "ETH", spot: "ETH-USD", perp: "ETH-PERP.HYPERLIQUID" },
];

// ---------------------------------------------------------------------------
// Config from environment
// ---------------------------------------------------------------------------

export function configFromEnv(env = process.env) {
  const raceCommit8 = (env.RACE_COMMIT8 || "").trim();
  if (!/^[0-9a-fA-F]{8}$/.test(raceCommit8)) {
    throw new Error(
      "RACE_COMMIT8 env var is required and must be exactly 8 hex characters"
    );
  }
  const dryRun = env.DRY_RUN === "1";
  const apiKey = env.CT_API_KEY || "";
  if (!apiKey && !dryRun) {
    throw new Error("CT_API_KEY env var is required (unless DRY_RUN=1)");
  }
  return {
    apiBase: (env.PREDICTED_API_BASE || "https://api.predicted.gg").replace(/\/+$/, ""),
    krakenUrl:
      env.KRAKEN_TICKER_URL ||
      "https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=BTC/USD,ETH/USD",
    hyperliquidUrl: env.HYPERLIQUID_INFO_URL || "https://api.hyperliquid.xyz/info",
    apiKey,
    raceCommit8: raceCommit8.toLowerCase(),
    dryRun,
    once: env.ONCE === "1",
    pollSec: Math.max(10, Number(env.POLL_SEC) || 300),
    statePath: env.BOT_STATE || "./bot-state.json",
    timeoutMs: 20000,
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function num(v) {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : NaN;
}

// Format a quantity/notional as a plain decimal string (no exponent),
// trimming trailing zeros. The API expects qty/notional as strings.
export function decimalString(value, maxDecimals = 8) {
  if (!Number.isFinite(value)) throw new Error(`not a finite number: ${value}`);
  let s = value.toFixed(maxDecimals);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

async function fetchJson(url, { method = "GET", headers = {}, body, timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON body: surface via error below if status is bad */
    }
    if (!res.ok) {
      throw new Error(`${method} ${url} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Market data parsers (exported for unit tests)
// ---------------------------------------------------------------------------

// Kraken public Ticker: { result: { "<pair>": { a: [ask,...], b: [bid,...] } } }
// Pair keys vary by asset version (e.g. XXBTZUSD, BTCUSD, XETHZUSD, ETHUSD),
// so match on the key containing BTC/XBT or ETH. Returns { BTC: mid, ETH: mid }.
export function parseKrakenTicker(data) {
  const prices = {};
  const result = data && typeof data === "object" ? data.result : null;
  if (!result || typeof result !== "object") return prices;
  for (const [key, v] of Object.entries(result)) {
    const k = key.toUpperCase();
    const asset = k.includes("BTC") || k.includes("XBT") ? "BTC" : k.includes("ETH") ? "ETH" : null;
    if (!asset || !v) continue;
    const ask = num(Array.isArray(v.a) ? v.a[0] : NaN);
    const bid = num(Array.isArray(v.b) ? v.b[0] : NaN);
    if (Number.isFinite(ask) && Number.isFinite(bid) && ask > 0 && bid > 0) {
      prices[asset] = (ask + bid) / 2;
    }
  }
  return prices;
}

// Hyperliquid metaAndAssetCtxs: [ { universe: [{name}, ...] }, [ {funding}, ... ] ]
// funding is the hourly rate as a decimal string. Returns { BTC: rate, ETH: rate }.
export function parseHyperliquidFunding(data) {
  const rates = {};
  if (!Array.isArray(data) || data.length < 2) return rates;
  const universe = data[0] && Array.isArray(data[0].universe) ? data[0].universe : [];
  const ctxs = Array.isArray(data[1]) ? data[1] : [];
  universe.forEach((u, i) => {
    const name = u && typeof u.name === "string" ? u.name.toUpperCase() : "";
    if (name !== "BTC" && name !== "ETH") return;
    const funding = ctxs[i] ? num(ctxs[i].funding) : NaN;
    if (Number.isFinite(funding)) rates[name] = funding;
  });
  return rates;
}

// ---------------------------------------------------------------------------
// State file: { seq, halted, day, dayStartEquity }
// seq is the persistent order counter used in client_order_id tagging.
// The state file is local runtime state and must not be committed.
// ---------------------------------------------------------------------------

export function loadState(statePath) {
  if (existsSync(statePath)) {
    try {
      const s = JSON.parse(readFileSync(statePath, "utf8"));
      return {
        seq: Number.isInteger(s.seq) && s.seq >= 0 ? s.seq : 0,
        halted: s.halted === true,
        day: typeof s.day === "string" ? s.day : null,
        dayStartEquity: num(s.dayStartEquity),
      };
    } catch (err) {
      log("state file unreadable, starting fresh:", err.message);
    }
  }
  return { seq: 0, halted: false, day: null, dayStartEquity: NaN };
}

export function saveState(statePath, state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// predicted.gg API client
// ---------------------------------------------------------------------------

class PredictedClient {
  constructor(cfg) {
    this.cfg = cfg;
  }

  headers() {
    return this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {};
  }

  async getAccount() {
    const data = await fetchJson(`${this.cfg.apiBase}/v1/account`, {
      headers: this.headers(),
      timeoutMs: this.cfg.timeoutMs,
    });
    const acct = data && data.account && typeof data.account === "object" ? data.account : data;
    return {
      equity: num(acct && acct.equity),
      cash: num(acct && acct.cash),
      buyingPower: num(acct && acct.buying_power),
    };
  }

  async getPositions() {
    const data = await fetchJson(`${this.cfg.apiBase}/v1/positions`, {
      headers: this.headers(),
      timeoutMs: this.cfg.timeoutMs,
    });
    const items = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
    const bySymbol = new Map();
    for (const item of items) {
      if (!item || typeof item.symbol !== "string") continue;
      const qty = num(item.qty);
      if (Number.isFinite(qty) && qty !== 0) bySymbol.set(item.symbol, qty);
    }
    return bySymbol;
  }

  async placeOrder(order) {
    return fetchJson(`${this.cfg.apiBase}/v1/orders`, {
      method: "POST",
      headers: this.headers(),
      body: order,
      timeoutMs: this.cfg.timeoutMs,
    });
  }
}

async function fetchPrices(cfg) {
  const data = await fetchJson(cfg.krakenUrl, { timeoutMs: cfg.timeoutMs });
  return parseKrakenTicker(data);
}

async function fetchFunding(cfg) {
  const data = await fetchJson(cfg.hyperliquidUrl, {
    method: "POST",
    body: { type: "metaAndAssetCtxs" },
    timeoutMs: cfg.timeoutMs,
  });
  return parseHyperliquidFunding(data);
}

// ---------------------------------------------------------------------------
// One tick of the strategy. Returns the list of orders placed (or, in
// DRY_RUN, that would have been placed). Never throws for market/API
// errors: a failed tick is logged and skipped so the loop survives.
// ---------------------------------------------------------------------------

export async function runTick(cfg, client = new PredictedClient(cfg)) {
  const state = loadState(cfg.statePath);
  const actions = [];

  if (state.halted) {
    log("halted flag set in state file; not trading. Delete/reset state to resume.");
    return actions;
  }

  // Place one order with race tagging. seq is incremented and persisted
  // BEFORE sending, so a crash can never cause a client_order_id reuse.
  async function send(order) {
    state.seq += 1;
    const tagged = {
      client_order_id: `mf1.${cfg.raceCommit8}.${state.seq}`,
      asset_class: "crypto",
      type: "market",
      time_in_force: "gtc",
      ...order,
    };
    saveState(cfg.statePath, state);
    if (cfg.dryRun) {
      log("DRY_RUN would place order:", JSON.stringify(tagged));
      actions.push(tagged);
      return { dryRun: true };
    }
    const result = await client.placeOrder(tagged);
    log("placed order:", JSON.stringify(tagged));
    actions.push(tagged);
    return result;
  }

  // Close a position fully by quantity (sell a long, buy back a short).
  async function closePosition(symbol, qty) {
    if (!Number.isFinite(qty) || qty === 0) return;
    await send({
      symbol,
      side: qty > 0 ? "sell" : "buy",
      qty: decimalString(Math.abs(qty)),
    });
  }

  let account, positions, prices, funding;
  try {
    [account, positions, prices, funding] = await Promise.all([
      client.getAccount(),
      client.getPositions(),
      fetchPrices(cfg),
      fetchFunding(cfg),
    ]);
  } catch (err) {
    log("tick skipped, data fetch failed:", err.message);
    return actions;
  }

  if (!Number.isFinite(account.equity) || account.equity <= 0) {
    log("tick skipped, equity unavailable:", account.equity);
    return actions;
  }
  for (const { asset } of PAIRS) {
    if (!Number.isFinite(prices[asset]) || prices[asset] <= 0) {
      log(`tick skipped, no price for ${asset}`);
      return actions;
    }
    if (!Number.isFinite(funding[asset])) {
      log(`tick skipped, no funding rate for ${asset}`);
      return actions;
    }
  }

  const equity = account.equity;
  log(
    `equity=${equity.toFixed(2)} cash=${Number.isFinite(account.cash) ? account.cash.toFixed(2) : "?"}` +
      PAIRS.map(
        ({ asset }) =>
          ` ${asset} price=${prices[asset].toFixed(2)} funding/h=${funding[asset]}`
      ).join("")
  );

  // Track the UTC day's starting equity for the intraday loss limit.
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today || !Number.isFinite(state.dayStartEquity)) {
    state.day = today;
    state.dayStartEquity = equity;
    saveState(cfg.statePath, state);
  }

  // --- Risk stops: flatten everything and halt ---------------------------
  const dailyLossBreached =
    Number.isFinite(state.dayStartEquity) &&
    equity < state.dayStartEquity * (1 - DAILY_LOSS_LIMIT_FRACTION);
  if (equity < EQUITY_FLOOR || dailyLossBreached) {
    log(
      `risk stop triggered (equity=${equity.toFixed(2)}, floor=${EQUITY_FLOOR}, ` +
        `dayStart=${state.dayStartEquity}); flattening all positions and halting`
    );
    // Perps first (remove leveraged/short exposure), then spot.
    for (const { perp } of PAIRS) {
      try {
        await closePosition(perp, positions.get(perp) || 0);
      } catch (err) {
        log("flatten perp failed:", perp, err.message);
      }
    }
    for (const { spot } of PAIRS) {
      try {
        await closePosition(spot, positions.get(spot) || 0);
      } catch (err) {
        log("flatten spot failed:", spot, err.message);
      }
    }
    // Any unexpected crypto position also gets closed.
    for (const [symbol, qty] of positions) {
      if (PAIRS.some((p) => p.spot === symbol || p.perp === symbol)) continue;
      try {
        await closePosition(symbol, qty);
      } catch (err) {
        log("flatten position failed:", symbol, err.message);
      }
    }
    state.halted = true;
    saveState(cfg.statePath, state);
    return actions;
  }

  // --- Per-pair logic ------------------------------------------------------
  for (const { asset, spot, perp } of PAIRS) {
    const price = prices[asset];
    const rate = funding[asset];
    const spotQty = positions.get(spot) || 0;
    const perpQty = positions.get(perp) || 0; // negative when short
    const spotNotional = spotQty * price;
    const perpNotional = Math.abs(perpQty) * price;
    const target = equity * TARGET_FRACTION_PER_PAIR;
    const batch = target / BATCHES_PER_PAIR;

    try {
      if (rate < FUNDING_CLOSE_THRESHOLD) {
        // Funding now pays the other side: unwind the pair, perp first.
        if (perpQty !== 0 || spotQty !== 0) {
          log(`${asset}: funding ${rate}/h below close threshold, closing pair`);
          await closePosition(perp, perpQty);
          await closePosition(spot, spotQty);
        } else {
          log(`${asset}: funding ${rate}/h negative, no position to close`);
        }
        continue;
      }

      if (rate <= FUNDING_OPEN_THRESHOLD) {
        // Hysteresis band: hold whatever we have, add nothing.
        log(`${asset}: funding ${rate}/h in hold band, no new orders`);
        continue;
      }

      const spotNeed = target - spotNotional;
      const perpNeed = target - perpNotional;
      const built = spotNeed <= target * 0.02 && perpNeed <= target * 0.02;

      if (built) {
        // Fully built: only fix a material delta drift, on the perp leg
        // (cheaper to adjust, no spot settlement), in one small order.
        const deviation = spotNotional - perpNotional;
        if (Math.abs(deviation) > target * REBALANCE_DEVIATION_FRACTION) {
          const adjust = Math.min(Math.abs(deviation), batch);
          if (adjust >= MIN_ORDER_NOTIONAL) {
            log(
              `${asset}: rebalancing perp by ${adjust.toFixed(2)} ` +
                `(spot=${spotNotional.toFixed(2)} perp=${perpNotional.toFixed(2)} target=${target.toFixed(2)})`
            );
            await send({
              symbol: perp,
              // Spot heavier than perp short -> sell more perp; else buy back.
              side: deviation > 0 ? "sell" : "buy",
              notional: decimalString(adjust, 2),
            });
          }
        } else {
          log(`${asset}: pair at target and balanced, holding for funding`);
        }
        continue;
      }

      // Building: at most one spot + one perp order per pair per tick,
      // each capped at one batch (~6% of equity, well under the 25% cap).
      if (spotNeed >= MIN_ORDER_NOTIONAL) {
        const notional = Math.min(batch, spotNeed);
        log(`${asset}: buying spot batch notional=${notional.toFixed(2)}`);
        await send({ symbol: spot, side: "buy", notional: decimalString(notional, 2) });
      }
      if (perpNeed >= MIN_ORDER_NOTIONAL) {
        const notional = Math.min(batch, perpNeed);
        log(`${asset}: selling perp batch notional=${notional.toFixed(2)}`);
        await send({ symbol: perp, side: "sell", notional: decimalString(notional, 2) });
      }
    } catch (err) {
      // One pair failing must not stop the other pair or crash the loop.
      log(`${asset}: order error (continuing):`, err.message);
    }
  }

  return actions;
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

async function main() {
  const cfg = configFromEnv();
  log(
    `funding-harvest starting: dryRun=${cfg.dryRun} once=${cfg.once} ` +
      `pollSec=${cfg.pollSec} state=${cfg.statePath}`
  );
  for (;;) {
    try {
      await runTick(cfg);
    } catch (err) {
      log("tick error (continuing):", err && err.message ? err.message : err);
    }
    if (cfg.once) break;
    const state = loadState(cfg.statePath);
    if (state.halted) {
      log("halted; exiting loop");
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, cfg.pollSec * 1000));
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(new Date().toISOString(), "fatal:", err.message);
    process.exit(1);
  });
}
