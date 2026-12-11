// A Template is a check source split at its slots. Rendering is concatenation, so the program, the
// gateway and the agent SDK only need to format slot values, never canonicalize JSON.
//
// Account body (spec v0.2 §8.1, little-endian):
//   "MGT2" | u16 family | u8 variant | u8 hint_side | u8 other_rel | u16 part count | parts
//   part: u8 0, u16 length, literal bytes   |   u8 1, u8 slot type, u8 arg

import { canonicalize, deriveSourceIdHex } from "@molpha/sdk/core";
import { buildSource } from "./source.ts";
import { HintSide, OtherRel, type Shape, type SlotRef, SlotType, variantOf } from "./slots.ts";

export type Part = { lit: string } | { slot: SlotRef };
export interface Template {
  family: number;
  variant: number;
  hintSide: number;
  otherRel: number;
  parts: Part[];
}

const SENTINEL = /~@(\d+)\.(\d+)@~/g;
const sentinel = (s: SlotRef) => `~@${s.type}.${s.arg}@~`;

export function generateTemplate(shape: Shape): Template {
  const text = canonicalize(buildSource(shape, sentinel));
  if (/[^\x20-\x7e]/.test(text)) throw new Error("template is not printable ASCII");
  const parts: Part[] = [];
  let last = 0;
  for (const m of text.matchAll(SENTINEL)) {
    if (m.index! > last) parts.push({ lit: text.slice(last, m.index) });
    parts.push({ slot: { type: Number(m[1]) as SlotType, arg: Number(m[2]) } });
    last = m.index! + m[0].length;
  }
  if (last < text.length) parts.push({ lit: text.slice(last) });
  const v = variantOf(shape);
  const t: Template = { family: v.family, variant: v.variant, hintSide: v.hintSide, otherRel: v.otherRel, parts };
  validateTemplate(t);
  return t;
}

const HINTED = new Set<number>([SlotType.MintOther, SlotType.HintCounter, SlotType.HintKey, SlotType.HintText]);
const MAX_ARG: Record<number, number> = {
  [SlotType.MintIn]: 0,
  [SlotType.MintOut]: 0,
  [SlotType.MintOther]: 0,
  [SlotType.HintCounter]: 0,
  [SlotType.HintKey]: 3,
  [SlotType.HintText]: 1,
  [SlotType.AmountIn]: 2,
  [SlotType.MinOut]: 1,
  [SlotType.Param]: 0x7f, // index 0..7, scale 0..15
};

// validateTemplate is the rule every renderer applies to a body before using it: known slot types and
// args, hint slots only in a hinted template, and an applicability pair that means something.
export function validateTemplate(t: Template) {
  if (t.family < 1 || t.family > 0xffff) throw new Error("family must be 1..65535");
  if (t.variant < 0 || t.variant > 0xff) throw new Error("variant must be a u8");
  const sides: number[] = Object.values(HintSide);
  const rels: number[] = Object.values(OtherRel);
  if (!sides.includes(t.hintSide) || !rels.includes(t.otherRel)) throw new Error("unknown applicability");
  if (t.hintSide === HintSide.None && t.otherRel !== OtherRel.Any) throw new Error("other_rel needs a hint");
  for (const p of t.parts) {
    if ("lit" in p) continue;
    const max = MAX_ARG[p.slot.type];
    if (max === undefined || p.slot.arg < 0 || p.slot.arg > max) throw new Error(`bad slot ${p.slot.type}.${p.slot.arg}`);
    if (HINTED.has(p.slot.type) && t.hintSide === HintSide.None) throw new Error("hint slot in an unhinted template");
  }
}

export function render(t: Template, values: Record<string, string>): string {
  return t.parts
    .map((p) => {
      if ("lit" in p) return p.lit;
      const v = values[`${p.slot.type}.${p.slot.arg}`];
      if (v === undefined) throw new Error(`no value for slot ${p.slot.type}.${p.slot.arg}`);
      return v;
    })
    .join("");
}

const MAGIC = [0x4d, 0x47, 0x54, 0x32]; // "MGT2"

export function encodeTemplate(t: Template): Uint8Array {
  validateTemplate(t);
  const n = t.parts.length;
  const out: number[] = [...MAGIC, t.family & 0xff, t.family >> 8, t.variant, t.hintSide, t.otherRel, n & 0xff, n >> 8];
  for (const p of t.parts) {
    if ("lit" in p) {
      const b = new TextEncoder().encode(p.lit);
      if (b.length > 0xffff) throw new Error("literal too long");
      out.push(0, b.length & 0xff, b.length >> 8, ...b);
    } else {
      out.push(1, p.slot.type, p.slot.arg);
    }
  }
  return Uint8Array.from(out);
}

export function decodeTemplate(b: Uint8Array): Template {
  if (b.length < 11 || MAGIC.some((m, i) => b[i] !== m)) throw new Error("not a v2 Guard template");
  const t: Template = { family: b[4] | (b[5] << 8), variant: b[6], hintSide: b[7], otherRel: b[8], parts: [] };
  const n = b[9] | (b[10] << 8);
  let i = 11;
  for (let k = 0; k < n; k++) {
    if (b[i] === 0 && i + 3 <= b.length) {
      const len = b[i + 1] | (b[i + 2] << 8);
      if (i + 3 + len > b.length) throw new Error("truncated");
      t.parts.push({ lit: new TextDecoder().decode(b.subarray(i + 3, i + 3 + len)) });
      i += 3 + len;
    } else if (b[i] === 1 && i + 3 <= b.length) {
      t.parts.push({ slot: { type: b[i + 1] as SlotType, arg: b[i + 2] } });
      i += 3;
    } else throw new Error("bad or truncated part");
  }
  if (i !== b.length) throw new Error("trailing bytes");
  validateTemplate(t);
  return t;
}

// sourceIdHex is the SDK's id of a rendered source (it parses and re-canonicalizes it, so it also
// rejects a render the node would not accept).
export function sourceIdHex(rendered: string): string {
  return deriveSourceIdHex(rendered);
}
