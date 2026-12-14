import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import anchor from "@anchor-lang/core";
import type { Idl } from "@anchor-lang/core";
import { AddressLookupTableAccount, Keypair, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import { associatedTokenAddress, configPda, guardedCloseIx, guardedOpenIx, guardedSwapTx, MAX_TRANSACTION_SIZE, openArgs, vaultPda } from "../src/index.ts";
import { GUARD, HINT, POLICY, REGISTRY, result, SOL, TEMPLATE, TOKEN, USDC } from "./fixtures.ts";

const { BN, BorshInstructionCoder } = anchor;
// A copy of the IDL anchor build writes (CI checks it against a fresh build): the client must agree with it byte for byte.
const idl: Idl = JSON.parse(readFileSync(new URL("./molpha_guard.idl.json", import.meta.url), "utf8"));
const coder = new BorshInstructionCoder(idl);
const agent = new PublicKey("95xZ2tqzcm9aoeVAvMm9nvvqFJjXxCfqJ1J6YgmpZuGf");
const bytes = (h: string) => Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));
const ix = (name: string) => idl.instructions.find((i) => i.name === name)!;

test("the IDL is the deployed program's", () => assert.equal(idl.address, GUARD));

test("guarded_open data equals Anchor's encoding", () => {
  const r = result();
  const open = guardedOpenIx(openArgs(r, agent));
  const a = r.attestation;
  const want = coder.encode("guarded_open", {
    in_amount: new BN(r.request.inAmount),
    min_out: new BN(r.request.minOut),
    attestation: {
      payload: {
        value: bytes(a.payload.value),
        source_id: bytes(a.payload.sourceId),
        registry_version: a.payload.registryVersion,
        signatures_required: a.payload.signaturesRequired,
        timestamp: new BN(a.payload.timestamp),
      },
      signature: { agg_sig_s: bytes(a.signature.signature), commitment: bytes(a.signature.commitment), signers_bitmap: bytes(a.signature.signersBitmap) },
    },
    coalition_key: { x: bytes(r.coalitionKey.x), y: bytes(r.coalitionKey.y) },
  });
  assert.deepEqual(Buffer.from(open.data), Buffer.from(want));
  assert.deepEqual(Buffer.from(guardedCloseIx(openArgs(r, agent)).data), Buffer.from(coder.encode("guarded_close", {})));
});

function flagsMatchIdl(name: string, built: TransactionInstruction) {
  const accs = ix(name).accounts as { name: string; signer?: boolean; writable?: boolean }[];
  assert.equal(built.keys.length, accs.length, `${name} account count`);
  accs.forEach((a, i) => {
    assert.equal(built.keys[i].isSigner, !!a.signer, `${name}.${a.name} signer`);
    assert.equal(built.keys[i].isWritable, !!a.writable, `${name}.${a.name} writable`);
  });
  return Object.fromEntries(accs.map((a, i) => [a.name, built.keys[i].pubkey.toBase58()]));
}

test("guarded_open accounts follow the IDL", () => {
  const program = new PublicKey(GUARD);
  const vault = vaultPda(program, new PublicKey(POLICY));
  const tok = new PublicKey(TOKEN);
  const k = flagsMatchIdl("guarded_open", guardedOpenIx(openArgs(result(), agent)));
  assert.equal(k.agent, agent.toBase58());
  assert.equal(k.policy, POLICY);
  assert.equal(k.config, PublicKey.findProgramAddressSync([Buffer.from("config")], program)[0].toBase58());
  assert.equal(k.config, configPda(program).toBase58());
  assert.equal(k.vault, vault.toBase58());
  assert.equal(k.in_mint, SOL);
  assert.equal(k.out_mint, USDC);
  assert.equal(k.vault_in, associatedTokenAddress(vault, new PublicKey(SOL), tok).toBase58());
  assert.equal(k.agent_in, associatedTokenAddress(agent, new PublicKey(SOL), tok).toBase58());
  assert.equal(k.agent_out, associatedTokenAddress(agent, new PublicKey(USDC), tok).toBase58());
  assert.equal(k.template, TEMPLATE);
  assert.equal(k.registry, REGISTRY);
  assert.equal(k.instructions, SYSVAR_INSTRUCTIONS_PUBKEY.toBase58());
  // Absent optional accounts are the program ID (Anchor's None).
  assert.equal(k.hint, GUARD);
  assert.equal(k.in_alias, GUARD);
  assert.equal(k.out_alias, GUARD);

  const alias = Keypair.generate().publicKey.toBase58();
  const r = result(1, { accounts: { ...result().accounts, hint: HINT, outAlias: alias } });
  const k2 = flagsMatchIdl("guarded_open", guardedOpenIx(openArgs(r, agent)));
  assert.equal(k2.hint, HINT);
  assert.equal(k2.in_alias, GUARD);
  assert.equal(k2.out_alias, alias);
});

