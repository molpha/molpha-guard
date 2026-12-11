// Turns a swap request, a policy entry's params, the mints' decimals and the curated hint into slot
// text. The Go renderer (go/guardcheck) and the Rust renderer (programs/molpha_guard) implement the
// same rules; the shared vectors in vectors/render.json hold them to it.

import { Family, HintSide, OtherRel, SlotType } from "./slots.ts";
import type { Template } from "./template.ts";

export interface Request {
  inMint: string; // base58, as rendered (a devnet test mint is replaced by its alias first)
  outMint: string;
  inAmount: bigint; // u64 base units
  minOut: bigint; // u64 base units
}

export interface Decimals {
  in: number; // u8, at most MAX_DECIMALS
  out: number;
}

// A policy entry's params: eight u32. p0 max_deviation_bps (< 10000), p1 max_trade_usd,
// p2 max_ref_age_s are common to every family; p3..p7 are the family's own.
export type Params = number[];

// A curated hint for one (family, mint): the venue facts a family's hinted variants read.
export interface Hint {
  subject: string; // the mint the hint is for
  counter: string; // the mint the subject is quoted against
  keys: string[]; // 4 base58 keys; unused ones are ZERO_KEY
  texts: string[]; // 2 short identifiers; unused ones are ""
}

export const ZERO_KEY = "11111111111111111111111111111111";

// Decided 2 Dec (FINDINGS §11-13), laid out per spec v0.2 §7.
export const DEFAULT_PARAMS: Record<number, Params> = {
  [Family.CgAggregate]: [150, 1000, 60, 1_000_000, 10, 0, 0, 0], // p3 min_volume_usd, p4 max_size_bps_volume
  [Family.CgPool]: [150, 1000, 60, 50_000, 200, 10, 0, 0], // p3 min_reserve_usd, p4 max_size_bps_reserve, p5 min_tx_1h
};

// A curator's pool pin for an unlisted mint (v1's PoolPin), as a cg.pool hint: keys [pool, base,
// quote], texts [the pool field that prices the unlisted mint in the counter], counter = the other
// token of the pool.
export interface PoolPin {
  unlisted: string;
  pool: string;
  base: string;
  quote: string;
}
export function poolHint(pin: PoolPin): Hint {
  if (pin.base === pin.quote || (pin.unlisted !== pin.base && pin.unlisted !== pin.quote)) {
    throw new Error("pin: the unlisted mint must be exactly one of the pool's base and quote");
  }
  const xBase = pin.unlisted === pin.base;
  return {
    subject: pin.unlisted,
    counter: xBase ? pin.quote : pin.base,
    keys: [pin.pool, pin.base, pin.quote, ZERO_KEY],
    texts: [xBase ? "quote_token_price_base_token" : "base_token_price_quote_token", ""],
  };
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
export function base58Decode32(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const d = B58.indexOf(c);
    if (d < 0) throw new Error(`not base58: ${s}`);
    n = n * 58n + BigInt(d);
  }
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0 && n > 0n; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  if (n > 0n || base58(out) !== s) throw new Error(`not a 32-byte base58 key: ${s}`);
  return out;
}

const U64_MAX = (1n << 64n) - 1n;

// The sources' scale budget (see source.ts) assumes mints with at most 9 decimals. The program
// refuses a swap with a mint above it.
export const MAX_DECIMALS = 9;

// Hint texts go inside JSON strings and regexes, so they are plain identifiers.
const HINT_TEXT = /^[A-Za-z0-9_]{0,32}$/;

// dec writes n * 10^-d as a canonical `dec` constant: no trailing fractional zeros, no "-0", and
// "0." before a fraction.
export function dec(n: bigint, d: number): string {
  if (n < 0n) throw new Error("dec: negative");
  let s = n.toString();
  if (d <= 0) return s;
  while (s.length <= d) s = "0" + s;
  const whole = s.slice(0, s.length - d);
  const frac = s.slice(s.length - d).replace(/0+$/, "");
  return frac === "" ? whole : `${whole}.${frac}`;
}

export function validateParams(p: Params) {
  if (p.length !== 8) throw new Error("params must be 8 values");
  for (const [i, v] of p.entries()) {
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new Error(`p${i} must be a u32`);
  }
  if (p[0] >= 10000) throw new Error("p0 (max_deviation_bps) must be below 10000");
}

export function validateHint(h: Hint) {
  if (h.keys.length !== 4 || h.texts.length !== 2) throw new Error("hint needs 4 keys and 2 texts");
  for (const k of [h.subject, h.counter, ...h.keys]) base58Decode32(k);
  for (const t of h.texts) if (!HINT_TEXT.test(t)) throw new Error(`hint text must match ${HINT_TEXT}`);
}

// applies is a template's applicability rule for a request and the hint the caller found (if any).
export function applies(t: Pick<Template, "hintSide" | "otherRel">, req: Request, hint?: Hint): boolean {
  if (req.inMint === req.outMint) return false;
  if (t.hintSide === HintSide.None) return true;
  if (!hint) return false;
  const [hinted, other] = t.hintSide === HintSide.In ? [req.inMint, req.outMint] : [req.outMint, req.inMint];
  if (hint.subject !== hinted) return false;
  if (t.otherRel === OtherRel.IsCounter) return other === hint.counter;
  if (t.otherRel === OtherRel.NotCounter) return other !== hint.counter;
  return true;
}

// slotValues formats every slot the template uses, keyed "type.arg".
export function slotValues(t: Template, req: Request, d: Decimals, p: Params, hint?: Hint): Record<string, string> {
  validateParams(p);
  for (const [k, v] of [["inAmount", req.inAmount], ["minOut", req.minOut]] as const) {
    if (v < 0n || v > U64_MAX) throw new Error(`${k} must be a u64`);
  }
  for (const [k, x] of [["in", d.in], ["out", d.out]] as const) {
    if (!Number.isInteger(x) || x < 0 || x > MAX_DECIMALS) throw new Error(`decimals.${k} must be 0..${MAX_DECIMALS}`);
  }
  base58Decode32(req.inMint);
  base58Decode32(req.outMint);
  if (hint) validateHint(hint);
  if (!applies(t, req, hint)) throw new Error("the template does not apply to this request and hint");

  const other = t.hintSide === HintSide.In ? req.outMint : req.inMint;
  const amountMul = [1n, 10000n, BigInt(10000 - p[0])];
  const minOutMul = [1n, 10000n];
  const out: Record<string, string> = {};
  for (const part of t.parts) {
    if ("lit" in part) continue;
    const { type, arg } = part.slot;
    let v: string;
    switch (type) {
      case SlotType.MintIn: v = req.inMint; break;
      case SlotType.MintOut: v = req.outMint; break;
      case SlotType.MintOther: v = other; break;
      case SlotType.HintCounter: v = hint!.counter; break;
      case SlotType.HintKey: v = hint!.keys[arg]; break;
      case SlotType.HintText: v = hint!.texts[arg]; break;
      case SlotType.AmountIn: v = dec(req.inAmount * amountMul[arg], d.in); break;
      case SlotType.MinOut: v = dec(req.minOut * minOutMul[arg], d.out); break;
      case SlotType.Param: v = dec(BigInt(p[arg >> 4]), arg & 0xf); break;
      default: throw new Error(`unknown slot type ${type}`);
    }
    out[`${type}.${arg}`] = v;
  }
  return out;
}
