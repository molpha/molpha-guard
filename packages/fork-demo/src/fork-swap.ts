// A guarded swap over a real Jupiter route, on a local fork of Solana mainnet (Surfpool).
//
// Mainnet has no Molpha or Guard program yet. The fork has everything else: real mints, pools and
// Jupiter. This script copies onto the fork what mainnet lacks, from devnet, at the same addresses:
// the Guard program, its config, the check's template, the policy, and the Molpha registry account
// the attestation is verified against (only the account: guarded_open reads it, it never calls
// Molpha). Then it runs one guarded swap: a Jupiter quote, a live check through the Guard API (real
// nodes, real CoinGecko prices), and guarded_open → the Jupiter route → guarded_close in one
// transaction, sent to the fork.
//
// The check is asked for devnet USDC, which the devnet Guard program aliases to mainnet USDC: the
// API renders the source with the mainnet mint, so the attestation is exactly the one guarded_open
// expects for a swap into real USDC on the fork, where the out mint needs no alias.
//
//   surfpool start --network mainnet --no-tui --no-studio --no-deploy -q 0 -p 8999 -w 9000
//   AGENT_KEYPAIR=~/keys/demo-owner.json node packages/fork-demo/src/fork-swap.ts [--in-sol 1] [--slippage-bps 50] [--dexes "Whirlpool,Meteora DLMM"] [--attacks]
//
// AGENT_KEYPAIR is the policy's agent (the demo policy's owner and agent). Its SOL and the vault's
// wSOL are set on the fork, never on a real network. The check is a real round on the devnet stack:
// it uses one unit of the Guard API's sponsored budget (main) or needs a payment (dev).
// Env: FORK_RPC (default http://127.0.0.1:8999), DEVNET_RPC, GUARD_API (default the main API),
// POLICY (default the demo policy), JUPITER_API (default https://lite-api.jup.ag/swap/v1).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { associatedTokenAddress, check, guardedCloseIx, guardedOpenIx, guardedSwapTx, info, openArgs, vaultPda, type CheckResult, type GuardedOpenArgs } from "../../client/src/index.ts";

const FORK_RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8999";
const DEVNET_RPC = process.env.DEVNET_RPC ?? "https://api.devnet.solana.com";
const GUARD_API = process.env.GUARD_API ?? "https://guard-api.molpha.io";
const JUPITER_API = process.env.JUPITER_API ?? "https://lite-api.jup.ag/swap/v1";
const POLICY = new PublicKey(process.env.POLICY ?? "4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV");

const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
// Devnet USDC: the check's out mint. The devnet Guard program aliases it to USDC above.
const DEVNET_USDC = new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const BPF_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const { values } = parseArgs({
  options: {
    "in-sol": { type: "string", default: "1" },
    "slippage-bps": { type: "string", default: "50" },
    "max-accounts": { type: "string", default: "32" },
    // Ordinary AMMs only: proprietary market makers (Scorch, HumidiFi, SolFi, ...) refuse quotes
    // that are not refreshed every few slots, which a fork's copy of their state never is.
    dexes: { type: "string", default: "Whirlpool,Raydium CLMM,Meteora DLMM" },
    // Also show the program refusing: a minimum lowered after the check, a quote the check blocks,
    // and the used attestation sent again. Simulated on the fork; the blocked quote costs one more check.
    attacks: { type: "boolean", default: false },
  },
});
const inAmount = BigInt(Math.round(Number(values["in-sol"]) * 1e9));
if (!(inAmount > 0n)) die("--in-sol must be positive");
const slippageBps = Number(values["slippage-bps"]);

const devnet = new Connection(DEVNET_RPC, "confirmed");
const fork = new Connection(FORK_RPC, "confirmed");
const agent = loadKeypair("AGENT_KEYPAIR");
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const ok = (s: string) => console.log(`  \x1b[32mok\x1b[0m   ${s}`);

// 0. The fork is up, and forks mainnet.
step("Fork");
const forkUsdc = await fork.getAccountInfo(USDC).catch(() => die(`no RPC at ${FORK_RPC}: start surfpool (see the header)`));
if (!forkUsdc || !forkUsdc.owner.equals(TOKEN)) die(`${FORK_RPC} has no mainnet USDC mint: is it a mainnet fork?`);
ok(`${FORK_RPC} forks mainnet (USDC mint present)`);

// 1. Copy the Guard program, its config and the policy from devnet onto the fork, at the same
// addresses (the check's template and registry follow once the check names them).
step("Fork state from devnet");
const program = new PublicKey((await info({ apiUrl: GUARD_API })).guardProgram);
const programInfo = await devnet.getAccountInfo(program);
if (!programInfo?.owner.equals(BPF_UPGRADEABLE)) die(`${program} is not an upgradeable program on devnet`);
const programData = new PublicKey(programInfo.data.subarray(4, 36));
const config = PublicKey.findProgramAddressSync([Buffer.from("config")], program)[0];
await copy([
  ["Guard program", program],
  ["Guard program data", programData],
  ["Guard config", config],
  ["policy", POLICY],
]);

