// A Template is a shape's canonical source split at its slots. Rendering is concatenation, so the
// program, the gateway and the agent SDK only need to format slot values, never canonicalize JSON.
//
// Account bytes (the on-chain Template's `body`, little-endian):
//   "MGT1" | u8 shape | u16 part count | parts
//   part: u8 0, u16 length, literal bytes   |   u8 1, u8 slot id

import { canonicalize, deriveSourceIdHex } from "@molpha/sdk/core";
import { buildSource } from "./source.ts";
import { type Shape, shapeId, SHAPES, type Slot } from "./slots.ts";

export type Part = { lit: string } | { slot: number };
export interface Template {
  shape: Shape;
  parts: Part[];
}

const SENTINEL = /~@(\d+)@~/g;
const sentinel = (s: Slot) => `~@${s}@~`;

export function generateTemplate(shape: Shape): Template {
  const text = canonicalize(buildSource(shape, sentinel));
  if (/[^\x20-\x7e]/.test(text)) throw new Error("template is not printable ASCII");
  const parts: Part[] = [];
  let last = 0;
  for (const m of text.matchAll(SENTINEL)) {
    if (m.index! > last) parts.push({ lit: text.slice(last, m.index) });
    parts.push({ slot: Number(m[1]) });
    last = m.index! + m[0].length;
  }
  if (last < text.length) parts.push({ lit: text.slice(last) });
  return { shape, parts };
}

export function render(t: Template, values: Record<number, string>): string {
  return t.parts
    .map((p) => {
      if ("lit" in p) return p.lit;
      const v = values[p.slot];
      if (v === undefined) throw new Error(`no value for slot ${p.slot}`);
      return v;
    })
    .join("");
}

const MAGIC = [0x4d, 0x47, 0x54, 0x31]; // "MGT1"

export function encodeTemplate(t: Template): Uint8Array {
  const out: number[] = [...MAGIC, shapeId(t.shape), t.parts.length & 0xff, t.parts.length >> 8];
  for (const p of t.parts) {
    if ("lit" in p) {
      const b = new TextEncoder().encode(p.lit);
      if (b.length > 0xffff) throw new Error("literal too long");
      out.push(0, b.length & 0xff, b.length >> 8, ...b);
    } else {
      out.push(1, p.slot);
    }
  }
  return Uint8Array.from(out);
}

export function decodeTemplate(b: Uint8Array): Template {
  if (MAGIC.some((m, i) => b[i] !== m)) throw new Error("not a Guard template");
  const shape = SHAPES[b[4]];
  if (!shape) throw new Error("unknown shape");
  const n = b[5] | (b[6] << 8);
  const parts: Part[] = [];
  let i = 7;
  for (let k = 0; k < n; k++) {
    if (b[i] === 0) {
      const len = b[i + 1] | (b[i + 2] << 8);
      parts.push({ lit: new TextDecoder().decode(b.subarray(i + 3, i + 3 + len)) });
      i += 3 + len;
    } else if (b[i] === 1) {
      parts.push({ slot: b[i + 1] });
      i += 2;
    } else throw new Error("bad part tag");
  }
  if (i !== b.length) throw new Error("trailing bytes");
  return { shape, parts };
}

// sourceIdHex is the SDK's id of a rendered source (it parses and re-canonicalizes it, so it also
// rejects a render the node would not accept).
export function sourceIdHex(rendered: string): string {
  return deriveSourceIdHex(rendered);
}
