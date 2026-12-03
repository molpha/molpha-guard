import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canonicalize, parseSource } from "@molpha/sdk/core";
import {
  buildSource,
  dec,
  decodeTemplate,
  DEFAULT_POLICY,
  encodeTemplate,
  generateTemplate,
  render,
  SHAPES,
  shapeOf,
  slotValues,
  sourceIdHex,
} from "../src/index.ts";
import { makeVectors, type Vector } from "../src/vectors.ts";

const file = JSON.parse(readFileSync(new URL("../../../vectors/render.json", import.meta.url), "utf8"));
const cases: Vector[] = file.cases;

test("vectors/render.json is current", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(makeVectors())), file);
});

test("a render equals canonicalizing the source built with the same values", () => {
  // Proves the template split is exact: slot text placed by concatenation lands where the
  // canonical form would put it.
  for (const c of cases) {
    const direct = canonicalize(buildSource(c.shape, (s) => c.slots[s]));
    assert.equal(c.canonical, direct, c.name);
  }
});

test("the SDK parses every render, and its sourceId is keccak256 of the render", () => {
  for (const c of cases) {
    parseSource(c.canonical); // throws on anything the format refuses, limits included
    assert.equal(sourceIdHex(c.canonical), c.sourceId, c.name);
  }
});

test("template account bytes round-trip", () => {
  for (const s of SHAPES) {
    const t = generateTemplate(s);
    assert.deepEqual(decodeTemplate(encodeTemplate(t)), t);
  }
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

test("shapeOf", () => {
  const X = "7u5N2a6aRjL3EpmvFp5LL7dNBHqeC6EAhZ6MMsUspump";
  const SOL = "So11111111111111111111111111111111111111112";
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const pin = { unlisted: X, pool: "EvsNVnUzckXUndTwga3bDmKygQLbYDARAjHz6DikQp6b", base: X, quote: SOL };
  const r = (i: string, o: string) => ({ inMint: i, outMint: o, inAmount: 1n, minOut: 1n });
  assert.equal(shapeOf(r(SOL, USDC)), "agg");
  assert.equal(shapeOf(r(X, SOL), pin), "pool_xin_yq");
  assert.equal(shapeOf(r(X, USDC), pin), "pool_xin_y");
  assert.equal(shapeOf(r(SOL, X), pin), "pool_xout_yq");
  assert.equal(shapeOf(r(USDC, X), pin), "pool_xout_y");
  assert.throws(() => shapeOf(r(SOL, SOL)));
  assert.throws(() => shapeOf(r(SOL, USDC), pin)); // pin for neither mint
  assert.throws(() => shapeOf(r(X, SOL), { ...pin, base: SOL })); // pool does not contain X
});

test("slotValues refuses out-of-range input", () => {
  const req = { inMint: "So11111111111111111111111111111111111111112", outMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", inAmount: 1n, minOut: 1n };
  const d = { in: 9, out: 6 };
  assert.throws(() => slotValues("agg", req, d, { ...DEFAULT_POLICY, maxDeviationBps: 10000 }));
  assert.throws(() => slotValues("agg", { ...req, inAmount: 1n << 64n }, d, DEFAULT_POLICY));
  assert.throws(() => slotValues("agg", req, { in: 10, out: 6 }, DEFAULT_POLICY));
  assert.throws(() => slotValues("pool_xin_yq", req, d, DEFAULT_POLICY));
  assert.ok(render(generateTemplate("agg"), slotValues("agg", req, d, DEFAULT_POLICY)));
});