// 2. Fork-only funding: SOL for the agent, wSOL in the vault, empty token accounts for the swap.
const vault = vaultPda(program, POLICY);
const vaultWsol = associatedTokenAddress(vault, WSOL, TOKEN);
const agentWsol = associatedTokenAddress(agent.publicKey, WSOL, TOKEN);
const agentUsdc = associatedTokenAddress(agent.publicKey, USDC, TOKEN);
const vaultUsdc = associatedTokenAddress(vault, USDC, TOKEN);
await surfnet("surfnet_setAccount", [agent.publicKey.toBase58(), { lamports: 10_000_000_000 }]);
const createAta = (owner: PublicKey, mint: PublicKey) =>
  new TransactionInstruction({
    programId: ATA_PROGRAM,
    data: Buffer.from([1]), // CreateIdempotent
    keys: [
      { pubkey: agent.publicKey, isSigner: true, isWritable: true },
      { pubkey: associatedTokenAddress(owner, mint, TOKEN), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN, isSigner: false, isWritable: false },
    ],
  });
const syncNative = (account: PublicKey) => new TransactionInstruction({ programId: TOKEN, data: Buffer.from([17]), keys: [{ pubkey: account, isSigner: false, isWritable: true }] });
const vaultBefore = await tokenAmount(fork, vaultWsol);
const topUp = inAmount + 100_000_000n - (vaultBefore ?? 0n);
await sendFork([
  createAta(vault, WSOL),
  createAta(vault, USDC),
  createAta(agent.publicKey, WSOL),
  createAta(agent.publicKey, USDC),
  ...(topUp > 0n ? [SystemProgram.transfer({ fromPubkey: agent.publicKey, toPubkey: vaultWsol, lamports: topUp }), syncNative(vaultWsol)] : []),
]);
ok(`agent ${agent.publicKey.toBase58()} funded; vault ${vault.toBase58()} holds ${fmt((await tokenAmount(fork, vaultWsol))!, 9)} wSOL`);

// 3. A Jupiter quote on mainnet: the route, and the minimum out the check is asked about.
step(`Quote: ${Number(inAmount) / 1e9} SOL -> USDC on Jupiter`);
const quote = await getJson(`${JUPITER_API}/quote?inputMint=${WSOL}&outputMint=${USDC}&amount=${inAmount}&slippageBps=${slippageBps}&maxAccounts=${values["max-accounts"]}&dexes=${encodeURIComponent(values.dexes!)}`);
const minOut = BigInt(quote.otherAmountThreshold);
const route = (quote.routePlan ?? []).map((r: any) => r.swapInfo?.label).join(" -> ");
ok(`out ${fmt(BigInt(quote.outAmount), 6)} USDC via ${route}; minimum ${fmt(minOut, 6)} at ${slippageBps} bps slippage`);

// 4. The live check (devnet USDC names mainnet USDC through the alias; see the header).
step(`Check through ${GUARD_API}`);
const t0 = Date.now();
const devResult = await check({ policy: POLICY.toBase58(), inMint: WSOL.toBase58(), outMint: DEVNET_USDC.toBase58(), inAmount, minOut }, { apiUrl: GUARD_API });
const tCheck = Date.now();
console.log(`  verdict ${devResult.verdict.name}, paid by ${devResult.paidBy}, round ${devResult.roundId.slice(0, 16)}…, ${tCheck - t0} ms`);
if (devResult.request.namedOutMint !== USDC.toBase58()) die(`the API named ${devResult.request.namedOutMint} for devnet USDC, not mainnet USDC: is the alias set?`);
if (devResult.verdict.name !== "PASS") die(`the check did not pass: ${devResult.verdict.name}`);
ok(`attested source ${devResult.sourceId.slice(0, 18)}… names ${devResult.request.namedInMint.slice(0, 6)}… -> ${devResult.request.namedOutMint.slice(0, 6)}…`);
// The same check, for the fork's real out mint: no alias, same rendered source.
const result = withForkMint(devResult);

await copy([
  ["template", new PublicKey(result.accounts.template)],
  ["Molpha registry", new PublicKey(result.accounts.registry!)],
  ...(result.accounts.hint ? ([["hint", new PublicKey(result.accounts.hint)]] as [string, PublicKey][]) : []),
]);
if (result.accounts.inAlias) die("the in mint has an alias on devnet; this demo swaps from wSOL");

