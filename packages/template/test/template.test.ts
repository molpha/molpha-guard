import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canonicalize, parseSource } from "@molpha/sdk/core";
import {
  applies,
  buildSource,
  dec,
  decodeTemplate,
  DEFAULT_PARAMS,
  encodeTemplate,
  Family,
  generateTemplate,
  type Hint,
  poolHint,
  render,
  SHAPES,
  SlotType,
  slotKey,
  slotValues,
  sourceIdHex,
  VARIANTS,
} from "../src/index.ts";
import { makeVectors, type Vector } from "../src/vectors.ts";

const read = (f: string) => JSON.parse(readFileSync(new URL(`../../../vectors/${f}`, import.meta.url), "utf8"));
const file = read("render.json");
const cases: Vector[] = file.cases;

test("vectors/render.json is current", async () => {
  assert.deepEqual(JSON.parse(JSON.stringify(await makeVectors())), file);
});

test("a render equals canonicalizing the source built with the same values", () => {
  // Proves the template split is exact: slot text placed by concatenation lands where the
  // canonical form would put it.
  for (const c of cases) {
    const direct = canonicalize(buildSource(c.shape, (s) => c.slots[slotKey(s)]));
    assert.equal(c.canonical, direct, c.name);
  }
});

test("the SDK parses every render, and its sourceId is keccak256 of the render", () => {
  for (const c of cases) {
    parseSource(c.canonical); // throws on anything the format refuses, limits included
    assert.equal(sourceIdHex(c.canonical), c.sourceId, c.name);
  }
});

// v2 changes the account format, not the sources: the same request renders the same bytes, so
// every v1 vector, translated to v2 inputs, must reproduce its v1 render and sourceId.
test("v2 renders every frozen v1 vector byte for byte", () => {
  const v1 = read("render.v1.json");
  for (const c of v1.cases) {
    const p = c.policy;
    const isAgg = c.shape === "agg";
    const params = isAgg
      ? [p.maxDeviationBps, p.maxTradeUsd, p.maxRefAgeS, p.minVolumeUsd, p.maxSizeBpsVolume, 0, 0, 0]
      : [p.maxDeviationBps, p.maxTradeUsd, p.maxRefAgeS, p.minReserveUsd, p.maxSizeBpsReserve, p.minTx1h, 0, 0];
    const req = { inMint: c.request.inMint, outMint: c.request.outMint, inAmount: BigInt(c.request.inAmount), minOut: BigInt(c.request.minOut) };
    const hint = c.pin ? poolHint(c.pin) : undefined;
    const t = generateTemplate(c.shape);
    const out = render(t, slotValues(t, req, c.decimals, params, hint));
    assert.equal(out, c.canonical, c.name);
    assert.equal("0x" + sourceIdHex(out).replace(/^0x/, ""), c.sourceId, c.name);
  }
});

test("template account bytes round-trip", () => {
  for (const s of SHAPES) {
    const t = generateTemplate(s);
    assert.deepEqual(decodeTemplate(encodeTemplate(t)), t);
  }
});

test("decodeTemplate refuses malformed bodies", () => {
  const good = encodeTemplate(generateTemplate("pool_xin_y"));
  assert.throws(() => decodeTemplate(good.subarray(0, good.length - 1)));
  assert.throws(() => decodeTemplate(Uint8Array.of(...good, 0)));
  const v1 = Uint8Array.from(good);
  v1[3] = 0x31; // "MGT1"
  assert.throws(() => decodeTemplate(v1));
  const unhinted = Uint8Array.from(good);
  unhinted[7] = 0; // hint_side none, yet hint slots and other_rel set
  assert.throws(() => decodeTemplate(unhinted));
  // A slot type nobody renders.
  assert.throws(() => encodeTemplate({ family: 1, variant: 0, hintSide: 0, otherRel: 0, parts: [{ slot: { type: 99 as SlotType, arg: 0 } }] }));
  assert.throws(() => encodeTemplate({ family: 1, variant: 0, hintSide: 0, otherRel: 0, parts: [{ slot: { type: SlotType.HintKey, arg: 4 } }] }));
});

test("dec", () => {
  assert.equal(dec(0n, 6), "0");
  assert.equal(dec(1n, 6), "0.000001");
  assert.equal(dec(1_500_000n, 6), "1.5");
  assert.equal(dec(2_000_000n, 6), "2");
  assert.equal(dec(123n, 0), "123");
  assert.equal(dec(200n, 4), "0.02");
  assert.equal(dec(10000n, 4), "1");
});

test("applicability picks the variant v1's shapeOf picked", () => {
  const X = "7u5N2a6aRjL3EpmvFp5LL7dNBHqeC6EAhZ6MMsUspump";
  const SOL = "So11111111111111111111111111111111111111112";
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const hint = poolHint({ unlisted: X, pool: "EvsNVnUzckXUndTwga3bDmKygQLbYDARAjHz6DikQp6b", base: X, quote: SOL });
  const r = (i: string, o: string) => ({ inMint: i, outMint: o, inAmount: 1n, minOut: 1n });
  const pool = (req: ReturnType<typeof r>, h?: Hint) => VARIANTS.filter((v) => v.family === Family.CgPool && applies(v, req, h)).map((v) => v.name);
  assert.deepEqual(pool(r(X, SOL), hint), ["pool_xin_yq"]);
  assert.deepEqual(pool(r(X, USDC), hint), ["pool_xin_y"]);
  assert.deepEqual(pool(r(SOL, X), hint), ["pool_xout_yq"]);
  assert.deepEqual(pool(r(USDC, X), hint), ["pool_xout_y"]);
  assert.deepEqual(pool(r(SOL, USDC), hint), []); // hint for neither mint
  assert.deepEqual(pool(r(X, SOL)), []); // no hint
  assert.equal(applies(VARIANTS[0], r(SOL, SOL)), false);
  assert.throws(() => poolHint({ unlisted: X, pool: SOL, base: SOL, quote: USDC })); // pool does not contain X
});

test("slotValues refuses out-of-range input", () => {
  const req = { inMint: "So11111111111111111111111111111111111111112", outMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", inAmount: 1n, minOut: 1n };
  const d = { in: 9, out: 6 };
  const agg = generateTemplate("agg");
  const P = DEFAULT_PARAMS[Family.CgAggregate];
  assert.throws(() => slotValues(agg, req, d, [10000, ...P.slice(1)]));
  assert.throws(() => slotValues(agg, req, d, [...P.slice(0, 7), 2 ** 32]));
  assert.throws(() => slotValues(agg, req, d, P.slice(0, 7)));
  assert.throws(() => slotValues(agg, { ...req, inAmount: 1n << 64n }, d, P));
  assert.throws(() => slotValues(agg, req, { in: 10, out: 6 }, P));
  assert.throws(() => slotValues(agg, { ...req, outMint: "not-base58!" }, d, P));
  assert.throws(() => slotValues(generateTemplate("pool_xin_yq"), req, d, P)); // no hint
  const hint = poolHint({ unlisted: req.inMint, pool: req.outMint, base: req.inMint, quote: req.outMint });
  assert.throws(() => slotValues(generateTemplate("pool_xin_yq"), req, d, P, { ...hint, texts: ['a"b', ""] }));
  assert.ok(render(agg, slotValues(agg, req, d, P)));
});
