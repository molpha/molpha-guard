// Molpha Guard demo: a guarded swap over a real Jupiter route, on a local fork of Solana mainnet.
//
//   pnpm demo                 the whole story: one guarded swap, then five swaps the program refuses
//   pnpm demo --quick         the guarded swap only
//   pnpm demo --pause         wait for Enter between steps (for a walkthrough or a recording)
//
// No keys needed. The agent is a fresh key made for each run, funded on the fork only. If nothing
// answers at FORK_RPC, the demo starts Surfpool itself and stops it at the end.
//
// Mainnet has no Molpha or Guard program yet. The fork has everything else: real mints, pools and
// Jupiter. The demo copies onto the fork what mainnet lacks, from devnet, at the same addresses: the
// Guard program, its config, the check's template, the demo policy, and the Molpha registry account
// the attestation is verified against (guarded_open only reads that account; it never calls Molpha).
// On the fork the demo writes its fresh key into the policy as the agent (on a real network the
// owner names the agent with set_agent).
//
// The check is a real round: Molpha's nodes on devnet fetch CoinGecko and sign the verdict. It is
// asked for devnet USDC, which the devnet Guard program aliases to mainnet USDC: the API renders the
// source with the mainnet mint, so the attestation is exactly the one guarded_open expects for a swap
// into real USDC on the fork, where the out mint needs no alias. A run uses three checks from the
// Guard API's sponsored daily budget (one with --quick).
//
// Env (all optional, also read from .env): FORK_RPC, DEVNET_RPC, GUARD_API, POLICY, JUPITER_API,
// SURFPOOL (the binary), COINGECKO_DEMO_API_KEY (for the demo's own price read; keyless works).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline/promises";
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
import {
  associatedTokenAddress,
  check,
  guardedCloseIx,
  guardedOpenIx,
  guardedSwapTx,
  info,
  openArgs,
  vaultPda,
  type CheckResult,
  type GuardedOpenArgs,
} from "../../client/src/index.ts";

try {
  process.loadEnvFile();
} catch {
  // no .env: defaults
}

