// POST /api/tx: build an owner transaction for the wallet to sign ({action, owner, ...}), or send one
// the wallet signed ({signed}). Building reads the chain so the wallet only sees transactions the
// program accepts; sending simulates first and returns the program's error in words.
import {
  ATA_PROGRAM,
  PROGRAM,
  TEMPLATE_VERSION,
  TOKEN,
  TOKEN_2022,
  WSOL,
  ata,
  checkParams,
  closeAccountIx,
  connection,
  createAtaIx,
  initPolicyIx,
  json,
  key,
  mintInfo,
  pausePolicyIx,
  policiesOf,
  readPolicy,
  setAgentIx,
  syncNativeIx,
  toUnits,
  transferCheckedIx,
  unsignedTx,
  updatePolicyIx,
  withdrawIx,
  type Params,
} from "../lib/guard.ts";
import { ComputeBudgetProgram, PublicKey, SystemProgram, VersionedTransaction, type Connection, type TransactionInstruction } from "@solana/web3.js";

export async function POST(req: Request): Promise<Response> {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "send JSON" });
  }
  if (!body || typeof body !== "object") return json(400, { error: "send JSON" });
  const c = connection();
  try {
    if (typeof body.signed === "string") return await send(c, body.signed);
    return await build(c, body);
  } catch (e) {
    return json(502, { error: e instanceof Error && e.message.startsWith("user:") ? e.message.slice(5) : "devnet did not answer, try again" });
  }
}

async function build(c: Connection, b: any): Promise<Response> {
  const owner = key(b.owner);
  if (!owner) return json(400, { error: "connect a wallet first" });
  const ixs: TransactionInstruction[] = [];
  let created: string | undefined;

  if (b.action === "create") {
    const agent = key(b.agent);
    if (!agent) return json(400, { error: "the agent key must be a Solana address" });
    const params = paramsOf(b.params);
    const bad = params ? checkParams(params) : "rules are missing";
    if (bad) return json(400, { error: bad });
    const existing = await policiesOf(c, owner);
    const id = existing.reduce((m, p) => (BigInt(p.id) >= m ? BigInt(p.id) + 1n : m), 1n);
    const { ix, policy } = initPolicyIx(owner, id, agent, params!);
    ixs.push(ix);
    created = policy.toBase58();
  } else {
    const address = key(b.policy);
    if (!address) return json(400, { error: "pick a policy" });
    const policy = await readPolicy(c, address);
    if (!policy) return json(404, { error: "no Guard policy at this address" });
    if (policy.owner !== owner.toBase58()) return json(403, { error: "this wallet does not own the policy" });

    if (b.action === "update") {
      const params = paramsOf(b.params);
      const bad = params ? checkParams(params) : "rules are missing";
      if (bad) return json(400, { error: bad });
      ixs.push(updatePolicyIx(owner, address, params!));
    } else if (b.action === "agent") {
      const agent = key(b.agent);
      if (!agent) return json(400, { error: "the agent key must be a Solana address" });
      ixs.push(setAgentIx(owner, address, agent));
    } else if (b.action === "pause") {
      if (typeof b.paused !== "boolean") return json(400, { error: "paused must be true or false" });
      ixs.push(pausePolicyIx(owner, address, b.paused));
    } else if (b.action === "deposit" || b.action === "withdraw") {
      const sol = b.mint === "SOL";
      const mint = sol ? WSOL : key(b.mint);
      if (!mint) return json(400, { error: "the token must be SOL or a mint address" });
      const info = await mintInfo(c, mint);
      if (!info) return json(400, { error: "no token mint at that address on devnet" });
      const amount = toUnits(b.amount, info.decimals);
      if (amount === null) return json(400, { error: `the amount must be above 0 with at most ${info.decimals} decimals` });
      const vault = new PublicKey(policy.vault);
      const vaultAta = ata(vault, mint, info.tokenProgram);
      const ownerAta = ata(owner, mint, info.tokenProgram);
      if (b.action === "deposit") {
        ixs.push(createAtaIx(owner, vault, mint, info.tokenProgram));
        if (sol) {
          ixs.push(SystemProgram.transfer({ fromPubkey: owner, toPubkey: vaultAta, lamports: amount }), syncNativeIx(vaultAta));
        } else {
          const held = await c.getTokenAccountBalance(ownerAta).then((r) => BigInt(r.value.amount), () => 0n);
          if (held < amount) return json(400, { error: held === 0n ? "this wallet holds none of that token" : `this wallet holds only ${units(held, info.decimals)} of that token` });
          ixs.push(transferCheckedIx(ownerAta, mint, vaultAta, owner, amount, info.decimals, info.tokenProgram));
        }
      } else {
        const held = await c.getTokenAccountBalance(vaultAta).then((r) => BigInt(r.value.amount), () => 0n);
        if (held < amount) return json(400, { error: held === 0n ? "the vault holds none of that token" : `the vault holds only ${units(held, info.decimals)} of that token` });
        ixs.push(createAtaIx(owner, owner, mint, info.tokenProgram), withdrawIx(owner, address, mint, info.tokenProgram, ownerAta, amount));
        // SOL comes back as wrapped SOL: close the wallet's wrapped-SOL account to unwrap it.
        if (sol) ixs.push(closeAccountIx(ownerAta, owner, owner));
      }
    } else {
      return json(400, { error: "unknown action" });
    }
  }

  const tx = await unsignedTx(c, owner, ixs);
  // Simulated before the wallet sees it: a transaction that would fail is explained, not signed.
  const sim = await c.simulateTransaction(VersionedTransaction.deserialize(Buffer.from(tx, "base64")), { sigVerify: false, replaceRecentBlockhash: true });
  if (sim.value.err) return json(422, { error: explain(sim.value.err, sim.value.logs ?? []), logs: (sim.value.logs ?? []).slice(-8) });
  return json(200, { tx, policy: created });
}

