# The demo: a guarded swap on a mainnet fork

`pnpm demo` (from the repository root) runs one guarded swap over a real Jupiter route, against real
mainnet liquidity, with a live check from Molpha's oracle nodes. Nothing touches mainnet: the swap runs on
a local [Surfpool](https://github.com/solana-foundation/surfpool) fork. See the
[repository README](../../README.md#run-the-demo) for setup and what each step shows.

## What the demo does

Mainnet has no Molpha or Guard program yet. The fork has everything else: real mints, pools and Jupiter.

1. **The fork.** If nothing answers at `FORK_RPC`, the demo starts
   `surfpool start --network mainnet` on that port, logs to the system temp folder
   (`molpha-guard-demo/surfpool.log`), and stops it at the end.
2. **Guard on the fork.** It copies from devnet, at the same addresses: the Guard program's data, then the
   program (in that order: the fork loads a program's code when the program account is written), the Guard
   config and the demo policy. It writes a fresh key into the policy as its agent (on a real network the
   owner names the agent with `set_agent`), and gives that key 10 SOL on the fork.
3. **The vault.** It creates the token accounts the swap needs and puts the swap amount plus 0.1 wSOL
   in the vault.
4. **The route.** A Jupiter quote, SOL → USDC; the check is asked about the quote's minimum out.
5. **The market.** Its own read of CoinGecko's `/simple/token_price/solana`, one token per call, and the
   policy's `cg.aggregate` rules applied to it. This is for display: the nodes read the same endpoint
   themselves.
6. **The verdict.** `check()` from `@molpha/guard` against the main Guard API, which runs the check as a
   round on Molpha's devnet nodes. Then it copies the check's template and the Molpha registry account to
   the fork: `guarded_open` verifies the attestation against that account and never calls the Molpha
   program.
7. **The swap.** One v0 transaction, `guarded_open` → the route → `guarded_close`, with a lookup table for
   the Guard accounts made on the fork and Jupiter's own tables. It prints the top-level instructions
   from the transaction's logs, and the vault's balances before and after.

Then, unless `--quick`, five swaps the program must refuse. Each is simulated on the fork, built without
the client's own checks so that the refusal shown is the program's:

| Swap | Refusal |
| --- | --- |
| The used PASS, sent again | `AttestationReplayed` |
| The used PASS, sent with the minimum lowered 5% | `WrongSource`: the program renders a different source than the attested one |
| A minimum 5% under the quote, which the nodes sign `BLOCK_PRICE` | `CheckBlocked` |
| That signed BLOCK with its value edited to PASS | `InvalidAttestation` |
| A trade a quarter above the policy's dollar limit, at a fair minimum, which the nodes sign `BLOCK_SIZE` | `CheckBlocked` |

**Why the check names devnet USDC.** The check is asked for devnet USDC
(`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`), which the devnet Guard program aliases to mainnet USDC.
The API therefore renders the source with mainnet USDC, so the attestation is exactly the one
`guarded_open` expects for a swap into real USDC on the fork, where the out mint needs no alias.

## Options

| Option | Default | |
| --- | --- | --- |
| `--quick` | off | The guarded swap only, without the refusals |
| `--pause` | off | Wait for Enter between steps (not between the verdict and the swap: the verdict is good for 45 s) |
| `--in-sol` | `1` | The SOL the vault lends for the swap |
| `--slippage-bps` | `50` | Jupiter's slippage |
| `--dexes` | `Whirlpool,Raydium CLMM,Meteora DLMM` | Venues the route may use, or `all` |
| `--max-accounts` | `32` | Jupiter's account budget for the route |

Variables, all optional, also read from `.env` (see [`.env.example`](../../.env.example)):
`FORK_RPC` (`http://127.0.0.1:8999`), `SURFPOOL` (the binary, if not on `PATH`, in `~/.local/bin` or in
`~/.cargo/bin`), `DEVNET_RPC`, `GUARD_API` (`https://guard-api.molpha.io`), `POLICY` (the demo policy),
`JUPITER_API` (`https://lite-api.jup.ag/swap/v1`), `COINGECKO_DEMO_API_KEY`.

## Cost and limits

- **Checks.** A run uses three checks from the main Guard API's sponsored budget for the demo policy
  (500 a day), one with `--quick`. The demo prints what is left.
- **CoinGecko.** Without `COINGECKO_DEMO_API_KEY` the demo's own read uses the keyless API, which allows
  only a few calls a minute; when it is refused, the demo says so and goes on (the check does not depend
  on it).
- **Venues.** Proprietary market makers can fill below their quote on a fork: HumidiFi failed with
  Jupiter error 6001 (slippage) on 2026-12-14, while Scorch filled. The default therefore names ordinary
  AMMs.
- **Fork state.** The fork fetches each mainnet account the first time it is used, so a route sees mainnet
  as of that moment. On a fork that is already running, the vault's balances carry over between runs.
- **Explorers.** Public explorers in a browser usually cannot read a local RPC, so the demo prints the
  transaction's trace itself.
