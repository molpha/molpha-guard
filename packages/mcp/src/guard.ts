// What the MCP tools do: read the owner's policy on devnet, ask Molpha for a verdict through the Guard
// API, and run a guarded swap with the agent's own key on a local fork of Solana mainnet.
//
// Mainnet has no Molpha or Guard program yet, and devnet has no real pools. So the swap runs on a
// Surfpool mainnet fork (real mints, pools and Jupiter) onto which this server copies the Guard
// program, its config, the owner's policy as it is on devnet, the check's template, hint and the
// Molpha registry account. The fork's vault starts as a copy of the owner's devnet vault: each token
// it holds there is set on the fork under its mainnet mint. The policy must name this server's key
// as its agent: the owner sets that on the owner page. Nothing is patched.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { associatedTokenAddress, check, guardedSwapTx, openArgs, render, vaultPda, type CheckResult } from "../../client/src/index.ts";
import { KNOWN, TOKEN, TOKEN_2022, WSOL, createAtaIx, mintInfo, readPolicy, type Policy } from "../../check-page/lib/guard.ts";

export const GUARD_API = (process.env.GUARD_API || "https://guard-api.molpha.io").replace(/\/$/, "");
const DEVNET_RPC = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const FORK_RPC = process.env.FORK_RPC || "http://127.0.0.1:8999";
const JUPITER_API = process.env.JUPITER_API || "https://lite-api.jup.ag/swap/v1";
// Ordinary AMMs: some proprietary market makers fill below their quote on a fork (see the fork demo).
const DEXES = process.env.JUPITER_DEXES || "Whirlpool,Raydium,Raydium CLMM,Meteora DLMM";
export const OWNER_PAGE = process.env.OWNER_PAGE || "https://molpha-guard-check.vercel.app/owner";
const APP = GUARD_API.includes("guard-api-dev.") ? "https://app-dev.molpha.io" : "https://app.molpha.io";
const BPF_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const SYSVAR_INSTRUCTIONS = new PublicKey("Sysvar1nstructions1111111111111111111111111");
const SYSVAR_CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");

export const devnet = new Connection(DEVNET_RPC, "confirmed");
const fork = new Connection(FORK_RPC, "confirmed");
const opts = { apiUrl: GUARD_API };

export class ToolError extends Error {}
const fail = (msg: string): never => {
  throw new ToolError(msg);
};

// --- The agent's key -----------------------------------------------------------------------------

export const AGENT_KEYPAIR = process.env.AGENT_KEYPAIR || join(homedir(), ".config", "molpha-guard", "agent.json");

// The agent's key: AGENT_KEYPAIR, made on first use (readable by this user only). On devnet it needs
// no SOL: it signs swaps on the fork only, where this server gives it fees.
export function agentKey(): Keypair {
  if (!existsSync(AGENT_KEYPAIR)) {
    mkdirSync(dirname(AGENT_KEYPAIR), { recursive: true, mode: 0o700 });
    writeFileSync(AGENT_KEYPAIR, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    chmodSync(AGENT_KEYPAIR, 0o600);
  }
  try {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(AGENT_KEYPAIR, "utf8"))));
  } catch {
    return fail(`AGENT_KEYPAIR (${AGENT_KEYPAIR}) is not a Solana keypair file`);
  }
}

// --- Policy --------------------------------------------------------------------------------------

export function policyAddress(arg?: string): PublicKey {
  const s = arg || process.env.GUARD_POLICY;
  if (!s) return fail(`no policy: pass one, or set GUARD_POLICY (create a policy at ${OWNER_PAGE})`);
  try {
    return new PublicKey(s);
  } catch {
    return fail(`${s} is not a Solana address`);
  }
}

export async function loadPolicy(address: PublicKey): Promise<Policy> {
  return (await readPolicy(devnet, address)) ?? fail(`no Guard policy at ${address.toBase58()} on devnet`);
}

