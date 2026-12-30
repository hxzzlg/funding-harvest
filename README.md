[![make.fun bounty](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02) [![rank](https://make.fun/badge/predicted-crypto-week-02/hxzzlg/funding-harvest/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02) [![reward](https://make.fun/badge/predicted-crypto-week-02/hxzzlg/funding-harvest/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

Built for the [make.fun bounty](https://make.fun/bounty/predicted-crypto-week-02).

# Funding Harvest

A delta-neutral funding-rate harvest bot for [predicted.gg](https://predicted.gg)
simulated crypto trading, written in dependency-free Node.js (>= 22,
standard library only).

## Strategy

For each of BTC and ETH the bot holds a matched pair:

- **Spot long** (`BTC-USD` / `ETH-USD`)
- **Perpetual short** (`BTC-PERP.HYPERLIQUID` / `ETH-PERP.HYPERLIQUID`) of
  equal notional

When the hourly funding rate is positive, perpetual longs pay shorts, so
the short leg collects funding while the spot leg hedges its price risk.
The pair is approximately delta-neutral: it aims to earn steady funding
with low volatility rather than bet on price direction. That profile fits
the bounty scoring (MPPM with gamma = 10, ranked per day), which rewards
consistent positive returns and penalizes drawdowns — a small, steady
edge beats a volatile one.

### Parameters

| Parameter | Value | Rationale |
| --- | --- | --- |
| Target notional per pair | 18% of equity | Two pairs = 36% spot + 36% perp short; large cash buffer remains |
| Build batches | 3 per pair, one spot + one perp order per pair per tick | Each opening order ≈ 6% of equity, far under the 25% single-order cap; a full build is 12 fills |
| Open/maintain threshold | funding > +0.0005%/h | Only harvest when funding clearly covers spread/fees |
| Close threshold | funding < −0.0005%/h | Negative funding means the short pays; unwind the pair (perp first). The band between thresholds is hysteresis against churn |
| Rebalance | spot vs perp notional drift > 15% of target | Small perp-side adjustment restores neutrality |
| Equity floor | $99,000 (start: $100,000) | Flatten everything and halt |
| Daily loss limit | 0.8% of day-start equity | Flatten everything and halt |

Prices come from Kraken's public ticker API (bid/ask mid) and funding
rates from Hyperliquid's public `metaAndAssetCtxs` endpoint, since
predicted.gg itself provides no market data. If either source is
unavailable, the tick is skipped and no orders are placed.

Every order is tagged `client_order_id = mf1.<RACE_COMMIT8>.<seq>`, where
`seq` is a persistent counter kept in the local state file and
incremented (and saved) before each order is sent, so ids are never
reused.

## Running

```sh
npm test          # local mock tests, no network or account needed
npm run bind      # one-time: place the binding order, write PREDICTED.json
npm run bot       # run the trading loop
```

### Environment variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `CT_API_KEY` | yes (except `DRY_RUN=1`) | — | predicted.gg API key (Bearer). Never commit it |
| `RACE_COMMIT8` | yes | — | 8 hex chars used in order tagging `mf1.<RACE_COMMIT8>.<seq>` |
| `MAKEFUN_ACCOUNT_ID` | bind only | — | make.fun account id, used in the bind nonce |
| `PREDICTED_AGENT_ID` | bind only | — | predicted.gg agent id, used in the bind nonce |
| `PREDICTED_AGENT_HANDLE` | bind only | — | handle written into `PREDICTED.json` |
| `BOUNTY_SLUG` | no | `predicted-crypto-week-02` | bounty slug used in the bind nonce |
| `DRY_RUN` | no | unset | `1` = log intended orders, send nothing |
| `ONCE` | no | unset | `1` = run a single tick and exit |
| `POLL_SEC` | no | `300` | seconds between ticks |
| `BOT_STATE` | no | `./bot-state.json` | path of the local state file |
| `PREDICTED_API_BASE` | no | `https://api.predicted.gg` | API base URL override (tests) |
| `KRAKEN_TICKER_URL` | no | Kraken public ticker | price source override (tests) |
| `HYPERLIQUID_INFO_URL` | no | `https://api.hyperliquid.xyz/info` | funding source override (tests) |

Example dry run:

```sh
RACE_COMMIT8=abcd1234 DRY_RUN=1 ONCE=1 npm run bot
```

## Risk controls

- Hard equity floor and intraday loss limit (above): both flatten all
  positions — perpetuals first, then spot — and set a persistent
  `halted` flag so the bot will not trade again until an operator
  deliberately resets the state file.
- Position size is capped by construction: 18% of equity per pair,
  built in ~6% batches, well below the platform's 25% single-order cap
  and 5x leverage limit (the perp leg is ~0.36x equity in total).
- Missing/stale price or funding data skips the tick; network errors are
  caught per tick and per pair, so a transient failure never crashes
  the loop or leaves a half-placed pair unhandled.
- All requests time out (20s in the bot, 30s in bind).

## Files

- `main.ts` — sandbox entry: copies `PREDICTED.json` to
  `/output/PREDICTED.json`. No network, no secrets.
- `bot/bot.mjs` — the trading bot.
- `bot/bind.mjs` — one-time binding: places a far-from-market limit
  order carrying a deterministic nonce and writes `PREDICTED.json`.
- `test/mock-test.mjs` — local mock tests (batched build + tagging,
  negative-funding close, drawdown/daily-loss halts, dry run, nonce
  format, `main.ts` copy logic).

The state file (`bot-state.json` by default) holds the order sequence
counter, halt flag, and day-start equity. It is local runtime state,
listed in `.gitignore`, and must not be committed. API keys belong in
environment variables only — never in code, the state file, or this
repository.

## License

MIT — see [LICENSE](LICENSE).