// 5. A lookup table on the fork for the Guard accounts; Jupiter's tables cover the route.
step("Transaction");
const swapIx = await postJson(`${JUPITER_API}/swap-instructions`, {
  quoteResponse: quote,
  userPublicKey: agent.publicKey.toBase58(),
  wrapAndUnwrapSol: false,
  destinationTokenAccount: agentUsdc.toBase58(),
});
const toIx = (i: any) =>
  new TransactionInstruction({
    programId: new PublicKey(i.programId),
    data: Buffer.from(i.data, "base64"),
    keys: i.accounts.map((a: any) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
  });
const swapInstructions = [...(swapIx.setupInstructions ?? []), swapIx.swapInstruction, ...(swapIx.cleanupInstruction ? [swapIx.cleanupInstruction] : [])].map(toIx);
const open = openArgs(result, agent.publicKey);
const guardKeys = [
  program, POLICY, config, vault, vaultWsol, vaultUsdc, agentWsol, agentUsdc, WSOL, USDC, TOKEN,
  new PublicKey(open.template), new PublicKey(open.registry), new PublicKey("Sysvar1nstructions1111111111111111111111111"),
  ...(open.hint ? [new PublicKey(open.hint)] : []),
];
const guardTable = await lookupTable(guardKeys);
const tables = [guardTable, ...(await Promise.all((swapIx.addressLookupTableAddresses ?? []).map(loadTable)))];
const tx = await guardedSwapTx(fork, {
  result,
  agent: agent.publicKey,
  swapInstructions,
  lookupTables: tables,
  preInstructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })],
});
tx.sign([agent]);
ok(`${tx.serialize().length} bytes, ${tables.length} lookup tables, ${swapInstructions.length} route instructions`);

// 6. Send it to the fork, inside the policy's attestation age.
const usdcBefore = (await tokenAmount(fork, vaultUsdc)) ?? 0n;
const wsolBefore = (await tokenAmount(fork, vaultWsol))!;
const sim = await fork.simulateTransaction(tx, { sigVerify: true });
if (sim.value.err) {
  console.log((sim.value.logs ?? []).filter((l) => /Instruction:|Error|error|failed|log:/.test(l)).slice(-12).join("\n"));
  die(`simulation failed: ${JSON.stringify(sim.value.err)}`);
}
const sig = await fork.sendRawTransaction(tx.serialize(), { skipPreflight: true });
const conf = await fork.confirmTransaction(sig, "confirmed");
if (conf.value.err) die(`the swap failed on the fork: ${JSON.stringify(conf.value.err)} (${sig})`);
const tDone = Date.now();
ok(`sent ${sig}, ${sim.value.unitsConsumed} CU, confirmed ${((tDone - tCheck) / 1000).toFixed(1)} s after the check`);

step("Result");
const usdcAfter = (await tokenAmount(fork, vaultUsdc))!;
const wsolAfter = (await tokenAmount(fork, vaultWsol))!;
const got = usdcAfter - usdcBefore;
console.log(`  vault wSOL ${fmt(wsolBefore, 9)} -> ${fmt(wsolAfter, 9)} (paid ${fmt(wsolBefore - wsolAfter, 9)})`);
console.log(`  vault USDC ${fmt(usdcBefore, 6)} -> ${fmt(usdcAfter, 6)} (got ${fmt(got, 6)}, quoted ${fmt(BigInt(quote.outAmount), 6)}, minimum ${fmt(minOut, 6)})`);
if (got < minOut) die("the vault got less than the minimum: guarded_close should have refused");
ok(`round ${result.roundId}`);

if (values.attacks) {
  step("The program refuses");
  // The swap above is done and its attestation used: send it again.
  await expectRefusal("the same attestation again", rawTx(openArgs(result, agent.publicKey)), "AttestationReplayed");
  // A fresh pass, then a lower minimum than the one checked: a different source than the attested one.
  const fresh = withForkMint(await check({ policy: POLICY.toBase58(), inMint: WSOL.toBase58(), outMint: DEVNET_USDC.toBase58(), inAmount, minOut }, { apiUrl: GUARD_API }));
  if (fresh.verdict.name !== "PASS") die(`the second check did not pass: ${fresh.verdict.name}`);
  await expectRefusal("a pass for the quoted minimum, sent with the minimum lowered 5%", rawTx({ ...openArgs(fresh, agent.publicKey), minOut: (minOut * 95n) / 100n }), "WrongSource");
  // A minimum 5% under the quote: the nodes see the deviation and attest BLOCK.
  const low = (BigInt(quote.outAmount) * 95n) / 100n;
  const blocked = withForkMint(await check({ policy: POLICY.toBase58(), inMint: WSOL.toBase58(), outMint: DEVNET_USDC.toBase58(), inAmount, minOut: low }, { apiUrl: GUARD_API }));
  console.log(`  check for a minimum of ${fmt(low, 6)} USDC: verdict ${blocked.verdict.name} (the client would not build it; sent anyway)`);
  await expectRefusal("the BLOCK attestation", rawTx(openArgs(blocked, agent.publicKey)), "CheckBlocked");
}