const { values } = parseArgs({
  options: {
    "in-sol": { type: "string", default: "1" },
    "slippage-bps": { type: "string", default: "50" },
    "max-accounts": { type: "string", default: "32" },
    // Ordinary AMMs by default ("all" for any venue). Some proprietary market makers fill below
    // their quote on a fork: HumidiFi failed with Jupiter error 6001 (slippage) on 2026-12-14.
    dexes: { type: "string", default: "Whirlpool,Raydium CLMM,Meteora DLMM" },
    quick: { type: "boolean", default: false },
    pause: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) {
  console.log(`pnpm demo [--quick] [--pause] [--in-sol 1] [--slippage-bps 50] [--dexes "Whirlpool,Raydium CLMM,Meteora DLMM"]
  --quick         the guarded swap only, without the five refused swaps
  --pause         wait for Enter between steps
  --in-sol        SOL the vault lends to the agent for the swap
  --slippage-bps  Jupiter's slippage; the check is asked about the quote's minimum out
  --dexes         venues the route may use, or "all"
See packages/fork-demo/README.md.`);
  process.exit(0);
}

const FORK_RPC = process.env.FORK_RPC || "http://127.0.0.1:8999";
const DEVNET_RPC = process.env.DEVNET_RPC || "https://api.devnet.solana.com";
const GUARD_API = (process.env.GUARD_API || "https://guard-api.molpha.io").replace(/\/$/, "");
const JUPITER_API = process.env.JUPITER_API || "https://lite-api.jup.ag/swap/v1";
const POLICY = new PublicKey(process.env.POLICY || "4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV");
const APP = GUARD_API.includes("guard-api-dev.") ? "https://app-dev.molpha.io" : GUARD_API.includes("guard-api.molpha.io") ? "https://app.molpha.io" : undefined;

const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
// Devnet USDC: the check's out mint. The devnet Guard program aliases it to USDC above.
const DEVNET_USDC = new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const BPF_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const SYSVAR_INSTRUCTIONS = new PublicKey("Sysvar1nstructions1111111111111111111111111");
const SYSVAR_CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
// Program names for the transaction trace.
const LABELS: Record<string, string> = {
  ComputeBudget111111111111111111111111111111: "Compute budget",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "Associated token",
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: "Jupiter",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca Whirlpool",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "Meteora DLMM",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM",
};
const FAMILY_NAMES: Record<number, string> = { 1: "cg.aggregate", 2: "cg.pool" };
const AGENT_OFFSET = 48; // Policy: discriminator 8, owner 32, id 8, agent 32

const inAmount = BigInt(Math.round(Number(values["in-sol"]) * 1e9));
if (!(inAmount > 0n)) die("--in-sol must be positive");
const slippageBps = Number(values["slippage-bps"]);
const inSol = Number(inAmount) / 1e9;

// --- output ---
const color = process.env.FORCE_COLOR ? process.env.FORCE_COLOR !== "0" : process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = paint("1");
const dim = paint("2");
const green = paint("32");
const red = paint("31");
const cyan = paint("36");
const yellow = paint("33");
const TOTAL = 7;
let stepNo = 0;
function step(title: string, ...why: string[]) {
  stepNo++;
  console.log(`\n${bold(cyan(stepNo <= TOTAL ? `[${stepNo}/${TOTAL}]` : "[+]"))} ${bold(title)}`);
  for (const w of why) console.log(dim(`      ${w}`));
}
const ok = (s: string) => console.log(`  ${green("✓")} ${s}`);
const bad = (s: string) => console.log(`  ${red("✗")} ${s}`);
const line = (s = "") => console.log(`    ${s}`);
const kv = (k: string, v: string) => console.log(`    ${dim(k.padEnd(18))}${v}`);
const usd = (n: number, digits = 2) => `$${n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const usdCompact = (n: number) => `$${n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 })}`;
const pct = (n: number) => `${(n * 100).toFixed(2)}%`;
const rl = values.pause && process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
async function pause() {
  if (rl) await rl.question(dim("\n    press Enter to continue "));
}

const devnet = new Connection(DEVNET_RPC, "confirmed");
const fork = new Connection(FORK_RPC, "confirmed");
const agent = Keypair.generate();
let surfpool: ChildProcess | undefined;
let checksUsed = 0;

console.log(`\n${bold("Molpha Guard")} ${dim("· a guarded swap on a fork of Solana mainnet")}\n`);
console.log(`  An AI agent trades for a vault it does not own. Each swap it makes must carry a verdict that`);
console.log(`  Molpha's oracle nodes signed after reading ${bold("CoinGecko")}: is this price fair, is this token liquid,`);
console.log(`  is this trade small enough? The Guard program on Solana checks that signature in the same`);
console.log(`  transaction as the swap, and refuses the swap without a fresh PASS.`);
console.log(dim(`\n  Everything below runs on a local fork: no real funds move. The check is a live round.`));

// 1. The fork.
step("Start a local fork of Solana mainnet", "Surfpool serves mainnet's accounts (mints, pools, Jupiter) on this machine, fetched on first use.");
await ensureFork();
const forkUsdc = await fork.getAccountInfo(USDC);
if (!forkUsdc || !forkUsdc.owner.equals(TOKEN)) die(`${FORK_RPC} has no mainnet USDC mint: is it a mainnet fork?`);
ok(`mainnet fork at ${FORK_RPC} (slot ${(await fork.getSlot()).toLocaleString("en-US")})`);

// 2. Guard on the fork.
step(
  "Put the Guard program and a policy on the fork",
  "Mainnet has no Guard program yet, so the demo copies it and the demo policy from devnet, at the same addresses.",
);
const apiInfo = await info({ apiUrl: GUARD_API });
const program = new PublicKey(apiInfo.guardProgram);
const programInfo = await devnet.getAccountInfo(program);
if (!programInfo?.owner.equals(BPF_UPGRADEABLE)) die(`${program} is not an upgradeable program on devnet`);
const programData = new PublicKey(programInfo.data.subarray(4, 36));
const config = PublicKey.findProgramAddressSync([Buffer.from("config")], program)[0];
// Program data first: the fork loads a program's code when the program account is written.
await copy("program data", programData);
await copy("Guard program", program);
await copy("Guard config", config);
const policyAccount = await copy("policy", POLICY, (d) => agent.publicKey.toBuffer().copy(d, AGENT_OFFSET));
const policy = decodePolicy(policyAccount);
ok(`agent ${agent.publicKey.toBase58()}: a fresh key, written into the policy on the fork`);
await surfnet("surfnet_setAccount", [agent.publicKey.toBase58(), { lamports: 10_000_000_000 }]);
const agg = policy.checks.find((c) => c.family === 1);
line();
line(bold("The policy's rules"));
policy.checks.forEach((c, i) =>
  kv(i === 0 ? "checks" : "", `${FAMILY_NAMES[c.family] ?? "family " + c.family} v${c.version} ${dim(c.family === 1 ? "(CoinGecko's aggregate price: listed tokens, like this swap)" : c.family === 2 ? "(a curated pool's price: tokens CoinGecko does not list)" : "")}`),
);
if (agg) {
  const p = agg.params;
  kv("fair price", `the minimum out is worth at least ${pct(1 - p[0] / 10000)} of what is sold (CoinGecko prices)`);
  kv("trade size", `at most ${usd(p[1], 0)}, and at most ${(p[4] / 100).toFixed(2)}% of the thinner token's 24h volume`);
  kv("liquidity", `both tokens trade at least ${usd(p[3], 0)} in 24h`);
  kv("fresh data", `CoinGecko updated both prices at most ${p[2]} s before the round`);
}
kv("signatures", `at least ${policy.minSignatures} oracle nodes; the verdict at most ${policy.maxAttestationAgeS} s old, newer than the last one used`);
kv("rate", `at most ${policy.maxSwapsPerDay} swaps a day`);

