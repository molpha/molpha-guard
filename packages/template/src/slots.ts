// Slots are the request- and policy-dependent pieces of a check source. Their numeric ids are part
// of the on-chain Template account format: never renumber one, only add.

export const Slot = {
  InMint: 1, // base58
  OutMint: 2,
  QMint: 3, // pool shapes: the pinned pool's listed token
  YMint: 4, // pool shapes: the swap's listed side
  PoolAddr: 5,
  BaseMint: 6, // pool's base token, as pinned
  QuoteMint: 7, // pool's quote token, as pinned
  RatioField: 8, // "quote_token_price_base_token" if X is the pool's base, else "base_token_price_quote_token"
  InTokens: 9, // dec(in_amount, in_decimals)
  InTokens1e4: 10, // dec(in_amount * 1e4, in_decimals)
  InTokensK: 11, // dec(in_amount * (1e4 - max_deviation_bps), in_decimals)
  MinOutTokens1e4: 12, // dec(min_out * 1e4, out_decimals)
  MaxAgeS: 13, // integer
  MinVolumeUsd: 14, // integer
  MaxSizeBpsVolume: 15, // integer
  MaxTradeUsd: 16, // integer
  MinReserveUsd: 17, // integer
  MaxSizeReserveFrac: 18, // dec(max_size_bps_reserve, 4)
  MinTx1h: 19, // integer
} as const;
export type Slot = (typeof Slot)[keyof typeof Slot];

export const SLOT_NAMES: Record<Slot, string> = Object.fromEntries(
  Object.entries(Slot).map(([k, v]) => [v, k]),
) as Record<Slot, string>;

// Shapes, by id. agg: both mints listed. pool_*: one mint X is unlisted and has a pinned pool against
// listed Q; xin/xout says whether X is sold or bought; yq means the swap's other mint Y is Q itself.
export const SHAPES = ["agg", "pool_xin_yq", "pool_xin_y", "pool_xout_yq", "pool_xout_y"] as const;
export type Shape = (typeof SHAPES)[number];
export const shapeId = (s: Shape): number => SHAPES.indexOf(s);
