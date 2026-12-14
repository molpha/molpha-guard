// guarded_open and guarded_close, and the v0 transaction that brackets a swap with them.
import {
  type AddressLookupTableAccount,
  type Connection,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AttestationJSON, CheckResult } from "./api.ts";
import { hexBytes } from "./requestauth.ts";

/** Anchor discriminators: sha256("global:<name>")[:8]. */
const OPEN = Uint8Array.from([41, 250, 224, 41, 224, 15, 139, 13]);
const CLOSE = Uint8Array.from([25, 175, 100, 144, 194, 171, 191, 98]);
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/** The largest serialized transaction Solana accepts. */
export const MAX_TRANSACTION_SIZE = 1232;

/** Verdict value 1: the check passed. Any other outcome makes guarded_open fail with CheckBlocked. */
export const PASS = 1;

const pk = (k: PublicKey | string) => (typeof k === "string" ? new PublicKey(k) : k);

export const vaultPda = (program: PublicKey, policy: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("vault"), policy.toBuffer()], program)[0];
export const configPda = (program: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("config")], program)[0];

/** The associated token account of owner for mint under tokenProgram (owner may be a PDA). */
export const associatedTokenAddress = (owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];

/** Borsh bytes of (Attestation, CoalitionKey) as guarded_open takes them. */
export function encodeAttestation(att: AttestationJSON, coalitionKey: { x: string; y: string }): Uint8Array {
  const p = att.payload;
  const s = att.signature;
  if (!Number.isInteger(p.registryVersion) || p.registryVersion < 0 || p.registryVersion > 0xffff_ffff) throw new RangeError("bad registryVersion");
  if (!Number.isInteger(p.signaturesRequired) || p.signaturesRequired < 1 || p.signaturesRequired > 255) throw new RangeError("bad signaturesRequired");
  if (!Number.isSafeInteger(p.timestamp) || p.timestamp < 0) throw new RangeError("bad timestamp");
  const out = new Uint8Array(32 + 32 + 4 + 1 + 8 + 32 + 20 + 32 + 64);
  const v = new DataView(out.buffer);
  let o = 0;
  const put = (b: Uint8Array) => {
    out.set(b, o);
    o += b.length;
  };
  put(hexBytes(p.value, 32, "attestation value"));
  put(hexBytes(p.sourceId, 32, "attestation sourceId"));
  v.setUint32(o, p.registryVersion, true);
  o += 4;
  out[o++] = p.signaturesRequired;
  v.setBigUint64(o, BigInt(p.timestamp), true);
  o += 8;
  put(hexBytes(s.signature, 32, "aggregate signature"));
  put(hexBytes(s.commitment, 20, "commitment"));
  put(hexBytes(s.signersBitmap, 32, "signers bitmap"));
  put(hexBytes(coalitionKey.x, 32, "coalition key x"));
  put(hexBytes(coalitionKey.y, 32, "coalition key y"));
  return out;
}

export interface GuardedOpenArgs {
  program: PublicKey | string;
  agent: PublicKey | string;
  policy: PublicKey | string;
  inMint: PublicKey | string;
  outMint: PublicKey | string;
  inTokenProgram: PublicKey | string;
  outTokenProgram: PublicKey | string;
  template: PublicKey | string;
  registry: PublicKey | string;
  hint?: PublicKey | string;
  inAlias?: PublicKey | string;
  outAlias?: PublicKey | string;
  /** Defaults: the vault's and the agent's associated token accounts. */
  vaultIn?: PublicKey | string;
  agentIn?: PublicKey | string;
  agentOut?: PublicKey | string;
  inAmount: bigint;
  minOut: bigint;
  attestation: AttestationJSON;
  coalitionKey: { x: string; y: string };
}