// 3. The vault.
step(
  "Fund the vault",
  "The owner's funds sit in a vault the program controls (a PDA). The agent never holds them: it can only",
  "borrow them inside a guarded swap, and the output goes straight back to the vault.",
);
const vault = vaultPda(program, POLICY);
const vaultWsol = associatedTokenAddress(vault, WSOL, TOKEN);
const vaultUsdc = associatedTokenAddress(vault, USDC, TOKEN);
const agentWsol = associatedTokenAddress(agent.publicKey, WSOL, TOKEN);
const agentUsdc = associatedTokenAddress(agent.publicKey, USDC, TOKEN);
const topUp = inAmount + 100_000_000n - ((await tokenAmount(vaultWsol)) ?? 0n);
await sendFork([
  createAta(vault, WSOL),
  createAta(vault, USDC),
  createAta(agent.publicKey, WSOL),
  createAta(agent.publicKey, USDC),
  ...(topUp > 0n ? [SystemProgram.transfer({ fromPubkey: agent.publicKey, toPubkey: vaultWsol, lamports: topUp }), syncNative(vaultWsol)] : []),
]);
ok(`vault ${vault.toBase58()} holds ${fmt((await tokenAmount(vaultWsol))!, 9)} wSOL ${dim("(on the fork)")}`);
await pause();

// 4. The quote.
step(`Ask Jupiter for a route: ${inSol} SOL → USDC`, "A real route over mainnet pools, as they are on the fork.");
const quote = await getJson(
  `${JUPITER_API}/quote?inputMint=${WSOL}&outputMint=${USDC}&amount=${inAmount}&slippageBps=${slippageBps}&maxAccounts=${values["max-accounts"]}${values.dexes === "all" ? "" : `&dexes=${encodeURIComponent(values.dexes!)}`}`,
);
const minOut = BigInt(quote.otherAmountThreshold);
const route = (quote.routePlan ?? []).map((r: any) => r.swapInfo?.label).join(" → ");
ok(`${inSol} SOL → ${fmt(BigInt(quote.outAmount), 6)} USDC via ${route}`);
kv("minimum out", `${fmt(minOut, 6)} USDC ${dim(`(${slippageBps / 100}% slippage): what the agent promises the vault, and what Guard checks`)}`);

