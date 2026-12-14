// The Guard program's accounts and instructions as the owner page needs them: policies, the vault,
// deposits and withdrawals. Encoded by hand from target/idl/molpha_guard.json, so the page carries no
// Anchor dependency. The routes build unsigned transactions; the owner's wallet signs them.
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

export const PROGRAM = new PublicKey(process.env.GUARD_PROGRAM_ID || "GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg");
export const RPC_URL = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
export const GUARD_API = (process.env.GUARD_API || "https://guard-api.molpha.io").replace(/\/$/, "");
export const TEMPLATE_VERSION = 1;

export const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const WSOL = new PublicKey("So11111111111111111111111111111111111111112");

// Tokens the page names. The test mints are devnet stand-ins the Guard config aliases to mainnet
// tokens, so checks price them as the real thing (see the root README, "Long-tail tokens").
export const KNOWN: Record<string, { symbol: string; note?: string }> = {
  So11111111111111111111111111111111111111112: { symbol: "SOL", note: "held as wrapped SOL; withdrawing unwraps it" },
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU": { symbol: "USDC", note: "devnet USDC, priced as USDC" },
  "8deVLudWnxfzkY1ePZWhGM6SacUHDuBeJn8DuDfcz6rM": { symbol: "wNEAR", note: "test mint, priced as wNEAR from its pinned pool" },
  "4WqHPrT2iPLrn6erGyERcpEMpHoAxF44hmyooY31sLmb": { symbol: "GTR", note: "test mint, priced as GETTR from its pinned pool" },
};

const DISC = {
  policy: [222, 135, 7, 163, 235, 177, 33, 68],
  initPolicy: [45, 234, 110, 100, 209, 146, 191, 86],
  updatePolicy: [212, 245, 246, 7, 163, 151, 18, 57],
  setAgent: [154, 74, 121, 91, 137, 19, 101, 166],
  pausePolicy: [162, 125, 168, 118, 196, 17, 113, 165],
  withdraw: [183, 18, 70, 156, 148, 109, 161, 34],
  swapOpened: [31, 172, 136, 212, 249, 139, 42, 67],
  swapClosed: [71, 35, 64, 248, 81, 171, 71, 52],
};

export const connection = () => new Connection(RPC_URL, "confirmed");

export const policyPda = (owner: PublicKey, id: bigint) =>
  PublicKey.findProgramAddressSync([Buffer.from("policy"), owner.toBuffer(), u64(id)], PROGRAM)[0];
export const vaultPda = (policy: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("vault"), policy.toBuffer()], PROGRAM)[0];
export const ata = (owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];

// --- Policy parameters -------------------------------------------------------------------------

export interface Check { family: number; templateVersion: number; params: number[] }
export interface Params { checks: Check[]; minSignatures: number; maxAttestationAgeS: number; maxFutureDriftS: number; maxSwapsPerDay: number }

// The program's own rules (validate_params), so the wallet is never asked to sign a transaction that
// fails, plus the u32/u16/u8 ranges of the encoding.
export function checkParams(p: Params): string | null {
  if (!Array.isArray(p.checks) || p.checks.length < 1 || p.checks.length > 4) return "pick one to four checks";
  const seen = new Set<string>();
  for (const c of p.checks) {
    if (!isInt(c.family, 1, 0xffff) || !isInt(c.templateVersion, 0, 0xffffffff)) return "a check names an unknown family";
    if (!Array.isArray(c.params) || c.params.length !== 8 || !c.params.every((v) => isInt(v, 0, 0xffffffff))) return "a check's numbers must be whole and not negative";
    if (c.params[0] >= 10_000) return "the price tolerance must be under 10000 bps (100%)";
    const k = `${c.family}/${c.templateVersion}`;
    if (seen.has(k)) return "each check can appear once";
    seen.add(k);
  }
  if (!isInt(p.minSignatures, 1, 64)) return "signatures required must be 1 to 64";
  if (!isInt(p.maxAttestationAgeS, 1, 0xffffffff)) return "the verdict's maximum age must be at least 1 second";
  if (!isInt(p.maxFutureDriftS, 0, 0xffffffff)) return "the clock drift allowance must be a whole number of seconds";
  if (!isInt(p.maxSwapsPerDay, 1, 0xffff)) return "swaps per day must be 1 to 65535";
  return null;
}

function encodeParams(p: Params): Buffer {
  const parts: Buffer[] = [u32(p.checks.length)];
  for (const c of p.checks) parts.push(u16(c.family), u32(c.templateVersion), ...c.params.map(u32));
  parts.push(Buffer.from([p.minSignatures]), u32(p.maxAttestationAgeS), u32(p.maxFutureDriftS), u16(p.maxSwapsPerDay));
  return Buffer.concat(parts);
}