// --- helpers ---
function withForkMint(r: CheckResult): CheckResult {
  return { ...r, request: { ...r.request, outMint: USDC.toBase58() }, accounts: { ...r.accounts, outAlias: undefined } };
}
// open, the route, close, without the client's checks (which refuse the attacks before the program can).
async function rawTx(open: GuardedOpenArgs): Promise<VersionedTransaction> {
  const { blockhash } = await fork.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({
    payerKey: agent.publicKey,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), guardedOpenIx(open), ...swapInstructions, guardedCloseIx(open)],
  }).compileToV0Message(tables);
  const t = new VersionedTransaction(msg);
  t.sign([agent]);
  return t;
}
async function expectRefusal(what: string, txp: Promise<VersionedTransaction>, want: string) {
  const r = await fork.simulateTransaction(await txp, { sigVerify: true });
  const line = (r.value.logs ?? []).find((l) => /Error Code: /.test(l)) ?? "";
  const code = /Error Code: (\w+)/.exec(line)?.[1] ?? (r.value.err ? JSON.stringify(r.value.err) : "accepted");
  if (code !== want) die(`${what}: expected ${want}, got ${code}`);
  ok(`${what}: refused with ${code}`);
}
async function copy(list: [string, PublicKey][]) {
  for (const [what, address] of list) {
    const a = await devnet.getAccountInfo(address);
    if (!a) die(`${what} ${address} is not on devnet`);
    await surfnet("surfnet_setAccount", [address.toBase58(), { lamports: a.lamports, owner: a.owner.toBase58(), executable: a.executable, data: a.data.toString("hex") }]);
    ok(`${what} ${address.toBase58()} (${a.data.length} bytes)`);
  }
}
function die(msg: string): never {
  console.error(`\x1b[31merror:\x1b[0m ${msg}`);
  process.exit(1);
}
function fmt(n: bigint, d: number) {
  const s = n.toString().padStart(d + 1, "0");
  return `${s.slice(0, -d)}.${s.slice(-d)}`.replace(/\.?0+$/, "");
}
function loadKeypair(env: string): Keypair {
  const p = process.env[env] ?? die(`set ${env} to the policy agent's keypair file`);
  const path = p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(p);
  try {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
  } catch {
    die(`${env} is not a readable keypair file: ${path}`);
  }
}
async function getJson(url: string) {
  const r = await fetch(url, { headers: { accept: "application/json" } });
  if (!r.ok) die(`${url.split("?")[0]}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function postJson(url: string, body: unknown) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) die(`${url}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function surfnet(method: string, params: unknown[]) {
  const r = await fetch(FORK_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j: any = await r.json();
  if (j.error) die(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
async function sendFork(ixs: TransactionInstruction[]) {
  const { blockhash } = await fork.getLatestBlockhash("confirmed");
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: agent.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
  tx.sign([agent]);
  const sig = await fork.sendRawTransaction(tx.serialize());
  const c = await fork.confirmTransaction(sig, "confirmed");
  if (c.value.err) die(`fork setup transaction failed: ${JSON.stringify(c.value.err)}`);
  return sig;
}
async function tokenAmount(c: Connection, account: PublicKey): Promise<bigint | null> {
  const a = await c.getAccountInfo(account);
  return a && a.data.length >= 72 ? a.data.readBigUInt64LE(64) : null;
}
async function loadTable(address: string): Promise<AddressLookupTableAccount> {
  const t = (await fork.getAddressLookupTable(new PublicKey(address))).value;
  return t ?? die(`lookup table ${address} is not on the fork`);
}
async function lookupTable(keys: PublicKey[]): Promise<AddressLookupTableAccount> {
  const slot = await fork.getSlot("finalized");
  const [create, address] = AddressLookupTableProgram.createLookupTable({ authority: agent.publicKey, payer: agent.publicKey, recentSlot: slot });
  await sendFork([create, AddressLookupTableProgram.extendLookupTable({ lookupTable: address, authority: agent.publicKey, payer: agent.publicKey, addresses: keys })]);
  // A table serves from the slot after its last extension.
  const extendedAt = await fork.getSlot("confirmed");
  while ((await fork.getSlot("confirmed")) <= extendedAt) await new Promise((r) => setTimeout(r, 200));
  return loadTable(address.toBase58());
}
