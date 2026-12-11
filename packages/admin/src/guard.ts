// Shared plumbing for the admin scripts: settings from the environment, the deployer's keypair, an
// Anchor client over the built IDL, PDAs and a sender. Never prints key material: only public keys.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import anchor from "@anchor-lang/core";
import type { Idl } from "@anchor-lang/core";
import { keccak_256 } from "@noble/hashes/sha3.js";

const { AnchorProvider, Program, web3 } = anchor;
export const BN = anchor.BN;
type Keypair = InstanceType<typeof web3.Keypair>;
type PublicKey = InstanceType<typeof web3.PublicKey>;
type Transaction = InstanceType<typeof web3.Transaction>;
type VersionedTransaction = InstanceType<typeof web3.VersionedTransaction>;
type TransactionInstruction = InstanceType<typeof web3.TransactionInstruction>;

export const ROOT = resolve(import.meta.dirname, "../../..");
export const IDL_PATH = resolve(ROOT, "target/idl/molpha_guard.json");
export const VECTORS_PATH = resolve(ROOT, "vectors/render.json");
export const EXPECTED_PROGRAM_ID = process.env.EXPECTED_PROGRAM_ID ?? "GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg";
export const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
export const CU_PRICE = Number(process.env.CU_PRICE ?? "10000");

// The version every published template gets and every policy entry pins (TEMPLATE_VERSION in the
// program tests). A changed template body is a new version: published templates never change.
export const TEMPLATE_VERSION = Number(process.env.TEMPLATE_VERSION ?? "1");
// Template header in the account data: discriminator + family u16, version u32, variant u8,
// finalized bool, bump u8, len u32 (Template::BODY_OFFSET).
export const TEMPLATE_BODY_OFFSET = 8 + 2 + 4 + 1 + 1 + 1 + 4;

export function die(msg: string): never {
  console.error(`\x1b[31merror:\x1b[0m ${msg}`);
  process.exit(1);
}
export const ok = (s: string) => console.log(`  \x1b[32mok\x1b[0m   ${s}`);
export const todo = (s: string) => console.log(`  \x1b[33mdo\x1b[0m   ${s}`);
export const warn = (s: string) => console.log(`  \x1b[33mwarn\x1b[0m ${s}`);

// The RPC host only: an RPC URL may carry an API key.
export const rpcHost = () => RPC_URL.replace(/^[a-z]+:\/\/([^/?]+).*$/, "$1");

function expandHome(p: string) {
  return p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(p);
}

// A keypair file outside the repository, named by an environment variable.
export function loadKeypair(envName: string): Keypair {
  const raw = process.env[envName];
  if (!raw) die(`set ${envName} to a keypair file`);
  const path = expandHome(raw);
  if (path === ROOT || path.startsWith(ROOT + "/")) die(`${envName} is inside the repository; keep it outside`);
  let bytes: number[];
  try {
    bytes = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    die(`${envName} is not a readable keypair file: ${path}`);
  }
  if (!Array.isArray(bytes) || bytes.length !== 64) die(`${envName} is not a 64-byte keypair file: ${path}`);
  return web3.Keypair.fromSecretKey(Uint8Array.from(bytes));
}

export function pubkey(s: string, what: string): PublicKey {
  try {
    return new web3.PublicKey(s);
  } catch {
    die(`${what} is not a base58 public key: ${s}`);
  }
}

export interface Guard {
  connection: InstanceType<typeof web3.Connection>;
  program: InstanceType<typeof Program>;
  programId: PublicKey;
  signer: Keypair;
}

export function connect(signer: Keypair): Guard {
  let idl: Idl;
  try {
    idl = JSON.parse(readFileSync(IDL_PATH, "utf8"));
  } catch {
    die(`no ${IDL_PATH}: run anchor build --arch v3`);
  }
  if (idl.address !== EXPECTED_PROGRAM_ID) die(`target IDL is for ${idl.address}, expected ${EXPECTED_PROGRAM_ID}`);
  const connection = new web3.Connection(RPC_URL, "confirmed");
  const wallet = {
    publicKey: signer.publicKey,
    payer: signer,
    async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
      if (tx instanceof web3.VersionedTransaction) tx.sign([signer]);
      else tx.partialSign(signer);
      return tx;
    },
    async signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]> {
      for (const tx of txs) await this.signTransaction(tx);
      return txs;
    },
  };
  const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed" });
  const program = new Program(idl, provider);
  return { connection, program, programId: program.programId, signer };
}

export async function requireProgram(g: Guard) {
  const info = await g.connection.getAccountInfo(g.programId);
  if (!info?.executable) die(`program ${g.programId.toBase58()} is not deployed on ${rpcHost()}: run scripts/deploy/deploy.sh --yes`);
}

const seed = (s: string) => Buffer.from(s);
const u16le = (n: number) => Buffer.from(new Uint16Array([n]).buffer);
const u32le = (n: number) => Buffer.from(new Uint32Array([n]).buffer);
const u64le = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
const pda = (g: Guard, seeds: Buffer[]) => web3.PublicKey.findProgramAddressSync(seeds, g.programId)[0];

export const configPda = (g: Guard) => pda(g, [seed("config")]);
export const templatePda = (g: Guard, family: number, version: number, variant: number) =>
  pda(g, [seed("template"), u16le(family), u32le(version), Buffer.from([variant])]);
export const policyPda = (g: Guard, owner: PublicKey, id: bigint) => pda(g, [seed("policy"), owner.toBuffer(), u64le(id)]);
export const vaultPda = (g: Guard, policy: PublicKey) => pda(g, [seed("vault"), policy.toBuffer()]);

export const keccakHex = (b: Uint8Array) => Buffer.from(keccak_256(b)).toString("hex");

// Sends instructions in one transaction with a priority fee, signed by the signer alone.
export async function send(g: Guard, ixs: TransactionInstruction[]): Promise<string> {
  const pre = CU_PRICE > 0 ? [web3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CU_PRICE })] : [];
  const tx = new web3.Transaction().add(...pre, ...ixs);
  return web3.sendAndConfirmTransaction(g.connection, tx, [g.signer], { commitment: "confirmed" });
}

// The templates the TS generator produced (vectors/render.json): the bytes init publishes.
export interface TemplateDef {
  name: string;
  family: number;
  familyName: string;
  variant: number;
  body: Buffer;
  keccak: string; // hex, no 0x
}
export function templateDefs(): TemplateDef[] {
  const v = JSON.parse(readFileSync(VECTORS_PATH, "utf8"));
  if (v.programId !== EXPECTED_PROGRAM_ID) die(`vectors/render.json is for ${v.programId}, expected ${EXPECTED_PROGRAM_ID}`);
  return v.templates.map((t: any) => {
    const body = Buffer.from(t.bodyHex, "hex");
    const keccak = String(t.keccak).replace(/^0x/, "");
    if (keccakHex(body) !== keccak) die(`vectors/render.json: ${t.name} body does not hash to its keccak`);
    return { name: t.name, family: t.family, familyName: t.familyName, variant: t.variant, body, keccak };
  });
}