export interface Policy {
  address: string; owner: string; id: string; agent: string; paused: boolean; params: Params;
  day: number; swapsToday: number; lastAttestationMs: number; open: boolean; vault: string;
}

export function decodePolicy(address: PublicKey, d: Buffer): Policy | null {
  if (d.length < 90 || !DISC.policy.every((b, i) => d[i] === b)) return null;
  let o = 8;
  const owner = new PublicKey(d.subarray(o, o + 32)); o += 32;
  const id = d.readBigUInt64LE(o); o += 8;
  const agent = new PublicKey(d.subarray(o, o + 32)); o += 32;
  const paused = d[o] === 1; o += 3; // paused, bump, vault_bump
  const n = d.readUInt32LE(o); o += 4;
  if (n > 4) return null;
  const checks: Check[] = [];
  for (let i = 0; i < n; i++) {
    checks.push({ family: d.readUInt16LE(o), templateVersion: d.readUInt32LE(o + 2), params: Array.from({ length: 8 }, (_, k) => d.readUInt32LE(o + 6 + 4 * k)) });
    o += 38;
  }
  const params = { checks, minSignatures: d[o], maxAttestationAgeS: d.readUInt32LE(o + 1), maxFutureDriftS: d.readUInt32LE(o + 5), maxSwapsPerDay: d.readUInt16LE(o + 9) };
  o += 11;
  const day = Number(d.readBigInt64LE(o)); o += 8;
  const swapsToday = d.readUInt16LE(o); o += 2;
  const lastAttestationMs = Number(d.readBigUInt64LE(o)); o += 8;
  const open = d[o] === 1;
  return {
    address: address.toBase58(), owner: owner.toBase58(), id: id.toString(), agent: agent.toBase58(), paused, params,
    day, swapsToday, lastAttestationMs, open, vault: vaultPda(address).toBase58(),
  };
}

export async function policiesOf(c: Connection, owner: PublicKey): Promise<Policy[]> {
  const accounts = await c.getProgramAccounts(PROGRAM, { filters: [{ memcmp: { offset: 8, bytes: owner.toBase58() } }] });
  return accounts
    .map((a) => decodePolicy(a.pubkey, a.account.data))
    .filter((p): p is Policy => p !== null)
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

export async function readPolicy(c: Connection, address: PublicKey): Promise<Policy | null> {
  const a = await c.getAccountInfo(address);
  if (!a || !a.owner.equals(PROGRAM)) return null;
  return decodePolicy(address, a.data);
}

// --- Instructions ------------------------------------------------------------------------------

export function initPolicyIx(owner: PublicKey, id: bigint, agent: PublicKey, p: Params): { ix: TransactionInstruction; policy: PublicKey } {
  const policy = policyPda(owner, id);
  const ix = new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: policy, isSigner: false, isWritable: true },
      { pubkey: vaultPda(policy), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from(DISC.initPolicy), u64(id), agent.toBuffer(), encodeParams(p)]),
  });
  return { ix, policy };
}

const ownerIx = (disc: number[], owner: PublicKey, policy: PublicKey, args: Buffer) =>
  new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: policy, isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([Buffer.from(disc), args]),
  });

export const updatePolicyIx = (owner: PublicKey, policy: PublicKey, p: Params) => ownerIx(DISC.updatePolicy, owner, policy, encodeParams(p));
export const setAgentIx = (owner: PublicKey, policy: PublicKey, agent: PublicKey) => ownerIx(DISC.setAgent, owner, policy, agent.toBuffer());
export const pausePolicyIx = (owner: PublicKey, policy: PublicKey, paused: boolean) => ownerIx(DISC.pausePolicy, owner, policy, Buffer.from([paused ? 1 : 0]));

export function withdrawIx(owner: PublicKey, policy: PublicKey, mint: PublicKey, tokenProgram: PublicKey, destination: PublicKey, amount: bigint) {
  const vault = vaultPda(policy);
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: policy, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: ata(vault, mint, tokenProgram), isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from(DISC.withdraw), u64(amount)]),
  });
}

// Associated token account, created only if missing.
export function createAtaIx(payer: PublicKey, owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey) {
  return new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata(owner, mint, tokenProgram), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

export function transferCheckedIx(source: PublicKey, mint: PublicKey, destination: PublicKey, authority: PublicKey, amount: bigint, decimals: number, tokenProgram: PublicKey) {
  return new TransactionInstruction({
    programId: tokenProgram,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([12]), u64(amount), Buffer.from([decimals])]),
  });
}