// 5. CoinGecko, read by the demo, and the rules applied to it.
step(
  "Read the market on CoinGecko",
  "The check reads CoinGecko's /simple/token_price for both tokens. This is the demo's own read of the same",
  "endpoint, to show the numbers; in the next step each oracle node reads it itself.",
);
const market = await coingecko([WSOL, USDC]);
// For the size refusal: a quarter above the policy's trade limit, priced by the quote.
const quotedPrice = Number(quote.outAmount) / 1e6 / inSol;
const sizeSol = agg ? Math.ceil((agg.params[1] * 1.25) / quotedPrice) : 30;
if (market) {
  const [sol, usdc] = [market[WSOL.toBase58()], market[USDC.toBase58()]];
  const now = Date.now() / 1000;
  line(`${dim("token".padEnd(8))}${dim("price".padStart(14))}${dim("24h volume".padStart(14))}${dim("updated".padStart(12))}`);
  line(`${"SOL".padEnd(8)}${usd(sol.usd, 4).padStart(14)}${usdCompact(sol.vol).padStart(14)}${`${Math.round(now - sol.at)} s ago`.padStart(12)}`);
  line(`${"USDC".padEnd(8)}${usd(usdc.usd, 4).padStart(14)}${usdCompact(usdc.vol).padStart(14)}${`${Math.round(now - usdc.at)} s ago`.padStart(12)}`);
  line(dim("Price data by CoinGecko · https://www.coingecko.com/en/api"));
  if (agg) {
    const p = agg.params;
    const worth = inSol * sol.usd;
    const outWorth = (Number(minOut) / 1e6) * usdc.usd;
    const minVol = Math.min(sol.vol, usdc.vol);
    const age = now - Math.min(sol.at, usdc.at);
    line();
    rule(age <= p[2], "fresh", `the older price is ${Math.round(age)} s old (limit ${p[2]} s)`);
    rule(minVol >= p[3], "liquid", `the thinner token trades ${usdCompact(minVol)} a day (floor ${usdCompact(p[3])})`);
    rule(worth <= p[1] && worth * 10000 <= p[4] * minVol, "size", `${inSol} SOL is worth ${usd(worth)} (limits ${usd(p[1], 0)} and ${usdCompact((p[4] / 10000) * minVol)})`);
    rule(outWorth * 10000 >= worth * (10000 - p[0]), "fair", `the minimum out is worth ${usd(outWorth)}, ${pct(outWorth / worth)} of the SOL sold (floor ${pct(1 - p[0] / 10000)})`);
  }
} else {
  line(yellow("CoinGecko did not answer the demo's own read (rate limit?); the check below reads it on the nodes."));
}
await pause();

// 6. The check.
step(
  "Ask Molpha for a signed verdict",
  "The Guard API turns the policy's rules and this trade into a Molpha data source. Molpha's oracle nodes each fetch",
  "CoinGecko, compute the verdict and sign it together: one aggregate signature the program can check.",
);
const t0 = Date.now();
const passed = await guardCheck(inAmount, minOut);
const tCheck = Date.now();
if (passed.verdict.name !== "PASS") die(`the check did not pass: ${passed.verdict.name}`);
ok(`${green(bold("PASS"))}, signed by ${signers(passed)} oracle nodes (${passed.attestation.payload.signaturesRequired} required), in ${((tCheck - t0) / 1000).toFixed(1)} s`);
kv("round", passed.roundId);
if (APP) kv("receipt", `${APP}/rounds/${passed.roundId}`);
kv("paid by", passed.paidBy === "sponsored" ? `the Guard API's sponsorship ${dim("(agents can also pay per check in USDC with x402)")}` : passed.paidBy);
// The attested source names mainnet USDC (the alias); the fork swaps into it directly.
const result = withForkMint(passed);
await copy("check template", new PublicKey(result.accounts.template));
await copy("Molpha registry", new PublicKey(result.accounts.registry));
if (result.accounts.hint) await copy("hint", new PublicKey(result.accounts.hint));
if (result.accounts.inAlias) die("the in mint has an alias on devnet; this demo swaps from wSOL");