function tokenAccounts(a: {
  program: PublicKey;
  agent: PublicKey;
  policy: PublicKey;
  inMint: PublicKey;
  outMint: PublicKey;
  inTokenProgram: PublicKey;
  outTokenProgram: PublicKey;
  vaultIn?: PublicKey | string;
  vaultOut?: PublicKey | string;
  agentIn?: PublicKey | string;
  agentOut?: PublicKey | string;
}) {
  const vault = vaultPda(a.program, a.policy);
  return {
    vault,
    vaultIn: a.vaultIn ? pk(a.vaultIn) : associatedTokenAddress(vault, a.inMint, a.inTokenProgram),
    vaultOut: a.vaultOut ? pk(a.vaultOut) : associatedTokenAddress(vault, a.outMint, a.outTokenProgram),
    agentIn: a.agentIn ? pk(a.agentIn) : associatedTokenAddress(a.agent, a.inMint, a.inTokenProgram),
    agentOut: a.agentOut ? pk(a.agentOut) : associatedTokenAddress(a.agent, a.outMint, a.outTokenProgram),
  };
}

const u64 = (n: bigint, what: string) => {
  if (n <= 0n || n > 0xffff_ffff_ffff_ffffn) throw new RangeError(`${what} must be a positive u64`);
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};

export function guardedOpenIx(args: GuardedOpenArgs): TransactionInstruction {
  const program = pk(args.program);
  const k = {
    program,
    agent: pk(args.agent),
    policy: pk(args.policy),
    inMint: pk(args.inMint),
    outMint: pk(args.outMint),
    inTokenProgram: pk(args.inTokenProgram),
    outTokenProgram: pk(args.outTokenProgram),
  };
  const t = tokenAccounts({ ...k, vaultIn: args.vaultIn, agentIn: args.agentIn, agentOut: args.agentOut });
  // Anchor reads an absent optional account as the program ID in its slot.
  const opt = (x?: PublicKey | string) => ({ pubkey: x ? pk(x) : program, isSigner: false, isWritable: false });
  const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
  const att = encodeAttestation(args.attestation, args.coalitionKey);
  const data = new Uint8Array(8 + 8 + 8 + att.length);
  data.set(OPEN, 0);
  data.set(u64(args.inAmount, "inAmount"), 8);
  data.set(u64(args.minOut, "minOut"), 16);
  data.set(att, 24);
  return new TransactionInstruction({
    programId: program,
    data: Buffer.from(data),
    keys: [
      { pubkey: k.agent, isSigner: true, isWritable: false },
      { pubkey: k.policy, isSigner: false, isWritable: true },
      ro(configPda(program)),
      ro(t.vault),
      ro(k.inMint),
      ro(k.outMint),
      { pubkey: t.vaultIn, isSigner: false, isWritable: true },
      { pubkey: t.agentIn, isSigner: false, isWritable: true },
      ro(t.agentOut),
      ro(k.inTokenProgram),
      ro(k.outTokenProgram),
      ro(pk(args.template)),
      ro(pk(args.registry)),
      ro(SYSVAR_INSTRUCTIONS_PUBKEY),
      opt(args.hint),
      opt(args.inAlias),
      opt(args.outAlias),
    ],
  });
}

export interface GuardedCloseArgs {
  program: PublicKey | string;
  agent: PublicKey | string;
  policy: PublicKey | string;
  inMint: PublicKey | string;
  outMint: PublicKey | string;
  inTokenProgram: PublicKey | string;
  outTokenProgram: PublicKey | string;
  vaultIn?: PublicKey | string;
  vaultOut?: PublicKey | string;
  agentIn?: PublicKey | string;
  agentOut?: PublicKey | string;
}

export function guardedCloseIx(args: GuardedCloseArgs): TransactionInstruction {
  const program = pk(args.program);
  const k = {
    program,
    agent: pk(args.agent),
    policy: pk(args.policy),
    inMint: pk(args.inMint),
    outMint: pk(args.outMint),
    inTokenProgram: pk(args.inTokenProgram),
    outTokenProgram: pk(args.outTokenProgram),
  };
  const t = tokenAccounts({ ...k, vaultIn: args.vaultIn, vaultOut: args.vaultOut, agentIn: args.agentIn, agentOut: args.agentOut });
  const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
  const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
  return new TransactionInstruction({
    programId: program,
    data: Buffer.from(CLOSE),
    keys: [
      { pubkey: k.agent, isSigner: true, isWritable: false },
      w(k.policy),
      ro(t.vault),
      ro(k.inMint),
      ro(k.outMint),
      w(t.vaultIn),
      w(t.vaultOut),
      w(t.agentIn),
      w(t.agentOut),
      ro(k.inTokenProgram),
      ro(k.outTokenProgram),
    ],
  });
}

