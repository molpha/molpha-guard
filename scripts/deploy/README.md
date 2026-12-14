# Deploying and initializing the Guard program

Scripts for devnet (or a local validator). Each one checks first and prints a plan. Only `--yes`
spends SOL. Only public keys and paths are printed, never key material.

| Script | What it does |
| --- | --- |
| `preflight.sh` | Read-only checks: toolchain, cluster, program ID in every place, build freshness and sBPF version, the Molpha program, deployer balance. |
| `deploy.sh [--yes]` | Runs preflight, then deploys or upgrades `target/deploy/molpha_guard.so`, then runs `verify.sh`. |
| `verify.sh` | Checks that the on-chain bytes are the local build and that the upgrade authority is the deployer. |
| `init.sh [--yes]` | Creates the config, with the deployer as admin and curator. Sets an optional curator. Publishes every template of `vectors/render.json` at `TEMPLATE_VERSION`. |
| `policy.sh --id N [--yes]` | Creates a policy with the default checks and prints its address. |
| `alias.sh [--mint M --real R] [--yes]` | Lists the devnet mint aliases, or sets one (`set_alias`, signed by the admin). Checks that both mints have the same decimals, reading the real one on mainnet. |
| `hint.sh [...] [--yes]` | Lists the curated hints, or sets one (`set_hint`) or removes one (`remove_hint`), signed by the curator. `--unlisted M --pool P` builds a cg.pool pin, reading the pool's base and quote from GeckoTerminal. |

`init.sh`, `policy.sh`, `alias.sh` and `hint.sh` run the TypeScript in `packages/admin`, an Anchor 1.2.1 client over
`target/idl/molpha_guard.json`. Run `pnpm install` once at the repository root first.

## Settings

| Variable | Default | Used by |
| --- | --- | --- |
| `DEPLOYER_KEYPAIR` | none, required | deploy, verify, init. This key pays fees, is the upgrade authority and becomes the Guard admin. It must be outside the repository. |
| `POLICY_OWNER_KEYPAIR` | none, required | policy. This key owns the policy and its vault. |
| `ADMIN_KEYPAIR` | `DEPLOYER_KEYPAIR` | alias. The Guard admin. |
| `CURATOR_KEYPAIR` | `ADMIN_KEYPAIR` | hint. The Guard curator. |
| `MAINNET_RPC_URL` | `https://api.mainnet-beta.solana.com` | alias. Where the real mint's decimals are read. |
| `GECKOTERMINAL_URL` | `https://api.geckoterminal.com/api/v2` | hint. Where a pool's base and quote are read. |
| `RPC_URL` | `https://api.devnet.solana.com` | all. Only the host is printed, because a URL may carry an API key. |
| `SOLANA_BIN_DIR` | the `solana` on `PATH` | deploy. Deploying sBPF v3 needs solana-cli 4.x, e.g. `~/.local/share/solana/install/releases/4.1.1/solana-release/bin`. |
| `GUARD_CURATOR` | the admin | init. The key that may set and remove hints. |
| `TEMPLATE_VERSION` | `1` | init, policy. It must match what policies pin. |
| `CU_PRICE` | `10000` | all. Priority fee in micro-lamports per CU. |

## Devnet run

```bash
anchor build --arch v3
export SOLANA_BIN_DIR=~/.local/share/solana/install/releases/4.1.1/solana-release/bin
export DEPLOYER_KEYPAIR=~/keys/guard-deployer.json
scripts/deploy/deploy.sh          # plan
scripts/deploy/deploy.sh --yes    # about 3.2 SOL of program rent and the same again for the upload buffer (refunded)
scripts/deploy/init.sh            # plan
scripts/deploy/init.sh --yes      # config + 5 templates, about 0.1 SOL of rent
POLICY_OWNER_KEYPAIR=~/keys/demo-owner.json scripts/deploy/policy.sh --id 1 --agent <agent pubkey> --yes
```

The last line prints `GUARD_SPONSOR_POLICIES entry: <address>`, which is the gateway's value. The
gateway also needs `GUARD_ENABLED=true` and `GUARD_PROGRAM_ID` set to the program ID.

## Behaviour

- **Idempotent.** Re-running checks what is on chain and does only what is missing. A finalized
  template whose bytes differ from `vectors/render.json` stops the run. A changed template needs a
  new `TEMPLATE_VERSION`, because published templates never change.
- **Interrupted publish.** A template that was started but not finalized is rewritten and finalized
  on the next run. If it was started with another length, it cannot be fixed and the run stops.
- **Existing policies.** `policy.sh` never changes an existing policy; it prints it.
- **Not set up by init.** Hints (`set_hint`, for the cg.pool checks of unlisted mints) and devnet mint
  aliases (`set_alias`) are curated per token: `hint.sh` and `alias.sh` set them. Both simulate the
  transaction in the dry run, so a plan the program would refuse stops there.
- **Aliases and hints.** A devnet mint has no CoinGecko price, so every devnet token a policy trades
  needs an alias to a mainnet mint with the same decimals. Hints name mainnet facts: the program looks
  a hint up by the rendered mint, which on devnet is the alias's real mint. There is no instruction
  that removes an alias; re-point it instead.
- **Interrupted deploy.** The upload buffer keeps its SOL. `solana program show --buffers` lists it.
  Resume with `--buffer`, or refund it with `solana program close`.

## Local rehearsal

1. Start `solana-test-validator` from solana-cli 4.1.1. All features are active, so sBPF v3 loads.
2. Fund two throwaway keys with `solana airdrop`.
3. Run the same commands with `RPC_URL=http://127.0.0.1:8899`.

Preflight warns that the cluster is not devnet and that the Molpha program is absent. Deploy and init
still work, but `guarded_open` cannot verify there.
