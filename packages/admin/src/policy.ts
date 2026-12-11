// Creates a Guard policy with the default checks (cg.aggregate first, cg.pool for unlisted mints, at
// TEMPLATE_VERSION) and prints its address, e.g. for the gateway's GUARD_SPONSOR_POLICIES. Checks
// that the templates it pins are published first. A plan only, unless --yes. An existing policy is
// shown, never changed.
//   POLICY_OWNER_KEYPAIR=~/keys/owner.json node packages/admin/src/policy.ts --id 1 [--agent <pubkey>] [--yes]
// Options: --id (u64, default 1), --agent (default the owner), --min-signatures (default 3),
// --max-age-s (45), --max-drift-s (30), --max-swaps-per-day (10).
// Env: RPC_URL (default devnet), TEMPLATE_VERSION (default 1), CU_PRICE.
import { parseArgs } from "node:util";
import anchor from "@anchor-lang/core";
import {
  BN,
  EXPECTED_PROGRAM_ID,
  TEMPLATE_VERSION,
  connect,
  die,
  loadKeypair,
  ok,
  policyPda,
  pubkey,
  requireProgram,
  rpcHost,
  send,
  templateDefs,
  templatePda,
  todo,
  vaultPda,
} from "./guard.ts";

const { web3 } = anchor;

// Policy params per family (spec v0.2 §7; DEFAULT_PARAMS in packages/template, AGG_PARAMS and
// POOL_PARAMS in the program tests): p0 max_deviation_bps, p1 max_trade_usd, p2 max_ref_age_s, then
// the family's own.
const CHECKS = [
  { family: 1, params: [150, 1000, 60, 1_000_000, 10, 0, 0, 0] }, // cg.aggregate: p3 min_volume_usd, p4 max_size_bps_volume
  { family: 2, params: [150, 1000, 60, 50_000, 200, 10, 0, 0] }, // cg.pool: p3 min_reserve_usd, p4 max_size_bps_reserve, p5 min_tx_1h
];

const { values } = parseArgs({
  options: {
    id: { type: "string", default: "1" },
    agent: { type: "string" },
    "min-signatures": { type: "string", default: "3" },
    "max-age-s": { type: "string", default: "45" },
    "max-drift-s": { type: "string", default: "30" },
    "max-swaps-per-day": { type: "string", default: "10" },
    yes: { type: "boolean", default: false },
  },
});
const int = (name: string, max: number) => {
  const s = (values as any)[name] as string;
  if (!/^\d+$/.test(s) || Number(s) > max) die(`--${name} must be an integer from 0 to ${max}`);
  return Number(s);
};
if (!/^\d+$/.test(values.id!) || BigInt(values.id!) >= 2n ** 64n) die("--id must be a u64");
const id = BigInt(values.id!);

const signer = loadKeypair("POLICY_OWNER_KEYPAIR");
const g = connect(signer);
const owner = signer.publicKey;
const agent = values.agent ? pubkey(values.agent, "--agent") : owner;
const params = {
  checks: CHECKS.map((c) => ({ family: c.family, templateVersion: TEMPLATE_VERSION, params: c.params })),
  minSignatures: int("min-signatures", 64),
  maxAttestationAgeS: int("max-age-s", 2 ** 32 - 1),
  maxFutureDriftS: int("max-drift-s", 2 ** 32 - 1),
  maxSwapsPerDay: int("max-swaps-per-day", 2 ** 16 - 1),
};
if (params.minSignatures < 1 || params.maxAttestationAgeS < 1 || params.maxSwapsPerDay < 1) {
  die("--min-signatures, --max-age-s and --max-swaps-per-day must be at least 1");
}

console.log(`Policy: Guard ${EXPECTED_PROGRAM_ID} on ${rpcHost()}`);
await requireProgram(g);
const policy = policyPda(g, owner, id);
const vault = vaultPda(g, policy);
console.log(`  owner      ${owner.toBase58()} (POLICY_OWNER_KEYPAIR)`);
console.log(`  id         ${id}`);
console.log(`  policy     ${policy.toBase58()}`);
console.log(`  vault      ${vault.toBase58()}`);

// Every family the policy pins must have a finalized template at the version.
console.log(`Templates (version ${TEMPLATE_VERSION})`);
for (const c of CHECKS) {
  const variants = templateDefs().filter((t) => t.family === c.family);
  let finalized = 0;
  for (const t of variants) {
    const head = await (g.program.account as any).template.fetchNullable(templatePda(g, t.family, TEMPLATE_VERSION, t.variant));
    if (head?.finalized) finalized++;
  }
  if (finalized !== variants.length) die(`family ${c.family}: ${finalized} of ${variants.length} templates finalized; run scripts/deploy/init.sh --yes first`);
  ok(`family ${c.family}: ${finalized} templates finalized`);
}

const existing = await (g.program.account as any).policy.fetchNullable(policy);
if (existing) {
  ok(`policy exists: agent ${existing.agent.toBase58()}, ${existing.paused ? "PAUSED" : "active"}, ` +
    `min_signatures ${existing.params.minSignatures}, ${existing.params.checks.length} checks (not changed)`);
  console.log();
  console.log(`GUARD_SPONSOR_POLICIES entry: ${policy.toBase58()}`);
  process.exit(0);
}

console.log("Plan");
todo(`init_policy id ${id}, agent ${agent.toBase58()}`);
console.log(`       checks ${params.checks.map((c) => `family ${c.family} v${c.templateVersion} [${c.params.join(",")}]`).join("; ")}`);
console.log(`       min_signatures ${params.minSignatures}, max_attestation_age_s ${params.maxAttestationAgeS}, ` +
  `max_future_drift_s ${params.maxFutureDriftS}, max_swaps_per_day ${params.maxSwapsPerDay}`);
if (!values.yes) {
  console.log();
  console.log("Dry run. Re-run with --yes to create the policy.");
  process.exit(0);
}
const ix = await (g.program.methods as any)
  .initPolicy(new BN(id.toString()), agent, params)
  .accountsPartial({ owner, policy, vault, systemProgram: web3.SystemProgram.programId })
  .instruction();
console.log(`  init_policy ${await send(g, [ix])}`);
console.log();
console.log(`GUARD_SPONSOR_POLICIES entry: ${policy.toBase58()}`);
