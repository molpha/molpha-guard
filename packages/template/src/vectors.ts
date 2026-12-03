// Deterministic vectors shared by the TS, Go and Rust renderers. scripts/vectors.ts writes them to
// vectors/render.json; a test checks the file is current.

import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { type Address, getProgramDerivedAddress, getAddressEncoder } from "@solana/addresses";
import { FAMILY_NAMES, type Shape, VARIANTS, variantOf } from "./slots.ts";
import { encodeTemplate, generateTemplate, render } from "./template.ts";
import {
  applies,
  base58,
  type Decimals,
  type Hint,
  type Params,
  poolHint,
  type PoolPin,
  type Request,
  slotValues,
} from "./values.ts";

// The Guard program (Anchor.toml). PDAs below are derived under it.
export const GUARD_PROGRAM_ID = "GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg";

// xorshift64*, so the vectors do not depend on Math.random.
function rng(seed: bigint) {
  let x = seed;
  const M = (1n << 64n) - 1n;
  const next = () => {
    x ^= x >> 12n;
    x ^= (x << 25n) & M;
    x ^= x >> 27n;
    return (x * 2685821657736338717n) & M;
  };
  return {
    u64: next,
    int: (lo: number, hi: number) => lo + Number(next() % BigInt(hi - lo + 1)),
    pick: <T>(a: readonly T[]) => a[Number(next() % BigInt(a.length))],
  };
}

export interface Vector {
  name: string;
  shape: Shape;
  family: number;
  variant: number;
  request: { inMint: string; outMint: string; inAmount: string; minOut: string };
  decimals: Decimals;
  params: Params;
  hint: Hint | null;
  // Every template that applies to this request with this hint, by name (selection parity).
  applies: Shape[];
  slots: Record<string, string>;
  canonical: string;
  sourceId: string;
}

const u16le = (n: number) => Uint8Array.of(n & 0xff, n >> 8);
const u32le = (n: number) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24);
const u64le = (n: bigint) => {
  const b = new Uint8Array(8);
  for (let i = 0; i < 8; i++) b[i] = Number((n >> BigInt(8 * i)) & 0xffn);
  return b;
};
const text = (s: string) => new TextEncoder().encode(s);

async function pda(seeds: Uint8Array[]): Promise<{ address: string; bump: number }> {
  const [address, bump] = await getProgramDerivedAddress({ programAddress: GUARD_PROGRAM_ID as Address, seeds });
  return { address, bump };
}

