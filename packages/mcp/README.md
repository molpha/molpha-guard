# Guard MCP server

Tools for an AI agent that trades from a Guard vault. The agent reads the owner's policy and asks
Molpha's oracle nodes for a signed verdict on a trade. With a PASS, it swaps with its own key, in one
transaction that the Guard program checks.

| Tool | What it does |
| --- | --- |
| `guard_agent` | The agent's public key, and whether the policy names it as its agent |
| `guard_policy` | The policy's rules, its agent, whether it is paused, the vault's balances and the sponsored checks left today |
| `guard_check` | A live verdict on a trade (PASS or a BLOCK, signed by the nodes), with the round's receipt. No swap |
| `guard_swap` | Check, then swap: `guarded_open`, Jupiter's route and `guarded_close` in one transaction, signed by the agent |

Tokens are `SOL`, `USDC`, `wNEAR`, `GTR` or a devnet mint address. wNEAR and GTR are long-tail tokens:
CoinGecko lists them only on-chain. For those, the check reads the pool Molpha pinned for them, not
CoinGecko's aggregate price. The server picks the right check for each token.

## Where the swap runs

The policy, its vault and every verdict live on Solana devnet. Devnet has no real pools, and Molpha
has no mainnet deployment yet. So `guard_swap` runs on a local [Surfpool](https://github.com/solana-foundation/surfpool)
fork of mainnet, with real mints, pools and Jupiter routes. The server starts the fork if none is running
and stops it on exit. Onto the fork it copies, from devnet:

- the Guard program, its config and the owner's policy, unchanged;
- the check's template, the pinned pool's hint and the Molpha registry account;
- the owner's vault, token by token, under each token's mainnet mint.

The policy has to name this server's key as its agent; nothing is patched. No real funds move.

## Set up

1. Get the agent's key: `node src/call.ts guard_agent`. It is made on first use at
   `~/.config/molpha-guard/agent.json`, readable by you only. It needs no SOL, since it signs only on the fork.
2. On the [owner page](https://molpha-guard-check.vercel.app/owner), create a policy with that key as
   its agent (or set it with Change), and deposit some SOL.
3. Add the server to your agent. For Claude Code, from the repository root:

```bash
claude mcp add molpha-guard -e GUARD_POLICY=<your policy> -- node packages/mcp/src/server.ts
```

Then ask your agent to, for example, "check selling 0.01 SOL for GTR under my Guard policy, and swap it
if it passes".

Without an MCP host, call the tools from a terminal:

```bash
GUARD_POLICY=<your policy> node packages/mcp/src/call.ts guard_policy guard_swap '{"inToken":"SOL","outToken":"GTR","amount":"0.01"}'
```

Surfpool must be installed for `guard_swap`:

```bash
curl -sL https://run.surfpool.run/ | bash
```

## Settings

| Variable | Default | What it sets |
| --- | --- | --- |
| `GUARD_POLICY` | none | The policy (tools also take `policy`) |
| `AGENT_KEYPAIR` | `~/.config/molpha-guard/agent.json` | The agent's keypair file, made if missing |
| `GUARD_API` | `https://guard-api.molpha.io` | The Guard API |
| `SOLANA_RPC_URL` | `https://api.devnet.solana.com` | Devnet, where the policy and vault are read |
| `FORK_RPC` | `http://127.0.0.1:8999` | The fork; started with Surfpool when it is on this machine and not running |
| `JUPITER_DEXES` | `Whirlpool,Raydium,Raydium CLMM,Meteora DLMM` | Venues for the route, or `all` |
| `SURFPOOL` | found on `PATH` | The Surfpool binary |

## Limits

- **Payment.** Checks are free while Molpha sponsors them: 500 a day for the demo policy, and a few a
  day for every other policy. Past that, the Guard API asks for x402 payment, which this server does not
  make yet. It says so, and no round runs.
- **One verdict per trade.** A BLOCK is final for that exact trade: change the trade instead of retrying it.
- **Ordinary AMMs by default.** Some proprietary market makers fill below their quote on a fork.
