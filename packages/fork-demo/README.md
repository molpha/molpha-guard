# Guarded swap on a mainnet fork

One guarded swap over a real Jupiter route, against real mainnet liquidity, with a live Guard check
from the real nodes. Nothing touches mainnet: the swap runs on a local
[Surfpool](https://surfpool.run) fork.

Mainnet has no Molpha or Guard program yet. The fork has everything else: real mints, pools and
Jupiter. The script copies what mainnet lacks from devnet, at the same addresses:

- the Guard program and its program data;
- the Guard config, the check's template and the policy;
- the Molpha registry account that the attestation is verified against. `guarded_open` reads this
  account and never calls the Molpha program, so the program itself is not needed on the fork.

Then it:

1. funds the agent and the vault, on the fork only;
2. asks Jupiter for a SOL → USDC quote;
3. asks the main Guard API for a check of that trade, which runs a real round on the devnet stack;
4. sends `guarded_open` → the Jupiter route → `guarded_close` as one v0 transaction to the fork;
5. prints what the vault paid and got.

**Why the check names devnet USDC.** The check is asked for devnet USDC, which the devnet Guard
program aliases to mainnet USDC. The API therefore renders the source with mainnet USDC, so the
attestation is exactly the one `guarded_open` expects for a swap into real USDC on the fork, where the
out mint needs no alias.

## Run it

Start the fork from any folder:

```bash
surfpool start --network mainnet --no-tui --no-studio --no-deploy -q 0 -p 8999 -w 9000
```

Then run the swap from the repository root (after `pnpm install`):

```bash
AGENT_KEYPAIR=~/keys/demo-owner.json node packages/fork-demo/src/fork-swap.ts --in-sol 1 --attacks
```

`AGENT_KEYPAIR` is the demo policy's agent. The script never sends anything with it except to the fork.

| Option | Default | |
| --- | --- | --- |
| `--in-sol` | `1` | The amount the vault lends for the swap. |
| `--slippage-bps` | `50` | Jupiter's slippage. The check is asked about the quote's minimum out. |
| `--dexes` | `Whirlpool,Raydium CLMM,Meteora DLMM` | Venues the route may use. |
| `--max-accounts` | `32` | Jupiter's account budget for the route. |
| `--attacks` | off | Also show the program refusing three swaps (below). |

| Variable | Default |
| --- | --- |
| `FORK_RPC` | `http://127.0.0.1:8999` |
| `DEVNET_RPC` | `https://api.devnet.solana.com` |
| `GUARD_API` | `https://guard-api.molpha.io` |
| `POLICY` | the demo policy, `4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV` |
| `JUPITER_API` | `https://lite-api.jup.ag/swap/v1` |

## `--attacks`

After the honest swap, the script simulates three swaps on the fork. The program refuses each:

| Swap | Refusal |
| --- | --- |
| The used attestation, sent again | `AttestationReplayed` |
| A fresh pass, sent with the minimum lowered 5% | `WrongSource`: the program renders another source than the attested one |
| A minimum 5% under the quote, which the nodes attest `BLOCK_PRICE` | `CheckBlocked` |

The client refuses the second and third before building them. The script builds these swaps without
the client's checks, so the refusals shown are the program's.

## Cost and limits

- Each run uses one unit of the main Guard API's sponsored budget (500 a day). With `--attacks` it
  uses three.
- **Venues.** The default leaves out proprietary market makers (Scorch, HumidiFi, SolFi, …). Their
  programs refuse quotes that are not refreshed every few slots, and a fork's copy of their state never
  is. Ordinary AMMs fill as on mainnet.
- **Fork state.** The fork fetches mainnet accounts when it first needs them, so a route sees mainnet
  as of that moment.
- **Lookup tables.** The script makes a lookup table for the Guard accounts on the fork. Jupiter's
  tables cover the route. A typical run is about 900 bytes and 190k CU.