export async function vaultBalances(policy: Policy) {
  const vault = new PublicKey(policy.vault);
  const [a, b] = await Promise.all([
    devnet.getParsedTokenAccountsByOwner(vault, { programId: TOKEN }),
    devnet.getParsedTokenAccountsByOwner(vault, { programId: TOKEN_2022 }),
  ]);
  return [...a.value, ...b.value].map((x) => {
    const i = (x.account.data as any).parsed.info;
    return { mint: i.mint as string, symbol: KNOWN[i.mint]?.symbol, amount: i.tokenAmount.uiAmountString as string, raw: BigInt(i.tokenAmount.amount), decimals: i.tokenAmount.decimals as number };
  });
}

export async function sponsorship(policy: string): Promise<{ perDay: number; remaining: number } | null> {
  try {
    const res = await fetch(`${GUARD_API}/v1/info?policy=${policy}`, { signal: AbortSignal.timeout(8_000) });
    const d = (await res.json()).data ?? {};
    if (d.policy) return d.policy;
    const s = (d.sponsored ?? []).find((x: any) => x.policy === policy);
    return s ? { perDay: s.perDay, remaining: s.remaining } : null;
  } catch {
    return null;
  }
}

// --- Tokens and amounts --------------------------------------------------------------------------

// "SOL", "USDC", "wNEAR", "GTR" or a devnet mint address. The Guard API reads mints on devnet; the
// test mints there are aliased to their mainnet tokens, which the check prices and the fork swaps.
export function devnetMint(token: string): PublicKey {
  const t = token.trim();
  if (t.toUpperCase() === "SOL" || t.toUpperCase() === "WSOL") return WSOL;
  const known = Object.entries(KNOWN).find(([, k]) => k.symbol.toLowerCase() === t.toLowerCase());
  if (known) return new PublicKey(known[0]);
  try {
    return new PublicKey(t);
  } catch {
    return fail(`unknown token ${token}: use SOL, ${Object.values(KNOWN).map((k) => k.symbol).filter((s) => s !== "SOL").join(", ")} or a devnet mint address`);
  }
}

export function units(amount: string, decimals: number, what: string): bigint {
  if (!/^\d+(\.\d+)?$/.test(amount)) fail(`${what} must be a decimal number like 0.5`);
  const [w, f = ""] = amount.split(".");
  if (f.length > decimals) fail(`${what} has more than ${decimals} decimals`);
  const v = BigInt(w) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, "0") || "0");
  if (v <= 0n) fail(`${what} must be above 0`);
  return v;
}

export const fmt = (v: bigint, d: number) => {
  const s = v.toString().padStart(d + 1, "0");
  const frac = s.slice(s.length - d).replace(/0+$/, "");
  return s.slice(0, s.length - d) + (frac ? `.${frac}` : "");
};

export const label = (mint: string) => KNOWN[mint]?.symbol ?? mint;

// --- A trade: the rules that apply, a route, a verdict -------------------------------------------

export interface Trade {
  policy: PublicKey;
  inMint: PublicKey; // devnet mints, as the Guard API reads them
  outMint: PublicKey;
  inAmount: bigint;
  family?: number; // the check family to use; undefined: the policy's first that applies
  inDecimals: number;
  outDecimals: number;
  realIn: string; // the mainnet mints they stand for
  realOut: string;
  quote?: any;
  minOut: bigint;
}