export interface GuardedSwapOptions {
  result: CheckResult;
  agent: PublicKey | string;
  /** The swap's instructions (e.g. a route's setup, swap and cleanup), run between open and close. */
  swapInstructions: TransactionInstruction[];
  /** The Guard lookup table and the swap route's tables. */
  lookupTables?: AddressLookupTableAccount[];
  /** Instructions before guarded_open, e.g. compute budget. */
  preInstructions?: TransactionInstruction[];
  /** The agent's token accounts, when not its associated ones. */
  agentIn?: PublicKey | string;
  agentOut?: PublicKey | string;
  /** Skip the RPC call for a blockhash. */
  recentBlockhash?: string;
  payer?: PublicKey | string;
}

/** The arguments guarded_open takes for a check result. */
export function openArgs(result: CheckResult, agent: PublicKey | string, extra: { agentIn?: PublicKey | string; agentOut?: PublicKey | string } = {}): GuardedOpenArgs {
  const r = result.request;
  const a = result.accounts;
  if (!r.policy) throw new Error("an advisory result (no policy) cannot open a guarded swap");
  if (!a?.registry) throw new Error("the result names no registry: is it a /v1/check result?");
  return {
    program: r.guardProgram,
    agent,
    policy: r.policy,
    inMint: r.inMint,
    outMint: r.outMint,
    inTokenProgram: a.inTokenProgram,
    outTokenProgram: a.outTokenProgram,
    template: a.template,
    registry: a.registry,
    hint: a.hint,
    inAlias: a.inAlias,
    outAlias: a.outAlias,
    agentIn: extra.agentIn,
    agentOut: extra.agentOut,
    inAmount: BigInt(r.inAmount),
    minOut: BigInt(r.minOut),
    attestation: result.attestation,
    coalitionKey: result.coalitionKey,
  };
}

/** The verdict a result's attestation carries (the last byte of the 32-byte value). */
export function attestedOutcome(result: CheckResult): number {
  return hexBytes(result.attestation.payload.value, 32, "attestation value")[31];
}

/**
 * One v0 transaction: guarded_open, the swap, guarded_close. Unsigned; the agent signs it and sends
 * it right away, since the policy accepts an attestation only for max_attestation_age_s. Refuses a
 * result that did not pass: the program would fail it with CheckBlocked.
 */
export async function guardedSwapTx(connection: Pick<Connection, "getLatestBlockhash">, o: GuardedSwapOptions): Promise<VersionedTransaction> {
  const res = o.result;
  if (res.verdict?.code !== PASS || attestedOutcome(res) !== PASS) {
    throw new Error(`the check did not pass (${res.verdict?.name ?? "no verdict"}): guarded_open would fail with CheckBlocked`);
  }
  // The gateway writes the attestation's hex without 0x; the API's sourceId has it. Compare the bytes.
  if (Buffer.compare(hexBytes(res.attestation.payload.sourceId, 32, "attestation sourceId"), hexBytes(res.sourceId, 32, "sourceId")) !== 0) {
    throw new Error("the attestation is for another source than the result names");
  }
  const open = openArgs(res, o.agent, { agentIn: o.agentIn, agentOut: o.agentOut });
  const close = guardedCloseIx({ ...open, vaultIn: undefined, vaultOut: undefined });
  const blockhash = o.recentBlockhash ?? (await connection.getLatestBlockhash("confirmed")).blockhash;
  const message = new TransactionMessage({
    payerKey: pk(o.payer ?? o.agent),
    recentBlockhash: blockhash,
    instructions: [...(o.preInstructions ?? []), guardedOpenIx(open), ...o.swapInstructions, close],
  }).compileToV0Message(o.lookupTables ?? []);
  const tx = new VersionedTransaction(message);
  let size: number;
  try {
    size = tx.serialize().length;
  } catch {
    // web3.js serializes into a buffer of the limit's size and overruns it first.
    size = Infinity;
  }
  if (size > MAX_TRANSACTION_SIZE) {
    const n = Number.isFinite(size) ? `${size} bytes` : "too big to serialize";
    throw new Error(`the guarded swap is ${n}, over Solana's ${MAX_TRANSACTION_SIZE}: add the Guard and route lookup tables`);
  }
  return tx;
}