export const syncNativeIx = (account: PublicKey) =>
  new TransactionInstruction({ programId: TOKEN, keys: [{ pubkey: account, isSigner: false, isWritable: true }], data: Buffer.from([17]) });

export const closeAccountIx = (account: PublicKey, destination: PublicKey, owner: PublicKey) =>
  new TransactionInstruction({
    programId: TOKEN,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([9]),
  });

export async function unsignedTx(c: Connection, payer: PublicKey, ixs: TransactionInstruction[]): Promise<string> {
  const { blockhash } = await c.getLatestBlockhash("confirmed");
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000 }), ...ixs],
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
}

// --- Mints and amounts -------------------------------------------------------------------------

export async function mintInfo(c: Connection, mint: PublicKey): Promise<{ decimals: number; tokenProgram: PublicKey } | null> {
  const a = await c.getAccountInfo(mint);
  if (!a || !(a.owner.equals(TOKEN) || a.owner.equals(TOKEN_2022)) || a.data.length < 82 || a.data[45] !== 1) return null;
  return { decimals: a.data[44], tokenProgram: a.owner };
}

// "1.5" with 6 decimals -> 1500000n; null if it is not a positive amount with at most that many places.
export function toUnits(s: unknown, decimals: number): bigint | null {
  if (typeof s !== "string" || !/^\d{1,20}(\.\d{1,20})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) return null;
  const v = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return v > 0n && v < 2n ** 64n ? v : null;
}

// --- Swap history ------------------------------------------------------------------------------

export interface Swap {
  signature: string; time: number | null; failed: boolean;
  inMint?: string; outMint?: string; inAmount?: string; minOut?: string; family?: number;
  inReturned?: string; outReceived?: string;
}

// A confirmed transaction's logs never change: kept per instance, so a refresh refetches only new ones.
const logCache = new Map<string, string[]>();

// The policy's recent transactions that opened or closed a guarded swap, newest first.
export async function swapsOf(c: Connection, policy: PublicKey, limit = 8): Promise<Swap[]> {
  const sigs = await c.getSignaturesForAddress(policy, { limit });
  const fresh = sigs.filter((s) => !logCache.has(s.signature));
  // One at a time: the public devnet RPC rate-limits bursts.
  for (const s of fresh) {
    const tx = await c.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }).catch(() => null);
    if (tx) logCache.set(s.signature, tx.meta?.logMessages ?? []);
  }
  if (logCache.size > 5000) logCache.clear();
  const out: Swap[] = [];
  sigs.forEach((s) => {
    const logs = logCache.get(s.signature) ?? [];
    const swap: Swap = { signature: s.signature, time: s.blockTime ?? null, failed: s.err !== null };
    let seen = false;
    for (const l of logs) {
      if (!l.startsWith("Program data: ")) continue;
      const d = Buffer.from(l.slice(14), "base64");
      if (DISC.swapOpened.every((b, k) => d[k] === b) && d.length >= 8 + 32 + 32 + 8 + 2 + 4 + 1 + 32 + 32 + 16) {
        let o = 8 + 32 + 32 + 8;
        swap.family = d.readUInt16LE(o); o += 2 + 4 + 1;
        swap.inMint = new PublicKey(d.subarray(o, o + 32)).toBase58(); o += 32;
        swap.outMint = new PublicKey(d.subarray(o, o + 32)).toBase58(); o += 32;
        swap.inAmount = d.readBigUInt64LE(o).toString();
        swap.minOut = d.readBigUInt64LE(o + 8).toString();
        seen = true;
      } else if (DISC.swapClosed.every((b, k) => d[k] === b) && d.length >= 8 + 32 + 32) {
        const o = 8 + 32;
        swap.inReturned = d.readBigUInt64LE(o + 8).toString();
        swap.outReceived = d.readBigUInt64LE(o + 16).toString();
        swap.minOut ??= d.readBigUInt64LE(o + 24).toString();
        swap.inAmount ??= d.readBigUInt64LE(o).toString();
        seen = true;
      }
    }
    if (seen) out.push(swap);
  });
  return out;
}

// --- Helpers -----------------------------------------------------------------------------------

export function key(s: unknown): PublicKey | null {
  if (typeof s !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return null;
  try {
    return new PublicKey(s);
  } catch {
    return null;
  }
}

export function json(status: number, body: unknown, cache = "no-store"): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": cache } });
}

const isInt = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
function u64(v: bigint) { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; }
