# Check page and owner page

Two web pages for Guard on devnet, live at [molpha-guard-check.vercel.app](https://molpha-guard-check.vercel.app)
(Vercel project `molpha-guard-check`, Molpha team; every push to `main` deploys).

- **Check a swap** (`/`): pick a SOL → USDC trade, see CoinGecko's numbers against the policy's rules,
  then ask Molpha's oracle nodes for a signed verdict (PASS or a BLOCK) with a link to the round's public
  receipt. It runs the check only; the swap itself is in [`pnpm demo`](../fork-demo/README.md).
- **Your policies** (`/owner`): connect a wallet on devnet and manage your own Guard policies. You can
  create one with the rules you pick, set or change its agent's key, deposit and withdraw, pause it, edit
  its rules, and see its guarded swaps. Your agent then trades through the [Guard MCP server](../mcp/README.md).

```bash
pnpm dev   # http://127.0.0.1:3000
```

## How it is built

- `public/index.html`: the check page, with no build step. It asks Jupiter for quotes from the browser.
- `public/owner.html`, `public/owner.js`: the owner page, with no build step. It finds wallets through the
  Wallet Standard (Phantom, Solflare, Backpack) and asks them only to sign. The routes build every
  transaction and simulate it first, so the wallet is never shown one that would fail.
- `api/info.ts`: the demo policy's rules (a `/v1/render`, which runs no round) and today's sponsored
  checks. The Guard API sends no CORS headers, so the page reaches it through these routes.
- `api/check.ts`: one live check on the demo policy (devnet USDC, aliased to mainnet USDC for CoinGecko).
- `api/market.ts`: CoinGecko's `/simple/token_price` for both tokens, kept 20 s for every visitor.
- `api/policies.ts`: a wallet's policies. `api/policy.ts`: one policy with its vault, sponsored checks and swaps.
- `api/tx.ts`: builds an owner transaction (`init_policy`, `update_policy`, `set_agent`, `pause_policy`,
  a deposit, `withdraw`) for the wallet to sign, and sends the signed one. It relays only transactions
  that call Guard, the token programs, the system program and the compute budget.
- `lib/guard.ts`: the Guard program's accounts and instructions, encoded from its IDL.
- `dev.ts`: serves the pages and the routes locally, as Vercel does.

Deploy on Vercel with this folder as the project root (`vercel deploy` from here). No setting is required.

| Variable | Default | What it does |
| --- | --- | --- |
| `GUARD_API` | `https://guard-api.molpha.io` | The Guard API |
| `POLICY` | the demo policy | The policy the check page checks |
| `PAGE_RESERVE` | `150` | Sponsored checks the check page leaves each day for `pnpm demo` runs (3 each) |
| `COINGECKO_DEMO_API_KEY` | none | Optional: CoinGecko's free Demo key, for higher limits. Set it in the deployment, never in the repo |
| `SOLANA_RPC_URL` | `https://api.devnet.solana.com` | Devnet RPC for the owner page. The public one rate-limits; a private one is better. Set it in the deployment, never in the repo |
| `GUARD_PROGRAM_ID` | `GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg` | The Guard program |

## Limits

- Each check on the check page spends one of the demo policy's 500 sponsored checks a day. The page
  stops when `PAGE_RESERVE` are left, and allows one check per visitor every 4 s (per server instance).
- The check page's own marks are a guess from its CoinGecko read. The nodes read CoinGecko's paid API,
  which can be fresher, so the signed verdict is the answer.
- The check page does only SOL → USDC; the owner page and the MCP server take any token the policy covers.
- The owner page lists swaps that happened on devnet. Swaps an agent makes through the MCP server run on a
  local mainnet fork, so they appear in the agent's answers, not here.
