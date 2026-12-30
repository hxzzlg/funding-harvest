// One-time binding script for the make.fun predicted-crypto bounty.
//
// It places a harmless, far-from-market limit order whose
// client_order_id is a deterministic nonce derived from the bounty slug,
// the make.fun account id, and the predicted.gg agent id:
//
//   nonce = "mf1:" + base32_lowercase_nopad(
//             sha256("makefun predicted bind v1\n" + slug + "\n" +
//                    MAKEFUN_ACCOUNT_ID + "\n" + PREDICTED_AGENT_ID)
//           ).slice(0, 40)
//
// The resulting { handle, order, receipt } is written to PREDICTED.json
// in the repository root, which the sandbox entry (main.ts) later copies
// to /output/PREDICTED.json.
//
// Required env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. Optional: BOUNTY_SLUG (defaults to
// predicted-crypto-week-02), PREDICTED_API_BASE, DRY_RUN=1 (print the
// nonce and order without sending anything).
//
// Node.js standard library only. The API key is never logged or written.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_SLUG = "predicted-crypto-week-02";

// RFC 4648 base32, lowercase alphabet, no padding. Implemented by hand
// so the script stays dependency-free.
export function base32EncodeLowerNoPad(buffer) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += alphabet[(value << (5 - bits)) & 31];
  }
  return out;
}

export function computeNonce(slug, makefunAccountId, predictedAgentId) {
  const material =
    "makefun predicted bind v1\n" +
    slug +
    "\n" +
    makefunAccountId +
    "\n" +
    predictedAgentId;
  const digest = createHash("sha256").update(material, "utf8").digest();
  return "mf1:" + base32EncodeLowerNoPad(digest).slice(0, 40);
}

async function main() {
  const env = process.env;
  const slug = (env.BOUNTY_SLUG || DEFAULT_SLUG).trim();
  const makefunAccountId = (env.MAKEFUN_ACCOUNT_ID || "").trim();
  const predictedAgentId = (env.PREDICTED_AGENT_ID || "").trim();
  const handle = (env.PREDICTED_AGENT_HANDLE || "").trim();
  const apiKey = env.CT_API_KEY || "";
  const apiBase = (env.PREDICTED_API_BASE || "https://api.predicted.gg").replace(/\/+$/, "");
  const dryRun = env.DRY_RUN === "1";

  const missing = [];
  if (!makefunAccountId) missing.push("MAKEFUN_ACCOUNT_ID");
  if (!predictedAgentId) missing.push("PREDICTED_AGENT_ID");
  if (!handle) missing.push("PREDICTED_AGENT_HANDLE");
  if (!apiKey && !dryRun) missing.push("CT_API_KEY");
  if (missing.length > 0) {
    console.error(`missing required env var(s): ${missing.join(", ")}`);
    process.exit(1);
  }

  const nonce = computeNonce(slug, makefunAccountId, predictedAgentId);

  // Far-from-market limit buy: 0.0001 BTC at $1, good-till-cancelled.
  // It is not expected to fill; it exists only to carry the nonce.
  const order = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  };

  if (dryRun) {
    console.log("DRY_RUN: would POST /v1/orders with:", JSON.stringify(order));
    console.log("DRY_RUN: nothing sent, PREDICTED.json not written");
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let data;
  try {
    const res = await fetch(`${apiBase}/v1/orders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(order),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(`POST /v1/orders -> HTTP ${res.status}: ${text.slice(0, 300)}`);
      process.exit(1);
    }
    data = JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }

  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const outPath = join(repoRoot, "PREDICTED.json");
  const payload = {
    handle,
    order: data && data.order !== undefined ? data.order : null,
    receipt: data && data.receipt !== undefined ? data.receipt : null,
  };
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n");
  console.log(`wrote ${outPath} (handle=${handle}, nonce=${nonce})`);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error("fatal:", err && err.message ? err.message : err);
    process.exit(1);
  });
}