// 7. The guarded swap. No pause from here on: the verdict is good for the policy's attestation age.
step(
  "Swap: one transaction on the fork",
  "1. guarded_open   checks the signed PASS against the policy and this exact trade, then lends the SOL to the agent",
  `2. Jupiter        the route (${route})`,
  "3. guarded_close  sweeps the USDC to the vault; refuses if it is below the checked minimum",
  "If any step fails, the whole transaction fails: the agent cannot keep the SOL or skip the check.",
);
const behind = await syncForkClock();
if (behind > 0) ok(`moved the fork's clock forward ${behind} s to now ${dim("(a fork that has run for a while lags real time)")}`);
const swapIx = await postJson(`${JUPITER_API}/swap-instructions`, {
  quoteResponse: quote,
  userPublicKey: agent.publicKey.toBase58(),
  wrapAndUnwrapSol: false,
  destinationTokenAccount: agentUsdc.toBase58(),
});
const swapInstructions = [...(swapIx.setupInstructions ?? []), swapIx.swapInstruction, ...(swapIx.cleanupInstruction ? [swapIx.cleanupInstruction] : [])].map(toIx);
const open = openArgs(result, agent.publicKey);
const tables = [
  await lookupTable([
    program, POLICY, config, vault, vaultWsol, vaultUsdc, agentWsol, agentUsdc, WSOL, USDC, TOKEN,
    new PublicKey(open.template), new PublicKey(open.registry), SYSVAR_INSTRUCTIONS,
    ...(open.hint ? [new PublicKey(open.hint)] : []),
  ]),
  ...(await Promise.all((swapIx.addressLookupTableAddresses ?? []).map(loadTable))),
];
const tx = await guardedSwapTx(fork, {
  result,
  agent: agent.publicKey,
  swapInstructions,
  lookupTables: tables,
  preInstructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })],
});
tx.sign([agent]);
const usdcBefore = (await tokenAmount(vaultUsdc)) ?? 0n;
const wsolBefore = (await tokenAmount(vaultWsol))!;
const sim = await fork.simulateTransaction(tx, { sigVerify: true });
if (sim.value.err) {
  console.log((sim.value.logs ?? []).slice(-40).join("\n"));
  die(`simulation failed: ${JSON.stringify(sim.value.err)}`);
}
const sig = await fork.sendRawTransaction(tx.serialize(), { skipPreflight: true });
const conf = await fork.confirmTransaction(sig, "confirmed");
if (conf.value.err) die(`the swap failed on the fork: ${JSON.stringify(conf.value.err)} (${sig})`);
ok(`confirmed ${((Date.now() - tCheck) / 1000).toFixed(1)} s after the verdict`);
kv("transaction", sig);
kv("size", `${tx.serialize().length} bytes, ${tables.length} lookup tables, ${sim.value.unitsConsumed?.toLocaleString("en-US")} compute units`);
line();
line(bold("What ran, from the transaction's logs on the fork"));
const landed = await fork.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
const does: Record<string, string> = {
  "Guard guarded_open": `verified the signed PASS, lent ${inSol} SOL to the agent`,
  "Guard guarded_close": "swept the USDC to the vault, checked the minimum",
  "Compute budget": "set the compute limit",
};
trace(landed?.meta?.logMessages ?? []).forEach((t, i) =>
  line(`${dim(String(i + 1).padStart(2))}  ${t.name.padEnd(36)}${(does[t.name] ?? (t.name.startsWith("Associated") ? "Jupiter's setup" : t.name.startsWith("Jupiter") ? "the swap" : "")).padEnd(50)}${dim(t.cu ? `${t.cu.toLocaleString("en-US").padStart(8)} CU` : "")}`),
);
const usdcAfter = (await tokenAmount(vaultUsdc))!;
const wsolAfter = (await tokenAmount(vaultWsol))!;
const got = usdcAfter - usdcBefore;
line();
kv("vault wSOL", `${fmt(wsolBefore, 9)} → ${fmt(wsolAfter, 9)}  ${dim(`(sold ${fmt(wsolBefore - wsolAfter, 9)})`)}`);
kv("vault USDC", `${fmt(usdcBefore, 6)} → ${fmt(usdcAfter, 6)}  ${dim(`(got ${fmt(got, 6)}; quoted ${fmt(BigInt(quote.outAmount), 6)}, minimum ${fmt(minOut, 6)})`)}`);
if (got < minOut) die("the vault got less than the minimum: guarded_close should have refused");
ok(`the vault got ${fmt(got, 6)} USDC, at least the checked minimum`);

if (!values.quick) {
  step(
    "Five swaps the program refuses",
    "A compromised or buggy agent tries to get around the check. Each try is simulated on the fork, so nothing lands;",
    "the refusal is the Guard program's own error.",
  );
  // Right after the swap: the verdict is still fresh, so only replay protection stops it.
  await refused("Send the same PASS again, for a second swap", rawTx(openArgs(result, agent.publicKey)), "AttestationReplayed");
  await refused(
    "Use the PASS, but promise the vault 5% less",
    rawTx({ ...openArgs(result, agent.publicKey), minOut: (minOut * 95n) / 100n }),
    "WrongSource",
    "the verdict covers one exact trade: amount, tokens and minimum",
  );
  const low = (BigInt(quote.outAmount) * 95n) / 100n;
  const blocked = withForkMint(await guardCheck(inAmount, low));
  await refused(
    `Ask for a check of a minimum 5% under the quote (${fmt(low, 6)} USDC)`,
    rawTx(openArgs(blocked, agent.publicKey)),
    "CheckBlocked",
    `the nodes signed ${verdictName(blocked)}`,
  );
  const forged: CheckResult = { ...blocked, attestation: { ...blocked.attestation, payload: { ...blocked.attestation.payload, value: passed.attestation.payload.value } } };
  await refused("Edit that signed BLOCK into a PASS", rawTx(openArgs(forged, agent.publicKey)), "InvalidAttestation", "the signature no longer matches");
  const big = BigInt(sizeSol) * 1_000_000_000n;
  const bigBlocked = withForkMint(await guardCheck(big, (minOut * big) / inAmount));
  await refused(
    `Swap ${fmt(big, 9)} SOL at a fair price, above the policy's size limit`,
    rawTx(openArgs(bigBlocked, agent.publicKey)),
    "CheckBlocked",
    `the nodes signed ${verdictName(bigBlocked)}`,
  );
}

