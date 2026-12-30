// Local mock test: no network, no real account, no real orders.
//
// Spins up a local HTTP server that mimics predicted.gg
// (account / positions / orders), the Kraken ticker, and the
// Hyperliquid funding endpoint, then drives bot/bot.mjs runTick()
// against it. Also checks the bind nonce format and the main.ts
// copy logic in a temp directory.
//
// Run: node test/mock-test.mjs   (exit code 0 = all PASS)

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runTick, loadState } from "../bot/bot.mjs";
import { computeNonce, base32EncodeLowerNoPad } from "../bot/bind.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

// --- Mock market/account state ---------------------------------------------
const PRICES = { BTC: 100000, ETH: 3000 };
const mock = {
  equity: 100000,
  funding: { BTC: 0.0000125, ETH: 0.0000125 }, // +0.00125%/h, the usual baseline
  positions: new Map(), // symbol -> qty (signed)
  orders: [], // every order the mock received
};

function priceOf(symbol) {
  return symbol.startsWith("BTC") ? PRICES.BTC : PRICES.ETH;
}

function applyFill(order) {
  const price = priceOf(order.symbol);
  let qty;
  if (order.qty !== undefined) qty = Number(order.qty);
  else qty = Number(order.notional) / price;
  const signed = order.side === "buy" ? qty : -qty;
  const next = (mock.positions.get(order.symbol) || 0) + signed;
  if (Math.abs(next) < 1e-12) mock.positions.delete(order.symbol);
  else mock.positions.set(order.symbol, next);
}

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === "/v1/account") {
      json({ equity: mock.equity, cash: mock.equity, buying_power: mock.equity });
    } else if (url.pathname === "/v1/positions") {
      json({
        items: [...mock.positions.entries()].map(([symbol, qty]) => ({
          symbol,
          qty: String(qty),
        })),
      });
    } else if (url.pathname === "/v1/orders" && req.method === "POST") {
      const order = JSON.parse(body);
      mock.orders.push(order);
      applyFill(order);
      json({
        order: { id: `mock-${mock.orders.length}`, ...order, status: "filled" },
        receipt: { ok: true },
      });
    } else if (url.pathname === "/kraken") {
      json({
        error: [],
        result: {
          BTCUSD: { a: [String(PRICES.BTC + 10)], b: [String(PRICES.BTC - 10)] },
          ETHUSD: { a: [String(PRICES.ETH + 1)], b: [String(PRICES.ETH - 1)] },
        },
      });
    } else if (url.pathname === "/hyperliquid") {
      json([
        { universe: [{ name: "BTC" }, { name: "ETH" }] },
        [{ funding: String(mock.funding.BTC) }, { funding: String(mock.funding.ETH) }],
      ]);
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

function makeCfg(statePath, overrides = {}) {
  return {
    apiBase: base,
    krakenUrl: `${base}/kraken`,
    hyperliquidUrl: `${base}/hyperliquid`,
    apiKey: "mock-key-not-real",
    raceCommit8: "abcd1234",
    dryRun: false,
    once: true,
    pollSec: 300,
    statePath,
    timeoutMs: 5000,
    ...overrides,
  };
}

function freshStatePath() {
  return join(mkdtempSync(join(tmpdir(), "funding-harvest-test-")), "bot-state.json");
}

function resetMock() {
  mock.equity = 100000;
  mock.funding = { BTC: 0.0000125, ETH: 0.0000125 };
  mock.positions = new Map();
  mock.orders = [];
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

const TAG_RE = /^mf1\.abcd1234\.\d+$/;

try {
  // 1) Batched build with correct tagging, reaching >= 10 fills.
  await test("batched build: 3 ticks x (2 spot buys + 2 perp sells), tagged, each <= 25% equity", async () => {
    resetMock();
    const cfg = makeCfg(freshStatePath());
    for (let tick = 0; tick < 3; tick++) {
      const before = mock.orders.length;
      const actions = await runTick(cfg);
      assert.equal(actions.length, 4, `tick ${tick} should place 4 orders`);
      assert.equal(mock.orders.length, before + 4);
    }
    assert.equal(mock.orders.length, 12, "full build = 12 window fills (>= 10 required)");
    const seqs = new Set();
    for (const order of mock.orders) {
      assert.match(order.client_order_id, TAG_RE, "tag format mf1.<commit8>.<n>");
      seqs.add(order.client_order_id);
      assert.equal(order.asset_class, "crypto");
      assert.equal(order.type, "market");
      assert.equal(order.time_in_force, "gtc");
      const notional = Number(order.notional);
      assert.ok(notional > 0 && notional <= 25000, "single order <= 25% of $100k equity");
      assert.equal(notional, 6000, "batch = 18% target / 3 batches = $6,000");
    }
    assert.equal(seqs.size, 12, "client_order_ids are unique");
    // Positions are delta-neutral per pair at 18% of equity.
    assert.ok(Math.abs(mock.positions.get("BTC-USD") * PRICES.BTC - 18000) < 1);
    assert.ok(Math.abs(mock.positions.get("BTC-PERP.HYPERLIQUID") * PRICES.BTC + 18000) < 1);
    assert.ok(Math.abs(mock.positions.get("ETH-USD") * PRICES.ETH - 18000) < 1);
    assert.ok(Math.abs(mock.positions.get("ETH-PERP.HYPERLIQUID") * PRICES.ETH + 18000) < 1);
    // A fourth tick at target places nothing.
    const actions = await runTick(cfg);
    assert.equal(actions.length, 0, "at target and balanced: no churn");
    assert.equal(mock.orders.length, 12);
  });

  // 2) Funding turns negative -> that pair is closed, perp first.
  await test("negative funding closes the pair (perp buy-back before spot sale)", async () => {
    resetMock();
    const cfg = makeCfg(freshStatePath());
    for (let tick = 0; tick < 3; tick++) await runTick(cfg);
    assert.equal(mock.orders.length, 12);
    mock.funding.BTC = -0.00001; // below -0.000005 close threshold
    const actions = await runTick(cfg);
    assert.equal(actions.length, 2, "only the BTC pair closes; ETH keeps harvesting");
    assert.equal(actions[0].symbol, "BTC-PERP.HYPERLIQUID");
    assert.equal(actions[0].side, "buy");
    assert.equal(actions[1].symbol, "BTC-USD");
    assert.equal(actions[1].side, "sell");
    assert.match(actions[0].client_order_id, TAG_RE);
    assert.match(actions[1].client_order_id, TAG_RE);
    assert.equal(mock.positions.has("BTC-USD"), false);
    assert.equal(mock.positions.has("BTC-PERP.HYPERLIQUID"), false);
    assert.ok(mock.positions.has("ETH-USD"), "ETH pair untouched");
  });

  // 3) Drawdown below $99,000 flattens everything and halts.
  await test("equity below $99,000 flattens all positions and halts", async () => {
    resetMock();
    mock.equity = 98999;
    mock.positions.set("BTC-USD", 0.18);
    mock.positions.set("BTC-PERP.HYPERLIQUID", -0.18);
    mock.positions.set("ETH-USD", 6);
    mock.positions.set("ETH-PERP.HYPERLIQUID", -6);
    const statePath = freshStatePath();
    const cfg = makeCfg(statePath);
    const actions = await runTick(cfg);
    assert.equal(actions.length, 4, "all four legs closed");
    assert.equal(mock.positions.size, 0, "flat after risk stop");
    assert.equal(loadState(statePath).halted, true, "halted flag persisted");
    const again = await runTick(cfg);
    assert.equal(again.length, 0, "halted bot places no further orders");
    assert.equal(mock.orders.length, 4);
  });

  // 4) Intraday loss > 0.8% also flattens and halts.
  await test("daily loss over 0.8% flattens and halts", async () => {
    resetMock();
    const statePath = freshStatePath();
    const cfg = makeCfg(statePath);
    await runTick(cfg); // records day-start equity = 100000, builds batch 1
    assert.equal(mock.orders.length, 4);
    mock.equity = 99100; // -0.9% on the day, still above the $99,000 floor
    const actions = await runTick(cfg);
    assert.equal(actions.length, 4, "flatten orders placed");
    assert.equal(mock.positions.size, 0);
    assert.equal(loadState(statePath).halted, true);
  });

  // 5) DRY_RUN computes orders but sends nothing.
  await test("DRY_RUN places no orders on the server", async () => {
    resetMock();
    const cfg = makeCfg(freshStatePath(), { dryRun: true });
    const actions = await runTick(cfg);
    assert.equal(actions.length, 4, "dry run still reports intended orders");
    for (const order of actions) assert.match(order.client_order_id, TAG_RE);
    assert.equal(mock.orders.length, 0, "nothing reached the mock server");
    assert.equal(mock.positions.size, 0);
  });

  // 6) Funding in the hold band (0 to +0.0005%/h) adds nothing.
  await test("funding in hold band: no new orders", async () => {
    resetMock();
    mock.funding = { BTC: 0.000001, ETH: 0 };
    const cfg = makeCfg(freshStatePath());
    const actions = await runTick(cfg);
    assert.equal(actions.length, 0);
    assert.equal(mock.orders.length, 0);
  });

  // 7) Bind nonce: deterministic, mf1: + 40 lowercase base32 chars.
  await test("bind nonce format and determinism", async () => {
    const a = computeNonce("predicted-crypto-week-02", "acct-1", "agent-1");
    const b = computeNonce("predicted-crypto-week-02", "acct-1", "agent-1");
    const c = computeNonce("predicted-crypto-week-02", "acct-1", "agent-2");
    assert.equal(a, b, "same inputs -> same nonce");
    assert.notEqual(a, c, "different agent -> different nonce");
    assert.match(a, /^mf1:[a-z2-7]{40}$/);
    // RFC 4648 test vectors for the hand-rolled base32 (lowercase, no pad).
    assert.equal(base32EncodeLowerNoPad(Buffer.from("f")), "my");
    assert.equal(base32EncodeLowerNoPad(Buffer.from("fo")), "mzxq");
    assert.equal(base32EncodeLowerNoPad(Buffer.from("foo")), "mzxw6");
    assert.equal(base32EncodeLowerNoPad(Buffer.from("foob")), "mzxw6yq");
    assert.equal(base32EncodeLowerNoPad(Buffer.from("fooba")), "mzxw6ytb");
    assert.equal(base32EncodeLowerNoPad(Buffer.from("foobar")), "mzxw6ytboi");
  });

  // 8) main.ts copies PREDICTED.json to the output dir (temp dirs only;
  //    no fake PREDICTED.json is left in the repository).
  await test("main.ts copies PREDICTED.json to output directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "funding-harvest-main-"));
    const outDir = join(dir, "output");
    copyFileSync(join(repoRoot, "main.ts"), join(dir, "main.ts"));
    const payload = JSON.stringify({ handle: "mock", order: {}, receipt: {} });
    writeFileSync(join(dir, "PREDICTED.json"), payload);
    execFileSync(process.execPath, [join(dir, "main.ts")], {
      env: { ...process.env, PREDICTED_OUTPUT_DIR: outDir },
      stdio: "pipe",
    });
    assert.equal(readFileSync(join(outDir, "PREDICTED.json"), "utf8"), payload);
  });

  console.log(`\nAll ${passed} mock tests PASS`);
} finally {
  server.close();
}