test("guarded_close accounts follow the IDL and match guarded_open's", () => {
  const args = openArgs(result(), agent);
  const o = flagsMatchIdl("guarded_open", guardedOpenIx(args));
  const c = flagsMatchIdl("guarded_close", guardedCloseIx(args));
  for (const n of ["agent", "policy", "vault", "in_mint", "out_mint", "vault_in", "agent_in", "agent_out", "in_token_program", "out_token_program"]) {
    assert.equal(c[n], o[n], n);
  }
  const vault = vaultPda(new PublicKey(GUARD), new PublicKey(POLICY));
  assert.equal(c.vault_out, associatedTokenAddress(vault, new PublicKey(USDC), new PublicKey(TOKEN)).toBase58());
});

test("the associated token address derivation matches a known account", () => {
  // USDC ATA of the System Program's all-ones key, a widely published derivation input set.
  const owner = new PublicKey("11111111111111111111111111111111");
  const ata = associatedTokenAddress(owner, new PublicKey(USDC), new PublicKey(TOKEN));
  const again = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), new PublicKey(TOKEN).toBuffer(), new PublicKey(USDC).toBuffer()],
    new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
  )[0];
  assert.equal(ata.toBase58(), again.toBase58());
});

// A swap route the size of a typical aggregator route: one instruction over 24 accounts.
function route() {
  const program = Keypair.generate().publicKey;
  const keys = Array.from({ length: 24 }, (_, i) => ({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: i % 2 === 0 }));
  keys[3] = { pubkey: agent, isSigner: true, isWritable: false };
  const swap = new TransactionInstruction({ programId: program, keys, data: Buffer.alloc(60, 7) });
  const table = (addresses: PublicKey[]) =>
    new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses } });
  return { swap, routeTable: table(keys.filter((k) => !k.pubkey.equals(agent)).map((k) => k.pubkey)), table };
}

// The Guard lookup table holds a policy's fixed accounts (not the programs invoked).
function guardTable(table: (a: PublicKey[]) => AddressLookupTableAccount) {
  const ixs = [guardedOpenIx(openArgs(result(), agent)), guardedCloseIx(openArgs(result(), agent))];
  const keys = new Map<string, PublicKey>();
  for (const i of ixs) for (const k of i.keys) if (!k.isSigner && !k.pubkey.equals(new PublicKey(GUARD))) keys.set(k.pubkey.toBase58(), k.pubkey);
  return table([...keys.values()]);
}