console.log(`\n${bold(green("Done."))} The vault sold ${fmt(wsolBefore - wsolAfter, 9)} SOL for ${fmt(got, 6)} USDC over a real Jupiter route, after Molpha's oracle`);
console.log(`nodes signed that CoinGecko's market made it fair${values.quick ? "." : "; the program refused every swap that broke the policy."}`);
const left = (await info({ apiUrl: GUARD_API }).catch(() => undefined))?.sponsored.find((s) => s.policy === POLICY.toBase58());
console.log(dim(`This run used ${checksUsed} live check${checksUsed === 1 ? "" : "s"}${left ? `; ${left.remaining} of ${left.perDay} sponsored checks are left today` : ""}.`));
rl?.close();
stopFork();

// --- the check ---
async function guardCheck(amount: bigint, min: bigint): Promise<CheckResult> {
  checksUsed++;
  const r = await check({ policy: POLICY.toBase58(), inMint: WSOL.toBase58(), outMint: DEVNET_USDC.toBase58(), inAmount: amount, minOut: min }, { apiUrl: GUARD_API });
  if (r.request.namedOutMint !== USDC.toBase58()) die(`the API named ${r.request.namedOutMint} for devnet USDC, not mainnet USDC: is the alias set?`);
  return r;
}
// The same check, for the fork's real out mint: no alias, same rendered source.
function withForkMint(r: CheckResult): CheckResult {
  return { ...r, request: { ...r.request, outMint: USDC.toBase58() }, accounts: { ...r.accounts, outAlias: undefined } };
}
function signers(r: CheckResult): number {
  return BigInt(`0x${r.attestation.signature.signersBitmap.replace(/^0x/, "")}`).toString(2).split("").filter((b) => b === "1").length;
}
function verdictName(r: CheckResult): string {
  return r.verdict.name === "PASS" ? green("PASS") : yellow(r.verdict.name);
}
function rule(pass: boolean, name: string, text: string) {
  console.log(`  ${pass ? green("✓") : red("✗")} ${name.padEnd(7)}${text}`);
}

// --- refusals ---
// open, the route, close, without the client's own checks (which would refuse these before the program can).
async function rawTx(o: GuardedOpenArgs): Promise<VersionedTransaction> {
  await syncForkClock();
  const { blockhash } = await fork.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({
    payerKey: agent.publicKey,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), guardedOpenIx(o), ...swapInstructions, guardedCloseIx(o)],
  }).compileToV0Message(tables);
  const t = new VersionedTransaction(msg);
  t.sign([agent]);
  return t;
}
async function refused(what: string, txp: Promise<VersionedTransaction>, want: string, because?: string) {
  const r = await fork.simulateTransaction(await txp, { sigVerify: true });
  const logs = r.value.logs ?? [];
  const code = /Error Code: (\w+)/.exec(logs.find((l) => /Error Code: /.test(l)) ?? "")?.[1] ?? (r.value.err ? JSON.stringify(r.value.err) : "accepted");
  const message = /Error Message: (.*)\.?$/.exec(logs.find((l) => /Error Message: /.test(l)) ?? "")?.[1];
  if (code !== want) die(`${what}: expected the program to refuse with ${want}, got ${code}`);
  bad(what);
  console.log(`      ${because ? `${because}; ` : ""}refused: ${red(code)}${message ? dim(` "${message.replace(/\.$/, "")}"`) : ""}`);
}