export async function makeVectors() {
  const r = rng(0x9e3779b97f4a7c15n);
  // Real mints plus random keys; leading zero bytes give the short base58 forms.
  const key = (): string => {
    const b = new Uint8Array(32);
    const zeros = r.int(0, 3) === 0 ? r.int(1, 3) : 0;
    for (let i = zeros; i < 32; i++) b[i] = Number(r.u64() & 0xffn);
    return base58(b);
  };
  const real = [
    "So11111111111111111111111111111111111111112",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    "7u5N2a6aRjL3EpmvFp5LL7dNBHqeC6EAhZ6MMsUspump",
    "11111111111111111111111111111111", // all-zero key: the shortest base58 form
  ];
  const mint = () => (r.int(0, 2) === 0 ? r.pick(real) : key());
  const amount = (): bigint => {
    const k = r.int(0, 5);
    if (k === 0) return (1n << 64n) - 1n;
    if (k === 1) return 1n;
    return (r.u64() % 10n ** BigInt(r.int(1, 19))) + 1n;
  };
  const u32 = () => r.pick([0, 1, 10, 150, 0xffffffff, r.int(0, 0xffffffff)]);
  const params = (): Params => [
    r.pick([0, 1, 150, 9999, r.int(0, 9999)]),
    ...Array.from({ length: 7 }, u32),
  ];
  const decimals = (): Decimals => ({ in: r.pick([0, 5, 6, 8, 9, r.int(0, 9)]), out: r.pick([0, 5, 6, 8, 9, r.int(0, 9)]) });

  const templates = VARIANTS.map((v) => {
    const body = encodeTemplate(generateTemplate(v.name));
    return {
      name: v.name,
      family: v.family,
      familyName: FAMILY_NAMES[v.family],
      variant: v.variant,
      hintSide: v.hintSide,
      otherRel: v.otherRel,
      bodyHex: bytesToHex(body),
      keccak: "0x" + bytesToHex(keccak_256(body)),
    };
  });

  const cases: Vector[] = [];
  for (const v of VARIANTS) {
    const shape = v.name;
    for (let i = 0; i < 12; i++) {
      let req: Request;
      let hint: Hint | undefined;
      const a = mint();
      let b = mint();
      while (b === a) b = key();
      if (shape === "agg") {
        req = { inMint: a, outMint: b, inAmount: amount(), minOut: amount() };
        // An unrelated hint must not change an unhinted template's render.
        if (r.int(0, 2) === 0) hint = poolHint({ unlisted: a, pool: key(), base: a, quote: key() });
      } else {
        const x = a;
        const q = b;
        let y = q;
        if (shape.endsWith("_y")) {
          y = key();
        }
        const xBase = r.int(0, 1) === 0;
        const pin: PoolPin = { unlisted: x, pool: key(), base: xBase ? x : q, quote: xBase ? q : x };
        hint = poolHint(pin);
        const xIn = shape.startsWith("pool_xin");
        req = { inMint: xIn ? x : y, outMint: xIn ? y : x, inAmount: amount(), minOut: amount() };
      }
      const t = generateTemplate(shape);
      const d = decimals();
      const p = params();
      const slots = slotValues(t, req, d, p, hint);
      const canonical = render(t, slots);
      cases.push({
        name: `${shape}-${i}`,
        shape,
        family: v.family,
        variant: v.variant,
        request: { inMint: req.inMint, outMint: req.outMint, inAmount: req.inAmount.toString(), minOut: req.minOut.toString() },
        decimals: d,
        params: p,
        hint: hint ?? null,
        applies: VARIANTS.filter((w) => applies(w, req, hint)).map((w) => w.name),
        slots: Object.fromEntries(Object.entries(slots).sort(([x], [y]) => x.localeCompare(y))),
        canonical,
        sourceId: "0x" + bytesToHex(keccak_256(text(canonical))),
      });
    }
  }

  // PDAs: seeds as spec v0.2 §9.1 lays them out, little-endian integers.
  const addr = (s: string) => new Uint8Array(getAddressEncoder().encode(s as Address));
  const owner = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const pdas: { kind: string; args: Record<string, string | number>; address: string; bump: number }[] = [];
  pdas.push({ kind: "config", args: {}, ...(await pda([text("config")])) });
  for (const v of VARIANTS) {
    for (const version of [1, 0xffffffff]) {
      const args = { family: v.family, version, variant: v.variant };
      pdas.push({ kind: "template", args, ...(await pda([text("template"), u16le(v.family), u32le(version), Uint8Array.of(v.variant)])) });
    }
  }
  for (const m of real) {
    for (const family of [1, 2, 0xffff]) {
      pdas.push({ kind: "hint", args: { family, mint: m }, ...(await pda([text("hint"), u16le(family), addr(m)])) });
    }
    pdas.push({ kind: "alias", args: { mint: m }, ...(await pda([text("alias"), addr(m)])) });
  }
  for (const id of [0n, 1n, (1n << 64n) - 1n]) {
    const policy = await pda([text("policy"), addr(owner), u64le(id)]);
    pdas.push({ kind: "policy", args: { owner, id: id.toString() }, ...policy });
    pdas.push({ kind: "vault", args: { policy: policy.address }, ...(await pda([text("vault"), addr(policy.address)])) });
  }

  return {
    comment: "Generated by packages/template (pnpm vectors). Template format v2. Do not edit.",
    programId: GUARD_PROGRAM_ID,
    templates,
    cases,
    pdas,
  };
}

export { variantOf };
