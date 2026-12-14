// Devnet mint aliases: the Guard program renders `real` wherever the test mint trades, so the nodes'
// CoinGecko legs price a devnet token as its mainnet counterpart (a devnet mint has no price).
// Signed by the Guard admin. Without --mint, lists every alias. A plan and a simulation only,
// unless --yes. The program has no instruction that removes an alias; re-point it instead.
//   ADMIN_KEYPAIR=~/keys/admin.json node packages/admin/src/alias.ts [--mint <test mint> --real <mainnet mint>] [--yes]
// The test mint must have the real mint's decimals (the program cannot check, the admin vouches).
// This reads the real mint on mainnet; where that fails, pass --real-decimals N.
// Env: RPC_URL (default devnet), MAINNET_RPC_URL (default the public mainnet RPC), CU_PRICE.
import { parseArgs } from "node:util";
import anchor from "@anchor-lang/core";
import {
  EXPECTED_PROGRAM_ID,
  aliasPda,
  configPda,
  connect,
  die,
  loadAdminKeypair,
  mintDecimals,
  ok,
  pubkey,
  requireProgram,
  rpcHost,
  send,
  simulate,
  todo,
  warn,
} from "./guard.ts";

const { web3 } = anchor;
const MAINNET_RPC_URL = process.env.MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com";
// The sources' scale budget assumes at most 9 decimals (MAX_DECIMALS in packages/template).
const MAX_DECIMALS = 9;

const { values } = parseArgs({
  options: {
    mint: { type: "string" },
    real: { type: "string" },
    "real-decimals": { type: "string" },
    yes: { type: "boolean", default: false },
  },
});

const g = connect(loadAdminKeypair());
const admin = g.signer.publicKey;
const accounts = g.program.account as any;
console.log(`Aliases: Guard ${EXPECTED_PROGRAM_ID} on ${rpcHost()}`);
await requireProgram(g);
const config = configPda(g);
const cfg = await accounts.guardConfig.fetchNullable(config);
if (!cfg) die(`no config at ${config.toBase58()}: run scripts/deploy/init.sh --yes first`);

if (!values.mint) {
  if (values.real || values["real-decimals"] || values.yes) die("--real, --real-decimals and --yes need --mint");
  const all = await accounts.mintAlias.all();
  if (all.length === 0) console.log("  no aliases");
  for (const a of all) console.log(`  ${a.account.mint.toBase58()} -> ${a.account.real.toBase58()}  (${a.publicKey.toBase58()})`);
  process.exit(0);
}
if (!values.real) die("--mint needs --real <mainnet mint>");
if (!cfg.admin.equals(admin)) die(`config admin is ${cfg.admin.toBase58()}, not ADMIN_KEYPAIR ${admin.toBase58()}`);
console.log(`  admin      ${admin.toBase58()} (ADMIN_KEYPAIR)`);

const mint = pubkey(values.mint, "--mint");
const real = pubkey(values.real, "--real");
if (mint.equals(real)) die("--mint and --real are the same mint");
const alias = aliasPda(g, mint);

// Decimals: the test mint on this cluster, the real one on mainnet (or as given).
const testDecimals = await mintDecimals(g.connection, mint);
if (testDecimals === null) die(`${mint.toBase58()} is not an initialized token mint on ${rpcHost()}`);
let realDecimals: number;
if (values["real-decimals"] !== undefined) {
  if (!/^\d+$/.test(values["real-decimals"]) || Number(values["real-decimals"]) > 255) die("--real-decimals must be an integer from 0 to 255");
  realDecimals = Number(values["real-decimals"]);
} else {
  let d: number | null;
  try {
    d = await mintDecimals(new web3.Connection(MAINNET_RPC_URL, "confirmed"), real);
  } catch (e) {
    die(`could not read ${real.toBase58()} on mainnet (${(e as Error).message}); pass --real-decimals N`);
  }
  if (d === null) die(`${real.toBase58()} is not a token mint on mainnet; pass --real-decimals N if that is expected`);
  realDecimals = d;
}
if (testDecimals !== realDecimals) die(`${mint.toBase58()} has ${testDecimals} decimals, ${real.toBase58()} has ${realDecimals}: an alias must keep decimals`);
ok(`decimals ${testDecimals} on both`);
if (testDecimals > MAX_DECIMALS) warn(`${testDecimals} decimals: the program refuses swaps of mints above ${MAX_DECIMALS}`);

const existing = await accounts.mintAlias.fetchNullable(alias);
if (existing?.real.equals(real)) {
  ok(`alias ${alias.toBase58()}: ${mint.toBase58()} -> ${real.toBase58()} already`);
  process.exit(0);
}
console.log("Plan");
if (existing) todo(`set_alias: re-point ${mint.toBase58()} from ${existing.real.toBase58()} to ${real.toBase58()}`);
else todo(`set_alias: ${mint.toBase58()} -> ${real.toBase58()} (new account ${alias.toBase58()})`);

const ix = await (g.program.methods as any)
  .setAlias(real)
  .accountsPartial({ admin, config, mint, alias, systemProgram: web3.SystemProgram.programId })
  .instruction();
await simulate(g, [ix]);
if (!values.yes) {
  console.log();
  console.log("Dry run. Re-run with --yes to send.");
  process.exit(0);
}
console.log(`  set_alias ${await send(g, [ix])}`);
const after = await accounts.mintAlias.fetch(alias);
if (!after.mint.equals(mint) || !after.real.equals(real)) die("the alias account does not hold what was sent");
ok(`alias ${alias.toBase58()}: ${mint.toBase58()} -> ${real.toBase58()}`);
