// Turns a swap request, the policy and the mints' decimals into slot text. The Go renderer
// (go/guardcheck) and the Rust renderer (programs/guard) implement the same rules; the shared
// vectors in vectors/ hold them to it.

import { Slot, type Shape } from "./slots.ts";

export interface Request {
  inMint: string; // base58
  outMint: string;
  inAmount: bigint; // u64 base units
  minOut: bigint; // u64 base units
}

export interface Decimals {
  in: number; // u8
  out: number;
}

// Policy thresholds, with their on-chain widths.
export interface Policy {
  maxDeviationBps: number; // u16, < 10000
  maxTradeUsd: number; // u32
  maxRefAgeS: number; // u16
  minVolumeUsd: number; // u32, aggregate shape
  maxSizeBpsVolume: number; // u16, aggregate shape
  minReserveUsd: number; // u32, pool shapes
  maxSizeBpsReserve: number; // u16, pool shapes
  minTx1h: number; // u32, pool shapes
}

// Decided 2 Dec (FINDINGS §11-13).
export const DEFAULT_POLICY: Policy = {
  maxDeviationBps: 150,
  maxTradeUsd: 1000,
  maxRefAgeS: 60,
  minVolumeUsd: 1_000_000,
  maxSizeBpsVolume: 10,
  minReserveUsd: 50_000,
  maxSizeBpsReserve: 200,
  minTx1h: 10,
};

// A curator's pin for an unlisted mint: its pool and the pool's base and quote, one of which is it.
export interface PoolPin {
  unlisted: string;
  pool: string;
  base: string;
  quote: string;
}

const U64_MAX = (1n << 64n) - 1n;

// The sources' scale budget (see source.ts) assumes mints with at most 9 decimals. The program
// refuses a swap with a mint above it.
export const MAX_DECIMALS = 9;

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

function checkWidth(name: string, v: number, bits: number) {
  if (!Number.isInteger(v) || v < 0 || v >= 2 ** bits) throw new Error(`${name} must be a u${bits}`);
}

export function validatePolicy(p: Policy) {
  checkWidth("maxDeviationBps", p.maxDeviationBps, 16);
  if (p.maxDeviationBps >= 10000) throw new Error("maxDeviationBps must be below 10000");
  checkWidth("maxTradeUsd", p.maxTradeUsd, 32);
  checkWidth("maxRefAgeS", p.maxRefAgeS, 16);
  checkWidth("minVolumeUsd", p.minVolumeUsd, 32);
  checkWidth("maxSizeBpsVolume", p.maxSizeBpsVolume, 16);
  checkWidth("minReserveUsd", p.minReserveUsd, 32);
  checkWidth("maxSizeBpsReserve", p.maxSizeBpsReserve, 16);
  checkWidth("minTx1h", p.minTx1h, 32);
}

// shapeOf picks the shape for a request: agg unless one side has a pin. Two pinned sides, or a pin
// whose pool does not contain its mint, are refused.
export function shapeOf(req: Request, pin?: PoolPin): Shape {
  if (req.inMint === req.outMint) throw new Error("in and out mint are the same");
  if (!pin) return "agg";
  if (pin.base === pin.quote || (pin.unlisted !== pin.base && pin.unlisted !== pin.quote)) {
    throw new Error("pin: the unlisted mint must be exactly one of the pool's base and quote");
  }
  const q = pin.unlisted === pin.base ? pin.quote : pin.base;
  const xIn = req.inMint === pin.unlisted;
  if (!xIn && req.outMint !== pin.unlisted) throw new Error("pin does not belong to either mint");
  const y = xIn ? req.outMint : req.inMint;
  if (xIn) return y === q ? "pool_xin_yq" : "pool_xin_y";
  return y === q ? "pool_xout_yq" : "pool_xout_y";
}

export function slotValues(shape: Shape, req: Request, dec_: Decimals, p: Policy, pin?: PoolPin): Record<number, string> {
  validatePolicy(p);
  for (const [k, v] of [["inAmount", req.inAmount], ["minOut", req.minOut]] as const) {
    if (v < 0n || v > U64_MAX) throw new Error(`${k} must be a u64`);
  }
  for (const [k, d] of [["in", dec_.in], ["out", dec_.out]] as const) {
    if (!Number.isInteger(d) || d < 0 || d > MAX_DECIMALS) throw new Error(`decimals.${k} must be 0..${MAX_DECIMALS}`);
  }
  if (shapeOf(req, pin) !== shape) throw new Error(`request is shape ${shapeOf(req, pin)}, not ${shape}`);

  const v: Record<number, string> = {
    [Slot.InMint]: req.inMint,
    [Slot.OutMint]: req.outMint,
    [Slot.InTokens]: dec(req.inAmount, dec_.in),
    [Slot.InTokens1e4]: dec(req.inAmount * 10000n, dec_.in),
    [Slot.InTokensK]: dec(req.inAmount * BigInt(10000 - p.maxDeviationBps), dec_.in),
    [Slot.MinOutTokens1e4]: dec(req.minOut * 10000n, dec_.out),
    [Slot.MaxAgeS]: String(p.maxRefAgeS),
    [Slot.MinVolumeUsd]: String(p.minVolumeUsd),
    [Slot.MaxSizeBpsVolume]: String(p.maxSizeBpsVolume),
    [Slot.MaxTradeUsd]: String(p.maxTradeUsd),
    [Slot.MinReserveUsd]: String(p.minReserveUsd),
    [Slot.MaxSizeReserveFrac]: dec(BigInt(p.maxSizeBpsReserve), 4),
    [Slot.MinTx1h]: String(p.minTx1h),
  };
  if (shape !== "agg" && pin) {
    const q = pin.unlisted === pin.base ? pin.quote : pin.base;
    v[Slot.QMint] = q;
    v[Slot.YMint] = req.inMint === pin.unlisted ? req.outMint : req.inMint;
    v[Slot.PoolAddr] = pin.pool;
    v[Slot.BaseMint] = pin.base;
    v[Slot.QuoteMint] = pin.quote;
    v[Slot.RatioField] = pin.unlisted === pin.base ? "quote_token_price_base_token" : "base_token_price_quote_token";
  }
  return v;
}