// Which check applies (a render runs no round), then Jupiter's route on the mainnet tokens for the
// minimum out unless one is given.
export async function planTrade(a: { policy?: string; inToken: string; outToken: string; amount: string; minOut?: string; slippageBps?: number }): Promise<Trade & { rules: string }> {
  const policy = policyAddress(a.policy);
  const inMint = devnetMint(a.inToken);
  const outMint = devnetMint(a.outToken);
  const [inInfo, outInfo] = await Promise.all([mintInfo(devnet, inMint), mintInfo(devnet, outMint)]);
  if (!inInfo) fail(`${a.inToken} is not a token mint on devnet`);
  if (!outInfo) fail(`${a.outToken} is not a token mint on devnet`);
  const inAmount = units(a.amount, inInfo!.decimals, "amount");
  // A token Molpha pinned a pool for is one CoinGecko lists only on-chain: its pool check (family 2)
  // applies only when such a hint exists, so try it first. Otherwise the policy's own order, where the
  // aggregate check comes first (a render runs no round and costs nothing).
  const req = { policy: policy.toBase58(), inMint: inMint.toBase58(), outMint: outMint.toBase58(), inAmount, minOut: 1n };
  let family: number | undefined = 2;
  const r = await paced(() => render({ ...req, family: 2 }, opts)).catch(() => {
    family = undefined;
    return paced(() => render(req, opts)).catch((e) => fail(apiError(e)));
  });
  const t: Trade = {
    policy, inMint, outMint, inAmount, family, inDecimals: inInfo!.decimals, outDecimals: outInfo!.decimals,
    realIn: r.request.namedInMint, realOut: r.request.namedOutMint, minOut: 0n,
  };
  if (a.minOut) {
    t.minOut = units(a.minOut, t.outDecimals, "minOut");
  } else {
    const slippage = a.slippageBps ?? 50;
    t.quote = await jupiterQuote(t.realIn, t.realOut, inAmount, slippage);
    t.minOut = BigInt(t.quote.otherAmountThreshold);
  }
  const p = r.check.params;
  const rules = r.check.family === 2
    ? `cg.pool (pinned pool): price within ${p[0]} bps, trade at most $${p[1]} and ${p[4]} bps of the pool's reserve, reserve at least $${p[3]}, at least ${p[5]} trades in the last hour, prices at most ${p[2]} s old`
    : `cg.aggregate (CoinGecko price): price within ${p[0]} bps, trade at most $${p[1]} and ${p[4]} bps of 24h volume, both tokens trade at least $${p[3]} a day, prices at most ${p[2]} s old`;
  return { ...t, rules };
}

export async function runCheck(t: Trade): Promise<CheckResult> {
  return paced(() => check({ policy: t.policy.toBase58(), inMint: t.inMint.toBase58(), outMint: t.outMint.toBase58(), inAmount: t.inAmount, minOut: t.minOut, family: t.family }, opts)).catch((e) => fail(apiError(e)));
}

export function describeCheck(r: CheckResult) {
  const signers = BigInt(`0x${r.attestation.signature.signersBitmap.replace(/^0x/, "")}`).toString(2).split("").filter((b) => b === "1").length;
  return { verdict: r.verdict.name, signers, signaturesRequired: r.attestation.payload.signaturesRequired, roundId: r.roundId, receipt: `${APP}/rounds/${r.roundId}`, paidBy: r.paidBy, check: `${r.check.familyName} v${r.check.version}` };
}

const MEANING: Record<string, string> = {
  PASS: "the trade passes every rule",
  BLOCK_PRICE: "the minimum out is worth too little next to the market price: a sandwich or a bad route could take the difference",
  BLOCK_SIZE: "the trade is too big for the policy's limit or for the market's volume or reserve",
  BLOCK_LIQUIDITY: "the token trades too little (volume, reserve or recent trades below the policy's floor)",
  BLOCK_STALE: "the price data is too old, or the pool saw too few trades in the last hour",
  BLOCK_DIVERGENCE: "the sources disagree",
};
export const meaning = (v: string) => MEANING[v] ?? v;

// --- The swap on the fork ------------------------------------------------------------------------

let surfpool: ChildProcess | undefined;
// Vault token accounts already seeded on the fork, as "vault:mint".
const mirrored = new Set<string>();
let copiedOnce = false;

