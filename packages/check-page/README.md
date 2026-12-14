# Check page

A web page that runs Guard's check for a SOL → USDC trade: pick a trade, see CoinGecko's numbers
against the policy's rules, then ask Molpha's oracle nodes for a signed verdict (PASS or a BLOCK) with a
link to the round's public receipt. It runs the check only; the swap itself is in
[`pnpm demo`](../fork-demo/README.md).

Live at [molpha-guard-check.vercel.app](https://molpha-guard-check.vercel.app) (Vercel project `molpha-guard-check`, Molpha team).

```bash
pnpm dev   # http://127.0.0.1:3000
```

## How it is built

- `public/index.html`: the page, with no build step. It asks Jupiter for quotes from the browser.
- `api/info.ts`: the demo policy's rules (a `/v1/render`, which runs no round) and today's sponsored
  checks. The Guard API sends no CORS headers, so the page reaches it through these routes.
- `api/check.ts`: one live check on the demo policy (devnet USDC, aliased to mainnet USDC for CoinGecko).
- `api/market.ts`: CoinGecko's `/simple/token_price` for both tokens, kept 20 s for every visitor.
- `dev.ts`: serves the page and the routes locally, as Vercel does.

Deploy on Vercel with this folder as the project root (`vercel deploy` from here). No setting is required.

| Variable | Default | What it does |
| --- | --- | --- |
| `GUARD_API` | `https://guard-api.molpha.io` | The Guard API |
| `POLICY` | the demo policy | The policy checked |
| `PAGE_RESERVE` | `150` | Sponsored checks the page leaves each day for `pnpm demo` runs (3 each) |
| `COINGECKO_DEMO_API_KEY` | none | Optional: CoinGecko's free Demo key, for higher limits. Set it in the deployment, never in the repo |

## Limits

- Each check spends one of the demo policy's 500 sponsored checks a day. The page stops when
  `PAGE_RESERVE` are left, and allows one check per visitor every 4 s (per server instance).
- The page's own marks are a guess from its CoinGecko read. The nodes read CoinGecko's paid API, which
  can be fresher, so the signed verdict is the answer.
- Only SOL → USDC: the Guard API reads mints on devnet, and only these have devnet aliases.
