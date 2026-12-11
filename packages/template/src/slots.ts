// Template format v2 (spec v0.2 §8). A slot is a typed hole in a check source: what goes in it comes
// from the swap request, the policy entry's params, or the curated hint, never from a provider name.
// Type ids are part of the on-chain Template account format: never renumber one, only add, and add
// it to the Go and Rust renderers and the vectors together.

export const SlotType = {
  MintIn: 1, // base58 of the request's in mint (after a devnet alias)
  MintOut: 2, // base58 of the out mint
  MintOther: 3, // base58 of the side that is not the hinted mint
  HintCounter: 4, // base58 of hint.counter
  HintKey: 5, // arg i (0..3): base58 of hint.keys[i]
  HintText: 6, // arg i (0..1): hint.texts[i]
  AmountIn: 7, // arg m: in_amount / 10^dec × {1, 10^4, 10^4 − p0}[m]
  MinOut: 8, // arg m: min_out / 10^dec × {1, 10^4}[m]
  Param: 9, // arg index << 4 | scale: params[index] / 10^scale
} as const;
export type SlotType = (typeof SlotType)[keyof typeof SlotType];

export interface SlotRef {
  type: SlotType;
  arg: number;
}
export const slotKey = (s: SlotRef): string => `${s.type}.${s.arg}`;
export const param = (index: number, scale = 0): SlotRef => ({ type: SlotType.Param, arg: (index << 4) | scale });

// Applicability (the Template header). hintSide: which request mint the hint is for (0 = no hint).
// otherRel: how the other mint relates to hint.counter.
export const HintSide = { None: 0, In: 1, Out: 2 } as const;
export const OtherRel = { Any: 0, IsCounter: 1, NotCounter: 2 } as const;

// Check families. A family is a way of checking a price; its variants are templates that apply to
// different requests (which side is hinted, whether the other side is the hint's counter).
export const Family = { CgAggregate: 1, CgPool: 2 } as const;
export const FAMILY_NAMES: Record<number, string> = { 1: "cg.aggregate", 2: "cg.pool" };

// The variants this package builds. `shape` names the expression tree in source.ts.
export const VARIANTS = [
  { name: "agg", family: Family.CgAggregate, variant: 0, hintSide: HintSide.None, otherRel: OtherRel.Any },
  { name: "pool_xin_yq", family: Family.CgPool, variant: 0, hintSide: HintSide.In, otherRel: OtherRel.IsCounter },
  { name: "pool_xin_y", family: Family.CgPool, variant: 1, hintSide: HintSide.In, otherRel: OtherRel.NotCounter },
  { name: "pool_xout_yq", family: Family.CgPool, variant: 2, hintSide: HintSide.Out, otherRel: OtherRel.IsCounter },
  { name: "pool_xout_y", family: Family.CgPool, variant: 3, hintSide: HintSide.Out, otherRel: OtherRel.NotCounter },
] as const;
export type Shape = (typeof VARIANTS)[number]["name"];
export type VariantInfo = (typeof VARIANTS)[number];
export const SHAPES: readonly Shape[] = VARIANTS.map((v) => v.name);
export const variantOf = (s: Shape): VariantInfo => VARIANTS.find((v) => v.name === s)!;

// Var names the values source.ts writes into a check source. Each binds to one v2 slot. The pool
// shapes' hint is laid out as keys [pool, base, quote], texts [ratio field], counter = the pool's
// listed token Q; X is the hinted (unlisted) mint and Y the swap's other side.
export const Var = {
  InMint: { type: SlotType.MintIn, arg: 0 },
  OutMint: { type: SlotType.MintOut, arg: 0 },
  QMint: { type: SlotType.HintCounter, arg: 0 },
  YMint: { type: SlotType.MintOther, arg: 0 },
  PoolAddr: { type: SlotType.HintKey, arg: 0 },
  BaseMint: { type: SlotType.HintKey, arg: 1 },
  QuoteMint: { type: SlotType.HintKey, arg: 2 },
  RatioField: { type: SlotType.HintText, arg: 0 },
  InTokens: { type: SlotType.AmountIn, arg: 0 },
  InTokens1e4: { type: SlotType.AmountIn, arg: 1 },
  InTokensK: { type: SlotType.AmountIn, arg: 2 },
  MinOutTokens1e4: { type: SlotType.MinOut, arg: 1 },
  MaxTradeUsd: param(1), // p1, common
  MaxAgeS: param(2), // p2, common
  MinVolumeUsd: param(3), // cg.aggregate p3
  MaxSizeBpsVolume: param(4), // cg.aggregate p4
  MinReserveUsd: param(3), // cg.pool p3
  MaxSizeReserveFrac: param(4, 4), // cg.pool p4 (bps of the reserve, as a fraction)
  MinTx1h: param(5), // cg.pool p5
} as const satisfies Record<string, SlotRef>;
export type Var = (typeof Var)[keyof typeof Var];