export async function swapOnFork(t: Trade, passed: CheckResult, agent: Keypair, policy: Policy) {
  if (!t.quote) fail("a swap needs Jupiter's route: leave minOut out and give slippageBps instead");
  if (policy.agent !== agent.publicKey.toBase58()) {
    fail(`the policy's agent is ${policy.agent}, not this server's key ${agent.publicKey.toBase58()}: the owner sets it at ${OWNER_PAGE} (Change, next to Agent key)`);
  }
  if (policy.paused) fail("the owner paused this policy: the program refuses every swap until it is resumed");
  await ensureFork();

  // Guard on the fork, as it is on devnet. Program data first: the fork loads a program's code when
  // the program account is written.
  const program = new PublicKey(passed.request.guardProgram);
  const programInfo = (await devnet.getAccountInfo(program)) ?? fail(`${program.toBase58()} is not on devnet`);
  if (!programInfo.owner.equals(BPF_UPGRADEABLE)) fail(`${program.toBase58()} is not an upgradeable program`);
  if (!copiedOnce) {
    await copy(new PublicKey(programInfo.data.subarray(4, 36)));
    await copy(program);
    copiedOnce = true;
  }
  const config = PublicKey.findProgramAddressSync([Buffer.from("config")], program)[0];
  await copy(config);
  await copyPolicy(t.policy);
  await copy(new PublicKey(passed.accounts.template));
  await copy(new PublicKey(passed.accounts.registry));
  if (passed.accounts.hint) await copy(new PublicKey(passed.accounts.hint));
  await surfnet("surfnet_setAccount", [agent.publicKey.toBase58(), { lamports: 10_000_000_000 }]);

  // The attested request names the mainnet mints; on the fork the swap uses them directly, no alias.
  const result: CheckResult = {
    ...passed,
    request: { ...passed.request, inMint: t.realIn, outMint: t.realOut },
    accounts: { ...passed.accounts, inAlias: undefined, outAlias: undefined },
  };
  const realIn = new PublicKey(t.realIn);
  const realOut = new PublicKey(t.realOut);
  const inProgram = new PublicKey(passed.accounts.inTokenProgram);
  const outProgram = new PublicKey(passed.accounts.outTokenProgram);
  const vault = vaultPda(program, t.policy);
  const vaultIn = associatedTokenAddress(vault, realIn, inProgram);
  const vaultOut = associatedTokenAddress(vault, realOut, outProgram);
  const agentIn = associatedTokenAddress(agent.publicKey, realIn, inProgram);
  const agentOut = associatedTokenAddress(agent.publicKey, realOut, outProgram);

  // The fork's vault starts as a copy of the devnet vault, token by token (once each: after that the
  // fork's own swaps move it).
  for (const b of await vaultBalances(policy)) {
    const real = b.mint === t.inMint.toBase58() ? t.realIn : b.mint === t.outMint.toBase58() ? t.realOut : b.mint === WSOL.toBase58() ? b.mint : null;
    const seeded = `${vault.toBase58()}:${real}`;
    if (!real || mirrored.has(seeded)) continue;
    const programId = real === t.realIn ? inProgram : real === t.realOut ? outProgram : TOKEN;
    await surfnet("surfnet_setTokenAccount", [vault.toBase58(), real, { amount: Number(b.raw) }, programId.toBase58()]);
    mirrored.add(seeded);
  }
  await sendFork(agent, [
    createAtaIx(agent.publicKey, vault, realIn, inProgram),
    createAtaIx(agent.publicKey, vault, realOut, outProgram),
    createAtaIx(agent.publicKey, agent.publicKey, realIn, inProgram),
    createAtaIx(agent.publicKey, agent.publicKey, realOut, outProgram),
  ]);
  const inBefore = (await tokenAmount(vaultIn)) ?? 0n;
  const outBefore = (await tokenAmount(vaultOut)) ?? 0n;
  if (inBefore < t.inAmount) {
    fail(`the vault holds ${fmt(inBefore, t.inDecimals)} ${label(t.inMint.toBase58())}, less than the ${fmt(t.inAmount, t.inDecimals)} to swap: the owner deposits at ${OWNER_PAGE}`);
  }

  await syncForkClock();
  const swapIx = await postJson(`${JUPITER_API}/swap-instructions`, {
    quoteResponse: t.quote,
    userPublicKey: agent.publicKey.toBase58(),
    wrapAndUnwrapSol: false,
    destinationTokenAccount: agentOut.toBase58(),
  });
  const swapInstructions = [...(swapIx.setupInstructions ?? []), swapIx.swapInstruction, ...(swapIx.cleanupInstruction ? [swapIx.cleanupInstruction] : [])].map(toIx);
  const open = openArgs(result, agent.publicKey);
  const tables = [
    await lookupTable(agent, [
      program, t.policy, config, vault, vaultIn, vaultOut, agentIn, agentOut, realIn, realOut, inProgram, outProgram,
      new PublicKey(open.template), new PublicKey(open.registry), SYSVAR_INSTRUCTIONS, ...(open.hint ? [new PublicKey(open.hint)] : []),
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
  const sim = await fork.simulateTransaction(tx, { sigVerify: true });
  if (sim.value.err) {
    const logs = sim.value.logs ?? [];
    const code = /Error Code: (\w+)/.exec(logs.find((l) => l.includes("Error Code: ")) ?? "")?.[1];
    fail(`the swap would fail on the fork: ${code ?? JSON.stringify(sim.value.err)}\n${logs.slice(-12).join("\n")}`);
  }
  const signature = await fork.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const conf = await fork.confirmTransaction(signature, "confirmed");
  if (conf.value.err) fail(`the swap failed on the fork: ${JSON.stringify(conf.value.err)} (${signature})`);
  const inAfter = (await tokenAmount(vaultIn))!;
  const outAfter = (await tokenAmount(vaultOut))!;
  return {
    signature,
    fork: FORK_RPC,
    route: (t.quote.routePlan ?? []).map((r: any) => r.swapInfo?.label).join(" → "),
    sold: fmt(inBefore - inAfter, t.inDecimals),
    received: fmt(outAfter - outBefore, t.outDecimals),
    quoted: fmt(BigInt(t.quote.outAmount), t.outDecimals),
    minimum: fmt(t.minOut, t.outDecimals),
    vaultAfter: { [label(t.inMint.toBase58())]: fmt(inAfter, t.inDecimals), [label(t.outMint.toBase58())]: fmt(outAfter, t.outDecimals) },
    bytes: tx.serialize().length,
    computeUnits: sim.value.unitsConsumed,
  };
}

export function stopFork() {
  const p = surfpool;
  surfpool = undefined;
  p?.kill("SIGTERM");
}

async function ensureFork() {
  if (await forkUp()) return;
  const { hostname, port } = new URL(FORK_RPC);
  if (!["127.0.0.1", "localhost"].includes(hostname)) fail(`nothing answers at FORK_RPC=${FORK_RPC}`);
  const bin = findSurfpool() ?? fail("Surfpool is not installed: curl -sL https://run.surfpool.run/ | bash (https://github.com/solana-foundation/surfpool)");
  const dir = join(tmpdir(), "molpha-guard-mcp");
  mkdirSync(dir, { recursive: true });
  const log = openSync(join(dir, "surfpool.log"), "a");
  surfpool = spawn(bin, ["start", "--network", "mainnet", "--no-tui", "--no-deploy", "-q", "0", "-p", port || "8999", "-w", String(Number(port || 8999) + 1), "--no-studio"], {
    cwd: dir,
    stdio: ["ignore", log, log],
  });
  surfpool.on("exit", () => {
    surfpool = undefined;
    mirrored.clear();
    copiedOnce = false;
  });
  for (let i = 0; i < 120; i++) {
    if (await forkUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  fail(`Surfpool did not answer at ${FORK_RPC} within 60 s; its log: ${join(dir, "surfpool.log")}`);
}

async function forkUp(): Promise<boolean> {
  try {
    const r = await fetch(FORK_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }), signal: AbortSignal.timeout(1500) });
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

async function copy(address: PublicKey) {
  const a = (await devnet.getAccountInfo(address)) ?? fail(`${address.toBase58()} is not on devnet`);
  await surfnet("surfnet_setAccount", [address.toBase58(), { lamports: a.lamports, owner: a.owner.toBase58(), executable: a.executable, data: Buffer.from(a.data).toString("hex") }]);
}

// Where a policy's day, swaps_today and last_attestation_ms start (18 bytes): after the 8-byte
// discriminator, owner, id, agent, paused, bump, vault_bump, the checks vec (38 bytes each) and
// min_sig, max_age, drift, per_day.
function policyCountersAt(d: Buffer): number {
  return 83 + 4 + 38 * d.readUInt32LE(83) + 11;
}

// The policy as it is on devnet (the owner's rules, agent and pause), but with the fork's own counters
// once the fork has swapped for it: those swaps never reach devnet, so copying devnet's counters would
// reset the daily limit and the attestation clock on every swap.
async function copyPolicy(address: PublicKey) {
  const a = (await devnet.getAccountInfo(address)) ?? fail(`${address.toBase58()} is not on devnet`);
  const data = Buffer.from(a.data);
  const onFork = await fork.getAccountInfo(address).catch(() => null);
  if (onFork && onFork.owner.equals(a.owner) && onFork.data.length >= 87) {
    const from = policyCountersAt(Buffer.from(onFork.data));
    const to = policyCountersAt(data);
    if (from + 18 <= onFork.data.length && to + 18 <= data.length) Buffer.from(onFork.data).copy(data, to, from, from + 18);
  }
  await surfnet("surfnet_setAccount", [address.toBase58(), { lamports: a.lamports, owner: a.owner.toBase58(), executable: a.executable, data: data.toString("hex") }]);
}

// The fork's clock is slot-based and falls behind real time while it runs (about 10 s a minute
// on a laptop). The program refuses a verdict dated ahead of its clock (TimestampInFuture), so
// before each guarded swap move the clock up to now.
async function syncForkClock() {
  const clock = await fork.getAccountInfo(SYSVAR_CLOCK, "confirmed");
  const behind = Math.floor(Date.now() / 1000) - (clock ? Number(clock.data.readBigInt64LE(32)) : 0);
  if (behind > 1) await surfnet("surfnet_timeTravel", [{ absoluteTimestamp: Date.now() }]);
}

async function surfnet(method: string, params: unknown[]) {
  const r = await fetch(FORK_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j: any = await r.json();
  if (j.error) fail(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

async function sendFork(payer: Keypair, ixs: TransactionInstruction[]) {
  const { blockhash } = await fork.getLatestBlockhash("confirmed");
  const t = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
  t.sign([payer]);
  const s = await fork.sendRawTransaction(t.serialize());
  const c = await fork.confirmTransaction(s, "confirmed");
  if (c.value.err) fail(`fork setup failed: ${JSON.stringify(c.value.err)}`);
}

async function tokenAmount(account: PublicKey): Promise<bigint | null> {
  const a = await fork.getAccountInfo(account);
  return a && a.data.length >= 72 ? a.data.readBigUInt64LE(64) : null;
}

async function loadTable(address: string): Promise<AddressLookupTableAccount> {
  return (await fork.getAddressLookupTable(new PublicKey(address))).value ?? fail(`lookup table ${address} is not on the fork`);
}

async function lookupTable(agent: Keypair, keys: PublicKey[]): Promise<AddressLookupTableAccount> {
  const slot = await fork.getSlot("finalized");
  const [create, address] = AddressLookupTableProgram.createLookupTable({ authority: agent.publicKey, payer: agent.publicKey, recentSlot: slot });
  await sendFork(agent, [create, AddressLookupTableProgram.extendLookupTable({ lookupTable: address, authority: agent.publicKey, payer: agent.publicKey, addresses: keys })]);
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

async function jupiterQuote(inMint: string, outMint: string, amount: bigint, slippageBps: number) {
  const dexes = DEXES === "all" ? "" : `&dexes=${encodeURIComponent(DEXES)}`;
  const q = await fetch(`${JUPITER_API}/quote?inputMint=${inMint}&outputMint=${outMint}&amount=${amount}&slippageBps=${slippageBps}&maxAccounts=32${dexes}`, { signal: AbortSignal.timeout(15_000) })
    .then((r) => r.json())
    .catch(() => fail("Jupiter did not answer"));
  if (!q?.otherAmountThreshold) fail(`Jupiter has no route: ${q?.error ?? "unknown error"}`);
  return q;
}

async function postJson(url: string, body: unknown) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) fail(`${url} answered ${r.status}`);
  return r.json();
}

// The Guard API answers 429 past a few requests a second per address; the client does not retry it.
// A 429 is refused before anything runs or is paid, so waiting and asking again is safe.
async function paced<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e: any) {
      if (e?.status !== 429 || i >= 3) throw e;
      await new Promise((r) => setTimeout(r, Math.min(5, e.retryAfterSeconds ?? 1) * 1000 + 100));
    }
  }
}

function apiError(e: unknown): string {
  if ((e as any)?.status === 402) {
    return "the Guard API wants payment for this check: Molpha sponsors a few checks a day per policy, and this policy has none left today (or the Guard API does not sponsor it). Paying per check with x402 is not built into this server yet. No round ran and nothing was paid.";
  }
  const m = e instanceof Error ? e.message : String(e);
  return `the Guard API refused: ${m}`;
}
