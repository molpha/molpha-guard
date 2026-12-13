# @molpha/guard

The Molpha Guard client. It makes one call to the Guard API and builds the transaction that brackets a
swap with `guarded_open` and `guarded_close`. It reads no Guard account: the API's answer names every
account the instruction needs.

```ts
import { check, guardedSwapTx } from "@molpha/guard";

// 1. Run the check as a Molpha round. A sponsored policy needs no payment.
const result = await check(
  { policy, inMint, outMint, inAmount: 1_000_000_000n, minOut: 150_000_000n },
  { apiUrl: "https://guard-api.molpha.io" },
);
if (result.verdict.name !== "PASS") return; // BLOCK_PRICE, BLOCK_LIQUIDITY, ...

// 2. Bracket the swap, sign as the agent and send right away: the policy accepts the attestation only
// for max_attestation_age_s.
const tx = await guardedSwapTx(connection, { result, agent, swapInstructions, lookupTables });
tx.sign([agentKeypair]);
await connection.sendTransaction(tx);
```

## Paying for a check

Pass `payment` in the options:

| `payment` | What happens |
| --- | --- |
| none | A sponsored policy runs free. Otherwise the gateway's 402 quote is thrown as a `GuardApiError` with `code: "payment_required"` and `quote` |
| `{ kind: "x402", pay }` | On a 402, `pay(quote)` signs the quote and returns the `PAYMENT-SIGNATURE` value; the same body is posted again with it |
| `{ kind: "requestAuth", consumerAuthority, subscriptionOwner, sign }` | Renders first, then signs the RequestAuth digest (`MOLPHA_REQAUTH_V1`) over the rendered source with a fresh `authTimestamp`. `keypairSigner(secretKey)` makes `sign` from a Solana secret key |
| `{ kind: "session", token }` | Sent as `Authorization: Bearer` |

A 409 (a round for this feed already ran this tick) is retried one tick later: `ROUND_TICK_MS` plus up
to half a tick of jitter. A 503 is retried after its `Retry-After`, up to `maxRetryAfterSeconds`
(default 10). At most `maxRetries` (default 3) of either. Nothing else is retried, and every retry is a
new round that costs again.

## Trust

The agent need not trust the API's verdict. `guarded_open` re-renders the source from the template, the
policy's params, the hint and the mint aliases, and verifies the attestation; a wrong source fails with
`WrongSource`. `guardedSwapTx` refuses a result whose attested outcome is not PASS, since the program
would fail it with `CheckBlocked`.

## Lookup tables

A guarded swap without lookup tables is too big for most swap routes. Pass a table holding the
policy's fixed accounts (policy, config, vault, its token accounts, mints, template, registry, the
instructions sysvar, the token programs) and the route's own tables. `guardedSwapTx` throws when the
transaction is over 1,232 bytes.

## Tests

`pnpm test` runs, offline:
- the payment paths and retry rules against a mock Guard API;
- the instruction bytes against Anchor's encoder over the program's IDL (`test/molpha_guard.idl.json`, which CI checks against a fresh `anchor build`);
- a contract test on a real `/v1/check` answer written by `go/guardapi`'s `TestClientFixture`
  (`GUARD_WRITE_CLIENT_FIXTURE=1 go test ./guardapi -run TestClientFixture` regenerates it).