// Programs an owner transaction may call. Anything else is not the page's to relay.
const ALLOWED = [PROGRAM, SystemProgram.programId, TOKEN, TOKEN_2022, ATA_PROGRAM, ComputeBudgetProgram.programId].map((k) => k.toBase58());

async function send(c: Connection, signed: string): Promise<Response> {
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(signed, "base64"));
  } catch {
    return json(400, { error: "not a signed transaction" });
  }
  const keys = tx.message.staticAccountKeys;
  if (tx.message.addressTableLookups.length > 0 || !tx.message.compiledInstructions.every((ix) => ALLOWED.includes(keys[ix.programIdIndex]?.toBase58()))) {
    return json(400, { error: "the page only sends Guard owner transactions" });
  }
  const sim = await c.simulateTransaction(tx, { sigVerify: true });
  if (sim.value.err) return json(422, { error: explain(sim.value.err, sim.value.logs ?? []), logs: (sim.value.logs ?? []).slice(-8) });
  const signature = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  // The blockhash is at most a few seconds old here: give it its usual 150 blocks from now.
  const lastValidBlockHeight = (await c.getBlockHeight("confirmed")) + 150;
  const done = await c.confirmTransaction({ signature, blockhash: tx.message.recentBlockhash, lastValidBlockHeight }, "confirmed");
  if (done.value.err) return json(422, { error: explain(done.value.err, []), signature });
  return json(200, { signature });
}

function explain(err: unknown, logs: string[]): string {
  if (logs.some((l) => l.includes("insufficient lamports") || l.includes("insufficient funds"))) return "not enough SOL or tokens in the wallet (or vault) for this";
  if (err === "AccountNotFound") return "the wallet has no devnet SOL to pay the fee: get some at faucet.solana.com";
  const line = logs.find((l) => l.includes("Error Message:") || l.includes("Error:"));
  return line ? line.replace(/^Program log: /, "") : "the transaction would fail: " + JSON.stringify(err);
}

function units(v: bigint, decimals: number): string {
  const s = v.toString().padStart(decimals + 1, "0");
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return s.slice(0, s.length - decimals) + (frac ? `.${frac}` : "");
}

function paramsOf(p: any): Params | null {
  if (!p || typeof p !== "object" || !Array.isArray(p.checks)) return null;
  return {
    checks: p.checks.map((x: any) => ({ family: x?.family, templateVersion: TEMPLATE_VERSION, params: x?.params })),
    minSignatures: p.minSignatures,
    maxAttestationAgeS: p.maxAttestationAgeS,
    maxFutureDriftS: p.maxFutureDriftS,
    maxSwapsPerDay: p.maxSwapsPerDay,
  };
}