test("a guarded swap with a route fits with the lookup tables, and the order is open, swap, close", async () => {
  const { swap, routeTable, table } = route();
  const tx = await guardedSwapTx({ getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0 }) }, {
    result: result(),
    agent,
    swapInstructions: [swap],
    lookupTables: [guardTable(table), routeTable],
  });
  const size = tx.serialize().length;
  assert.ok(size <= MAX_TRANSACTION_SIZE, `${size} bytes`);
  const m = tx.message;
  const programs = m.compiledInstructions.map((c) => m.staticAccountKeys[c.programIdIndex].toBase58());
  assert.deepEqual(programs, [GUARD, swap.programId.toBase58(), GUARD]);
  assert.deepEqual(Buffer.from(m.compiledInstructions[0].data.slice(0, 8)), Buffer.from(coder.encode("guarded_open", {
    in_amount: new BN(1), min_out: new BN(1),
    attestation: { payload: { value: Array(32).fill(0), source_id: Array(32).fill(0), registry_version: 0, signatures_required: 1, timestamp: new BN(0) }, signature: { agg_sig_s: Array(32).fill(0), commitment: Array(20).fill(0), signers_bitmap: Array(32).fill(0) } },
    coalition_key: { x: Array(32).fill(0), y: Array(32).fill(0) },
  }).subarray(0, 8)));
  assert.equal(m.staticAccountKeys[0].toBase58(), agent.toBase58(), "the agent pays and signs");
});

test("without lookup tables the same swap is too big and is refused", async () => {
  const { swap } = route();
  await assert.rejects(
    guardedSwapTx({ getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0 }) }, { result: result(), agent, swapInstructions: [swap] }),
    /over Solana's 1232/,
  );
});

test("a result that did not pass is refused", async () => {
  const conn = { getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0 }) };
  await assert.rejects(guardedSwapTx(conn, { result: result(2), agent, swapInstructions: [] }), /BLOCK_PRICE/);
  // A PASS label over an attestation whose value says otherwise.
  const lying = result(2, { verdict: { code: 1, name: "PASS" } });
  await assert.rejects(guardedSwapTx(conn, { result: lying, agent, swapInstructions: [] }), /CheckBlocked/);
  const other = result(1, { sourceId: "0x" + "00".repeat(32) });
  await assert.rejects(guardedSwapTx(conn, { result: other, agent, swapInstructions: [] }), /another source/);
  // The gateway writes the attestation's hex without 0x (and case is not meaningful): the same id passes.
  const bare = structuredClone(result(1));
  bare.attestation.payload.sourceId = bare.attestation.payload.sourceId.replace(/^0x/i, "").toUpperCase();
  await guardedSwapTx(conn, { result: bare, agent, swapInstructions: [] });
  const advisory = result(1, { request: { ...result().request, policy: undefined } });
  await assert.rejects(guardedSwapTx(conn, { result: advisory, agent, swapInstructions: [] }), /advisory/);
});

test("the Guard API's own /v1/check answer builds a guarded swap (contract with go/guardapi)", async () => {
  // Written by go/guardapi TestClientFixture from the program-written accounts and a mock gateway.
  const answer = JSON.parse(readFileSync(new URL("./api-check.json", import.meta.url), "utf8"));
  const r = answer.data as import("../src/api.ts").CheckResult;
  assert.equal(r.verdict.name, "PASS");
  const tx = await guardedSwapTx({ getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0 }) }, {
    result: r,
    agent,
    swapInstructions: [],
  });
  const open = guardedOpenIx(openArgs(r, agent));
  const k = flagsMatchIdl("guarded_open", open);
  assert.equal(k.template, r.accounts.template);
  assert.equal(k.registry, r.accounts.registry);
  assert.equal(k.policy, r.request.policy);
  assert.equal(open.programId.toBase58(), r.request.guardProgram);
  const a = r.attestation;
  const want = coder.encode("guarded_open", {
    in_amount: new BN(r.request.inAmount),
    min_out: new BN(r.request.minOut),
    attestation: {
      payload: { value: bytes(a.payload.value), source_id: bytes(a.payload.sourceId), registry_version: a.payload.registryVersion, signatures_required: a.payload.signaturesRequired, timestamp: new BN(a.payload.timestamp) },
      signature: { agg_sig_s: bytes(a.signature.signature), commitment: bytes(a.signature.commitment), signers_bitmap: bytes(a.signature.signersBitmap) },
    },
    coalition_key: { x: bytes(r.coalitionKey.x), y: bytes(r.coalitionKey.y) },
  });
  assert.deepEqual(Buffer.from(open.data), Buffer.from(want));
  assert.ok(tx.serialize().length <= MAX_TRANSACTION_SIZE);
});