// --- fork ---
async function ensureFork() {
  if (await forkUp()) return ok(`using the fork already running at ${FORK_RPC}`);
  const { hostname, port } = new URL(FORK_RPC);
  if (!["127.0.0.1", "localhost"].includes(hostname)) die(`nothing answers at FORK_RPC=${FORK_RPC}`);
  const bin = findSurfpool() ?? die("Surfpool is not installed. Install it with: curl -sL https://run.surfpool.run/ | bash (see https://github.com/solana-foundation/surfpool)");
  const dir = join(tmpdir(), "molpha-guard-demo");
  mkdirSync(dir, { recursive: true });
  const log = openSync(join(dir, "surfpool.log"), "a");
  surfpool = spawn(bin, ["start", "--network", "mainnet", "--no-tui", "--no-deploy", "-q", "0", "-p", port || "8999", "-w", String(Number(port || 8999) + 1), "--no-studio"], {
    cwd: dir,
    stdio: ["ignore", log, log],
  });
  surfpool.on("exit", (c) => {
    if (surfpool) die(`Surfpool exited (code ${c}); its log: ${join(dir, "surfpool.log")}`);
  });
  process.on("exit", stopFork);
  process.on("SIGINT", () => {
    stopFork();
    process.exit(130);
  });
  for (let i = 0; i < 120; i++) {
    if (await forkUp()) return ok(`started Surfpool ${dim(`(log: ${join(dir, "surfpool.log")})`)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  die(`Surfpool did not answer at ${FORK_RPC} within 60 s; its log: ${join(dir, "surfpool.log")}`);
}
function stopFork() {
  const p = surfpool;
  surfpool = undefined;
  p?.kill("SIGTERM");
}
async function forkUp(): Promise<boolean> {
  try {
    const r = await fetch(FORK_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
      signal: AbortSignal.timeout(1500),
    });
    return r.ok && typeof ((await r.json()) as any).result === "number";
  } catch {
    return false;
  }
}
function findSurfpool(): string | undefined {
  if (process.env.SURFPOOL) return process.env.SURFPOOL;
  const dirs = [...(process.env.PATH || "").split(delimiter), join(homedir(), ".local", "bin"), join(homedir(), ".cargo", "bin")];
  return dirs.map((d) => join(d, "surfpool")).find((p) => existsSync(p));
}
async function copy(what: string, address: PublicKey, edit?: (data: Buffer) => void): Promise<Buffer> {
  const a = await devnet.getAccountInfo(address);
  if (!a) die(`${what} ${address} is not on devnet`);
  const data = Buffer.from(a.data);
  edit?.(data);
  await surfnet("surfnet_setAccount", [address.toBase58(), { lamports: a.lamports, owner: a.owner.toBase58(), executable: a.executable, data: data.toString("hex") }]);
  ok(`${what.padEnd(16)}${address.toBase58()} ${dim(`(${data.length.toLocaleString("en-US")} bytes, copied from devnet)`)}`);
  return data;
}
// The fork's clock is slot-based and falls behind real time while it runs (about 10 s a minute
// on a laptop). The program refuses a verdict dated ahead of its clock (TimestampInFuture), so
// before each guarded swap move the clock up to now. Returns how many seconds it moved.
async function syncForkClock(): Promise<number> {
  const clock = await fork.getAccountInfo(SYSVAR_CLOCK, "confirmed");
  const behind = Math.floor(Date.now() / 1000) - (clock ? Number(clock.data.readBigInt64LE(32)) : 0);
  if (behind <= 1) return 0;
  await surfnet("surfnet_timeTravel", [{ absoluteTimestamp: Date.now() }]);
  return behind;
}
async function surfnet(method: string, params: unknown[]) {
  const r = await fetch(FORK_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j: any = await r.json();
  if (j.error) die(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
async function sendFork(ixs: TransactionInstruction[]) {
  const { blockhash } = await fork.getLatestBlockhash("confirmed");
  const t = new VersionedTransaction(new TransactionMessage({ payerKey: agent.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
  t.sign([agent]);
  const s = await fork.sendRawTransaction(t.serialize());
  const c = await fork.confirmTransaction(s, "confirmed");
  if (c.value.err) die(`fork setup transaction failed: ${JSON.stringify(c.value.err)}`);
}
function createAta(owner: PublicKey, mint: PublicKey) {
  return new TransactionInstruction({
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
}
function syncNative(account: PublicKey) {
  return new TransactionInstruction({ programId: TOKEN, data: Buffer.from([17]), keys: [{ pubkey: account, isSigner: false, isWritable: true }] });
}
async function tokenAmount(account: PublicKey): Promise<bigint | null> {
  const a = await fork.getAccountInfo(account);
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
function toIx(i: any): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(i.programId),
    data: Buffer.from(i.data, "base64"),
    keys: i.accounts.map((a: any) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
  });
}

// Top-level instructions from a transaction's logs: program, instruction name, the programs it called.
function trace(logs: string[]): { name: string; cu?: number }[] {
  const out: { program: string; ix?: string; inner: string[]; cu?: number }[] = [];
  const stack: string[] = [];
  for (const l of logs) {
    const inv = /^Program (\w+) invoke \[(\d+)\]/.exec(l);
    if (inv) {
      stack.push(inv[1]);
      if (stack.length === 1) out.push({ program: inv[1], inner: [] });
      else if (stack.length === 2 && inv[1] !== out.at(-1)!.program && LABELS[inv[1]] && !out.at(-1)!.inner.includes(LABELS[inv[1]])) out.at(-1)!.inner.push(LABELS[inv[1]]);
      continue;
    }
    const ix = /^Program log: Instruction: (\w+)/.exec(l);
    if (ix && stack.length === 1 && !out.at(-1)!.ix) out.at(-1)!.ix = ix[1];
    const cu = /^Program (\w+) consumed (\d+)/.exec(l);
    if (cu && stack.length === 1) out.at(-1)!.cu = Number(cu[2]);
    if (/^Program \w+ (success|failed)/.test(l)) stack.pop();
  }
  return out.map((e) => {
    const guard = e.program === program.toBase58();
    const base = guard ? "Guard" : (LABELS[e.program] ?? e.program.slice(0, 8) + "…");
    const ix = guard ? (e.ix ?? "").replace(/[A-Z]/g, (c, k) => (k ? "_" : "") + c.toLowerCase()) : e.ix;
    const name = guard || e.program === "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4" ? `${base} ${ix ?? ""}` : base;
    return { name: e.inner.length ? `${name} → ${e.inner.join(", ")}` : name, cu: e.program.startsWith("ComputeBudget") ? undefined : e.cu };
  });
}

// --- data ---
interface Policy {
  checks: { family: number; version: number; params: number[] }[];
  minSignatures: number;
  maxAttestationAgeS: number;
  maxSwapsPerDay: number;
}
// The Policy account (programs/molpha_guard/src/state.rs), up to its params.
function decodePolicy(d: Buffer): Policy {
  let o = AGENT_OFFSET + 32 + 3; // agent, paused, bump, vault_bump
  const n = d.readUInt32LE(o);
  o += 4;
  const checks = [];
  for (let i = 0; i < n; i++) {
    const family = d.readUInt16LE(o);
    const version = d.readUInt32LE(o + 2);
    const params = Array.from({ length: 8 }, (_, k) => d.readUInt32LE(o + 6 + 4 * k));
    checks.push({ family, version, params });
    o += 38;
  }
  const minSignatures = d[o];
  const maxAttestationAgeS = d.readUInt32LE(o + 1);
  const maxSwapsPerDay = d.readUInt16LE(o + 9);
  return { checks, minSignatures, maxAttestationAgeS, maxSwapsPerDay };
}
// The same endpoint the check reads, one token per call (the keyless API takes one address per call).
async function coingecko(mints: PublicKey[]): Promise<Record<string, { usd: number; vol: number; at: number }> | undefined> {
  const key = process.env.COINGECKO_DEMO_API_KEY;
  try {
    const out: Record<string, { usd: number; vol: number; at: number }> = {};
    for (const m of mints) {
      const get = () => fetch(
        `https://api.coingecko.com/api/v3/simple/token_price/solana?contract_addresses=${m}&vs_currencies=usd&include_last_updated_at=true&include_24hr_vol=true&precision=full`,
        { headers: { accept: "application/json", ...(key ? { "x-cg-demo-api-key": key } : {}) }, signal: AbortSignal.timeout(10_000) },
      );
      let r = await get();
      // The keyless API allows a few calls a minute: wait out a 429 once or twice.
      for (let i = 0; r.status === 429 && i < 2; i++) {
        await new Promise((res) => setTimeout(res, Math.min(Number(r.headers.get("retry-after")) || 5, 15) * 1000));
        r = await get();
      }
      if (!r.ok) return undefined;
      const v = ((await r.json()) as any)[m.toBase58()];
      if (!v?.usd) return undefined;
      out[m.toBase58()] = { usd: v.usd, vol: v.usd_24h_vol, at: v.last_updated_at };
    }
    return out;
  } catch {
    return undefined;
  }
}
async function getJson(url: string) {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) die(`${url.split("?")[0]}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function postJson(url: string, body: unknown) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  if (!r.ok) die(`${url}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
function fmt(n: bigint, d: number) {
  const s = n.toString().padStart(d + 1, "0");
  return `${s.slice(0, -d)}.${s.slice(-d)}`.replace(/\.?0+$/, "");
}
function die(msg: string): never {
  console.error(`\n${red("error:")} ${msg}`);
  rl?.close();
  stopFork();
  process.exit(1);
}
