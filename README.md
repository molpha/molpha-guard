# Molpha Guard

**Guard rails for trading agents on Solana.** An agent that trades for a vault can be wrong, buggy, or
hijacked by a prompt. With Guard, every swap it makes must carry a fresh verdict that independent oracle
nodes signed after reading [CoinGecko](https://www.coingecko.com/en/api?utm_source=molpha-guard&utm_medium=referral): *is the price fair, is the token liquid, is the trade
small enough?* A Solana program checks that signature in the same transaction as the swap. Without a
PASS for that exact trade, the swap does not happen, whatever the agent does.

Built for [Long Tail](https://superteam.fun/earn/hackathon/long-tail) (CoinGecko API × Superteam), Trading & Financial Markets track.

**Try it in the browser: [molpha-guard-check.vercel.app](https://molpha-guard-check.vercel.app).** Pick a SOL → USDC trade
and ask the oracle nodes for a live signed verdict: a fair trade gets PASS, a bad price or an oversized
trade gets a BLOCK. The full swap runs in the demo below.

![The demo: CoinGecko's market, the nodes' signed PASS, and the guarded swap](docs/images/demo-swap.png)

## Run the demo

One command runs a guarded swap over a **real Jupiter route on a local fork of Solana mainnet**. The check
is a live round: Molpha's oracle nodes fetch CoinGecko and sign the verdict. No keys, no wallet, no real
funds: the agent is a fresh key made for the run and funded on the fork only.

You need [Node.js](https://nodejs.org) 24 or newer, [pnpm](https://pnpm.io/installation), and
[Surfpool](https://github.com/solana-foundation/surfpool) (the local mainnet fork):

```bash
curl -sL https://run.surfpool.run/ | bash
```

```bash
git clone https://github.com/molpha/molpha-guard.git && cd molpha-guard
```

```bash
pnpm install
```

```bash
pnpm demo
```

The demo starts Surfpool itself, runs for about a minute, and stops it at the end. It walks through seven
steps, each with what it proves and its result:

| Step | What you see |
| --- | --- |
| 1. Fork | Surfpool forks mainnet on your machine: real mints, pools and Jupiter |
| 2. Guard on the fork | The Guard program and a policy, copied from devnet; the policy's rules in plain words |
| 3. Vault | The vault (a program-owned account) holds the SOL; the agent holds nothing |
| 4. Route | A Jupiter quote, SOL → USDC, and the minimum the agent promises the vault |
| 5. Market | CoinGecko's prices, 24h volumes and update times, and each rule applied to them |
| 6. Verdict | The nodes' signed PASS, with a link to the round's public receipt |
| 7. Swap | One transaction: `guarded_open` → Jupiter route → `guarded_close`, traced from its logs, and the vault's balances |

Then it tries **five swaps a compromised agent might try**, and shows the program refusing each:

| The agent tries to | The program refuses with |
| --- | --- |
| reuse the PASS for a second swap | `AttestationReplayed` |
| use the PASS but promise the vault 5% less | `WrongSource`: a verdict covers one exact trade |
| swap at a minimum 5% under the quote | `CheckBlocked`: the nodes signed `BLOCK_PRICE` |
| edit that signed BLOCK into a PASS | `InvalidAttestation`: the signature no longer verifies |
| swap more than the policy's size limit | `CheckBlocked`: the nodes signed `BLOCK_SIZE` |

![Five refused swaps](docs/images/demo-refusals.png)

Options: `pnpm demo --pause` waits for Enter between steps; `pnpm demo --quick` skips the refusals;
`pnpm demo --help` lists the rest. Nothing needs configuring, but [`.env.example`](.env.example) lists what
can be set, such as a free CoinGecko Demo key for the demo's own price read. More in
[packages/fork-demo](packages/fork-demo/README.md).

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent
    participant J as Jupiter
    participant G as Guard API
    participant M as Molpha nodes
    participant CG as CoinGecko API
    participant S as Solana: Guard program
    A->>J: quote SOL → USDC (route, minimum out)
    A->>G: check(policy, SOL, USDC, amount, minimum)
    G->>G: read the policy on chain, render its check for this trade
    G->>M: the check as a private Molpha round (CoinGecko key sealed per node)
    M->>CG: /simple/token_price/solana (each node)
    M-->>G: verdict + one aggregate signature
    G-->>A: PASS, attestation, accounts
    A->>S: one transaction: guarded_open, Jupiter route, guarded_close
    S->>S: re-render the check, verify the signature against the Molpha registry, lend from the vault
    S->>S: close: sweep the output to the vault, refuse below the minimum
```

**The policy.** An owner creates a policy and a vault (both program accounts) and names an agent. The
policy lists which checks apply and their limits. The demo policy's rules for listed tokens:

| Rule | Limit | Verdict when broken |
| --- | --- | --- |
| Fresh data | CoinGecko updated both prices at most 60 s before the round | `BLOCK_STALE` |
| Liquidity | both tokens trade at least $1,000,000 in 24h | `BLOCK_LIQUIDITY` |
| Size | the trade is worth at most $1,000, and at most 0.1% of the thinner token's 24h volume | `BLOCK_SIZE` |
| Fair price | the minimum out is worth at least 98.5% of what is sold, at CoinGecko's prices | `BLOCK_PRICE` |

On top of these: at least 3 node signatures, a verdict at most 45 s old and newer than the last one used,
and at most 10 swaps a day.

**The check.** The Guard API turns the policy's rules and the trade into a Molpha data source: the
CoinGecko request, the fields it reads, and an expression that computes the verdict. The source is built
from a template stored on chain, so the program can build the same source itself. Molpha's oracle nodes
each fetch CoinGecko, compute the verdict and sign it together.

**The swap.** `guarded_open` builds the source again from the on-chain template, the policy's limits and
the trade's own amounts, and refuses unless the attestation is for exactly that source, is signed by
enough nodes of the current Molpha registry, says PASS, and is fresh. Only then does it lend the vault's
tokens to the agent. The agent's swap runs next, and `guarded_close` sweeps the output back to the vault
and refuses if it is below the checked minimum. The program requires exactly one open and one later
close in the transaction, so the agent can neither keep the tokens nor skip the check.

**Why the agent cannot cheat.** It never holds the vault's funds outside a guarded swap. It cannot pick
the check: the program builds it from the policy. It cannot reuse, edit or stretch a verdict: each covers
one exact trade, is signed by the nodes, and is accepted once, while fresh. It does not even have to be
trusted to call the Guard API honestly: the API's answer is checked on chain like the agent's.

**Long-tail tokens.** For a token CoinGecko lists only on-chain, a curator pins a pool for it, and the
`cg.pool` check prices it from that pool. Curators also alias test mints to real ones on devnet.

## How CoinGecko API is used

The data that decides every verdict comes from the CoinGecko API:

- **`/simple/token_price/solana`** (Pro API), with `include_24hr_vol` and `include_last_updated_at`, for
  both tokens of a swap. Each Molpha oracle node calls it during the round; price, 24h volume and update
  time feed the four rules above (the `cg.aggregate` check, [`packages/template/src/source.ts`](packages/template/src/source.ts)).
- **`/onchain/networks/solana/pools/{pool}`** (Pro API, GeckoTerminal data) for long-tail tokens: the
  `cg.pool` check reads the pinned pool's price, reserve and last-hour transactions.
- **Molpha's key stays secret.** The Guard API fills its CoinGecko Pro key into the source and seals it to
  each node's key, so the gateway relaying the round never sees it. The API also caps calls per second,
  minute and day ([`go/guardapi`](go/guardapi)).
- **The admin tools** read a pool's base and quote tokens from GeckoTerminal before a curator pins it
  ([`packages/admin/src/hint.ts`](packages/admin/src/hint.ts)).
- **The demo** reads the same `/simple/token_price` endpoint itself (keyless, or a Demo key) to show the
  numbers and apply the rules next to the nodes' verdict.

Price data by [CoinGecko](https://www.coingecko.com/en/api?utm_source=molpha-guard&utm_medium=referral).

## How Solana is used

- **The Guard program** (Anchor, [`programs/molpha_guard`](programs/molpha_guard)): policies and vaults
  as PDAs, check templates stored and finalized on chain, mint aliases and curated pool hints.
  `guarded_open` re-renders the check and verifies Molpha's aggregate signature against the Molpha
  registry account on chain (the [molpha-verifier](https://crates.io/crates/molpha-verifier) crate), then
  lends from the vault; `guarded_close` sweeps the output back. The instructions sysvar ensures the open and
  close bracket the swap in one transaction.
- **Molpha** runs its oracle network on Solana: the node registry, subscriptions and round settlement are
  in Molpha's own program. A check is paid by a sponsored subscription (the demo), per check in USDC with
  x402, or by the agent's own Molpha subscription.
- **Real routes:** the swap is a Jupiter route with address lookup tables, in one versioned transaction
  (about 900 bytes and 190,000 compute units).
- **The demo** runs on a [Surfpool](https://github.com/solana-foundation/surfpool) fork of mainnet, with
  the Guard accounts copied from devnet.
- **The client**, [`@molpha/guard`](https://www.npmjs.com/package/@molpha/guard) on npm, makes the check
  and builds the bracketed transaction for any route.

## Live on devnet

| | |
| --- | --- |
| Guard program | [`GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg`](https://explorer.solana.com/address/GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg?cluster=devnet) |
| Molpha program | [`MoLFzbM2hpKDGRmsbvB4vLdrNLHyZU8TkXQ1izbbtmB`](https://explorer.solana.com/address/MoLFzbM2hpKDGRmsbvB4vLdrNLHyZU8TkXQ1izbbtmB?cluster=devnet) |
| Demo policy | [`4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV`](https://explorer.solana.com/address/4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV?cluster=devnet) |
| Demo vault | [`2QpjpQ5M6KEyihFtjvqnfFXYbuC3AhNu2D8VpFBwkjCD`](https://explorer.solana.com/address/2QpjpQ5M6KEyihFtjvqnfFXYbuC3AhNu2D8VpFBwkjCD?cluster=devnet) |
| Guard API | `https://guard-api.molpha.io` (`GET /v1/info`, `POST /v1/render`, `POST /v1/check`) |
| Round receipts | `https://app.molpha.io/rounds/<round id>` |
| A guarded swap on devnet | [`h35WdzmK…`](https://explorer.solana.com/tx/h35WdzmKwHmnVxmu1qoZTJJdERFaPxaBfKuLLUFk3HvCq6mNu6YBY9mLSyxqy7KyG7QiunEMVzBr34qufbLvd8e?cluster=devnet) |

Devnet has no real market, so the devnet swap trades a test token; the mainnet fork shows real routes.

A round's public receipt: the signed value 1 is PASS, signed by 3 of the round's 5 nodes.

![A round's public receipt](docs/images/round-receipt.png)

## Repository

| Path | What it is |
| --- | --- |
| [`programs/molpha_guard`](programs/molpha_guard) | The Guard program (Anchor 1.2.1) |
| [`tests`](tests) | Program tests on LiteSVM, including the Molpha verifier |
| [`packages/client`](packages/client) | `@molpha/guard`: the check and the bracketed transaction |
| [`packages/template`](packages/template) | The check sources and templates, and the test vectors in [`vectors`](vectors) |
| [`packages/admin`](packages/admin), [`scripts/deploy`](scripts/deploy) | Deploy, templates, policies, aliases and hints |
| [`packages/fork-demo`](packages/fork-demo) | The demo |
| [`packages/check-page`](packages/check-page) | The [check page](https://molpha-guard-check.vercel.app): runs the check for a SOL → USDC trade |
| [`go/guardcheck`](go/guardcheck), [`go/guardapi`](go/guardapi) | Rendering in Go, and the Guard API ([deploy](docs/guard-api-deploy.md)) |

Checks, as CI runs them:

```bash
pnpm install && pnpm test
```

```bash
cd go && go vet ./... && go test ./...
```

```bash
anchor build && cargo test -p molpha_guard && cargo test -p guard-tests
```

## Built during the hackathon

Molpha's oracle network (nodes, gateway, its Solana program and the verifier) existed before 1 December
and is used as it is. **Everything in this repository was built from 1 December** (first commit on
3 December): the check design and its templates, the Guard program, the Guard API with its sponsored
checks (paid from a Molpha subscription through a delegate key, so a policy can offer free checks to its
agents), the `@molpha/guard` client, the admin tools, the demo and the check page.

## Limits

- **Devnet only.** Molpha has no mainnet deployment yet, so the demo copies Guard onto a mainnet fork. The
  oracle nodes are Molpha's devnet nodes: each round's committee is 5 nodes, and 3 must sign.
- **Fair against CoinGecko's price.** A PASS means the trade is within the policy's limits of CoinGecko's
  aggregate price at the time of the round; the route itself still decides the fill, and `guarded_close`
  holds it to the checked minimum.
- **The demo's routes** use ordinary AMMs by default (`--dexes all` for any venue): one proprietary market
  maker (HumidiFi) fills below its quote on a fork.
- **Sponsored budget.** The demo policy's checks are free up to 500 a day; a run uses three.

## License

[MIT](LICENSE)
