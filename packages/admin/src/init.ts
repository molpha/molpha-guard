// Initializes a deployed Guard program: the config (the deployer becomes admin and curator), an
// optional separate curator, and every template of vectors/render.json at TEMPLATE_VERSION
// (init_template, write_template in chunks, finalize_template against the generator's keccak).
// Idempotent: what is already on chain is checked, not redone. A plan only, unless --yes.
//   DEPLOYER_KEYPAIR=~/keys/deployer.json node packages/admin/src/init.ts [--yes]
// Env: RPC_URL (default devnet), GUARD_CURATOR (base58, optional), TEMPLATE_VERSION (default 1), CU_PRICE.
import {
  CU_PRICE,
  EXPECTED_PROGRAM_ID,
  TEMPLATE_BODY_OFFSET,
  TEMPLATE_VERSION,
  configPda,
  connect,
  die,
  keccakHex,
  loadKeypair,
  ok,
  pubkey,
  requireProgram,
  rpcHost,
  send,
  templateDefs,
  templatePda,
  todo,
  type TemplateDef,
} from "./guard.ts";
import anchor from "@anchor-lang/core";

const { web3 } = anchor;
const YES = process.argv.includes("--yes");
// write_template data per transaction: well under the 1232-byte packet with three accounts.
const CHUNK = 900;

const signer = loadKeypair("DEPLOYER_KEYPAIR");
const g = connect(signer);
const admin = signer.publicKey;
const accounts = g.program.account as any;
const methods = g.program.methods as any;

console.log(`Init: Guard ${EXPECTED_PROGRAM_ID} on ${rpcHost()}`);
console.log(`  admin      ${admin.toBase58()} (DEPLOYER_KEYPAIR)`);
await requireProgram(g);

type Step = { what: string; run: () => Promise<void> };
const steps: Step[] = [];

// Config.
const config = configPda(g);
const cfg = await accounts.guardConfig.fetchNullable(config);
let curatorNow = admin.toBase58();
console.log("Config");
if (!cfg) {
  todo(`init_config at ${config.toBase58()} (admin and curator = ${admin.toBase58()})`);
  steps.push({
    what: "init_config",
    run: async () => {
      const ix = await methods.initConfig().accountsPartial({ admin, config, systemProgram: web3.SystemProgram.programId }).instruction();
      console.log(`  init_config ${await send(g, [ix])}`);
    },
  });
} else {
  if (!cfg.admin.equals(admin)) die(`config admin is ${cfg.admin.toBase58()}, not DEPLOYER_KEYPAIR ${admin.toBase58()}`);
  curatorNow = cfg.curator.toBase58();
  ok(`config ${config.toBase58()}: admin = deployer, curator ${curatorNow}, ${cfg.paused ? "PAUSED" : "not paused"}`);
}

// Curator.
const wantCurator = process.env.GUARD_CURATOR ? pubkey(process.env.GUARD_CURATOR, "GUARD_CURATOR") : null;
if (wantCurator && wantCurator.toBase58() !== curatorNow) {
  todo(`set_curator ${wantCurator.toBase58()} (was ${curatorNow})`);
  steps.push({
    what: "set_curator",
    run: async () => {
      const ix = await methods.setCurator(wantCurator).accountsPartial({ admin, config }).instruction();
      console.log(`  set_curator ${await send(g, [ix])}`);
    },
  });
} else if (wantCurator) {
  ok(`curator ${curatorNow}`);
}

// Templates.
console.log(`Templates (version ${TEMPLATE_VERSION})`);
const v = TEMPLATE_VERSION;
for (const t of templateDefs()) {
  const address = templatePda(g, t.family, v, t.variant);
  const label = `${t.familyName} variant ${t.variant} (${t.name}, ${t.body.length} bytes) at ${address.toBase58()}`;
  const info = await g.connection.getAccountInfo(address);
  if (!info) {
    todo(`publish ${label}`);
    steps.push({ what: `publish ${t.name}`, run: () => publish(t, address, true) });
    continue;
  }
  if (!info.owner.equals(g.programId)) die(`${address.toBase58()} is not owned by the Guard program`);
  const head = await accounts.template.fetch(address);
  const body = info.data.subarray(TEMPLATE_BODY_OFFSET, TEMPLATE_BODY_OFFSET + head.len);
  if (head.finalized) {
    if (keccakHex(body) !== t.keccak) {
      die(`${label} is published with other bytes (keccak ${keccakHex(body)}): a changed template needs a new TEMPLATE_VERSION`);
    }
    ok(`${label} finalized, keccak 0x${t.keccak.slice(0, 16)}…`);
  } else {
    if (head.len !== t.body.length) {
      die(`${label} was started with length ${head.len}, not ${t.body.length}: publish under a new TEMPLATE_VERSION`);
    }
    todo(`finish ${label} (started, not finalized)`);
    steps.push({ what: `finish ${t.name}`, run: () => publish(t, address, false) });
  }
}

async function publish(t: TemplateDef, template: InstanceType<typeof web3.PublicKey>, create: boolean) {
  if (create) {
    const ix = await methods
      .initTemplate(t.family, v, t.variant, t.body.length)
      .accountsPartial({ admin, config, template, systemProgram: web3.SystemProgram.programId })
      .instruction();
    console.log(`  ${t.name}: init_template ${await send(g, [ix])}`);
  }
  for (let off = 0; off < t.body.length; off += CHUNK) {
    const bytes = t.body.subarray(off, off + CHUNK);
    const ix = await methods.writeTemplate(off, bytes).accountsPartial({ admin, config, template }).instruction();
    console.log(`  ${t.name}: write_template [${off}, ${off + bytes.length}) ${await send(g, [ix])}`);
  }
  const ix = await methods
    .finalizeTemplate(Array.from(Buffer.from(t.keccak, "hex")))
    .accountsPartial({ admin, config, template })
    .instruction();
  console.log(`  ${t.name}: finalize_template ${await send(g, [ix])}`);
}

console.log();
if (steps.length === 0) {
  console.log("Nothing to do: the program is initialized.");
  process.exit(0);
}
if (!YES) {
  const lamports = await g.connection.getBalance(admin);
  console.log(`${steps.length} step(s) to run; deployer balance ${(lamports / 1e9).toFixed(3)} SOL, priority ${CU_PRICE} micro-lamports/CU.`);
  console.log("Dry run. Re-run with --yes to initialize.");
  process.exit(0);
}
for (const s of steps) await s.run();
console.log();
console.log("Initialized. Re-run without --yes to check.");
