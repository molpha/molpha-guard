// The Guard check source, built once per shape. buildSource takes a lookup for every slot, so the
// same code builds the template (slots as sentinels) and, in tests, a source with real values.
//
// The expression trees match the day-1 harness (molpha-guard/day1/harness/agg.go and pool.go) node
// for node; the harness's -vectors mode checks that.
//
// Scale. The node's decimals carry at most 36 fractional digits, and a product's scale is the sum of
// its operands'. Every market value is therefore rescaled once where it is used: aggregate prices to
// PRICE_SCALE_AGG, pool-shape prices to PRICE_SCALE_POOL and the pool ratio to RATIO_SCALE. With mint
// decimals at most MAX_DECIMALS (9), the largest product, decimals + price + ratio, is 9 + 15 + 12 = 36.
// Each rescale rounds against a pass: a value on the "trade is worth" side rounds up, a value on the
// "agent receives" side rounds down.

import { Slot, type Shape } from "./slots.ts";

type Obj = Record<string, unknown>;
export type SlotText = (s: Slot) => string;

const CG = "https://pro-api.coingecko.com";
const HEADERS = { accept: "application/json", "x-cg-pro-api-key": "{{secret.CG_KEY}}" };

const ref = (r: string): Obj => ({ ref: r });
const cnst = (c: string): Obj => ({ const: c });
const op = (o: string, ...args: Obj[]): Obj => ({ op: o, args });
const num = (e: Obj): Obj => ({ op: "num", args: [e], mode: "dec" });

export const PRICE_SCALE_AGG = "18";
export const PRICE_SCALE_POOL = "15";
export const RATIO_SCALE = "12";
const rescale = (e: Obj, scale: string, round: "up" | "down"): Obj => ({ op: "rescale", args: [e], round, scale });

const outcome = (stale: Obj, thin: Obj, big: Obj, unfair: Obj): Obj =>
  op("if", stale, cnst("5"), op("if", thin, cnst("3"), op("if", big, cnst("4"), op("if", unfair, cnst("2"), cnst("1")))));

// Aggregate-first: /simple/token_price for both mints, read as JSON numbers.
function aggSource(v: SlotText): Obj {
  const f = (mint: Slot, key: string): Obj => ({ path: `$['${v(mint)}'].${key}` });
  // pin sits on the "trade is worth" side of every rule, pout only on the "agent receives" side.
  const pin = rescale(ref("cg.pin"), PRICE_SCALE_AGG, "up");
  const pout = rescale(ref("cg.pout"), PRICE_SCALE_AGG, "down");
  const minV = (): Obj => op("min", ref("cg.vin"), ref("cg.vout"));
  const stale = op("lt", op("add", op("min", ref("cg.tin"), ref("cg.tout")), cnst(v(Slot.MaxAgeS))), ref("$ts"));
  const thin = op("lt", minV(), cnst(v(Slot.MinVolumeUsd)));
  const big = op(
    "or",
    op("gt", op("mul", cnst(v(Slot.InTokens)), pin), cnst(v(Slot.MaxTradeUsd))),
    op("gt", op("mul", cnst(v(Slot.InTokens1e4)), pin), op("mul", cnst(v(Slot.MaxSizeBpsVolume)), minV())),
  );
  const unfair = op("lt", op("mul", cnst(v(Slot.MinOutTokens1e4)), pout), op("mul", cnst(v(Slot.InTokensK)), pin));
  return {
    v: "1",
    inputs: {
      cg: {
        kind: "http",
        read: {
          method: "GET",
          url: `${CG}/api/v3/simple/token_price/solana?contract_addresses=${v(Slot.InMint)},${v(Slot.OutMint)}&vs_currencies=usd&include_last_updated_at=true&include_24hr_vol=true&precision=full`,
          headers: HEADERS,
          body: null,
        },
        decode: {
          format: "json",
          fields: {
            pin: f(Slot.InMint, "usd"),
            pout: f(Slot.OutMint, "usd"),
            vin: f(Slot.InMint, "usd_24h_vol"),
            vout: f(Slot.OutMint, "usd_24h_vol"),
            tin: f(Slot.InMint, "last_updated_at"),
            tout: f(Slot.OutMint, "last_updated_at"),
          },
        },
      },
    },
    transform: outcome(stale, thin, big, unfair),
    assert: [op("gt", ref("cg.pin"), cnst("0")), op("gt", ref("cg.pout"), cnst("0"))],
    output: { type: "uint256", decimals: "0" },
    aggregation: null,
  };
}

// Pinned pool: the unlisted token X's pool against listed Q, plus the aggregate for Q and Y (the
// listed side of the swap). r = units of X per one Q; every rule multiplies by r, never divides.
function poolSource(shape: Shape, v: SlotText): Obj {
  const xIn = shape === "pool_xin_yq" || shape === "pool_xin_y";
  const yIsQ = shape === "pool_xin_yq" || shape === "pool_xout_yq";

  const aggFields: Obj = {
    pq: { path: `$['${v(Slot.QMint)}'].usd` },
    tq: { path: `$['${v(Slot.QMint)}'].last_updated_at` },
  };
  // Rounding against a pass. X sold: pQ values what is sold (up), pY and r what is bought (down).
  // X bought: pY and r value what is sold (up), pQ what is bought (down).
  const up = (e: Obj, s: string): Obj => rescale(e, s, "up");
  const down = (e: Obj, s: string): Obj => rescale(e, s, "down");
  const pqRaw = ref("cg.pq");
  let pyRaw = ref("cg.pq");
  let tMin = ref("cg.tq");
  const asserts: Obj[] = [op("gt", pqRaw, cnst("0"))];
  let mints = v(Slot.QMint);
  if (!yIsQ) {
    aggFields.py = { path: `$['${v(Slot.YMint)}'].usd` };
    aggFields.ty = { path: `$['${v(Slot.YMint)}'].last_updated_at` };
    pyRaw = ref("cg.py");
    tMin = op("min", ref("cg.tq"), ref("cg.ty"));
    asserts.push(op("gt", pyRaw, cnst("0")));
    mints = `${v(Slot.QMint)},${v(Slot.YMint)}`;
  }
  const rRaw = num(ref("pool.r"));
  const res = num(ref("pool.res"));
  // With X sold, r = 0 already blocks (the size rule's cap becomes 0), so the assert is only needed
  // when X is bought; leaving it out of the X-sold shapes keeps the tightest shape within 64 nodes.
  if (!xIn) asserts.push(op("gt", rRaw, cnst("0")));
  const P = PRICE_SCALE_POOL;
  const pq = xIn ? up(pqRaw, P) : down(pqRaw, P);
  const py = xIn ? down(pyRaw, P) : up(pyRaw, P);
  const r = xIn ? down(rRaw, RATIO_SCALE) : up(rRaw, RATIO_SCALE);

  const stale = op(
    "or",
    op("lt", op("add", tMin, cnst(v(Slot.MaxAgeS))), ref("$ts")),
    op("lt", op("add", num(ref("pool.b1")), num(ref("pool.s1"))), cnst(v(Slot.MinTx1h))),
  );
  const thin = op("lt", res, cnst(v(Slot.MinReserveUsd)));
  const capUsd = op("min", cnst(v(Slot.MaxTradeUsd)), op("mul", cnst(v(Slot.MaxSizeReserveFrac)), res));
  const cIn = cnst(v(Slot.InTokens));
  const cInK = cnst(v(Slot.InTokensK));
  const cOut4 = cnst(v(Slot.MinOutTokens1e4));
  const big = xIn ? op("gt", op("mul", cIn, pq), op("mul", capUsd, r)) : op("gt", op("mul", cIn, py), capUsd);
  const unfair = xIn
    ? op("lt", op("mul", op("mul", cOut4, py), r), op("mul", cInK, pq))
    : op("lt", op("mul", cOut4, pq), op("mul", op("mul", cInK, py), r));

  return {
    v: "1",
    inputs: {
      cg: {
        kind: "http",
        read: {
          method: "GET",
          url: `${CG}/api/v3/simple/token_price/solana?contract_addresses=${mints}&vs_currencies=usd&include_last_updated_at=true&precision=full`,
          headers: HEADERS,
          body: null,
        },
        decode: { format: "json", fields: aggFields },
      },
      pool: {
        kind: "http",
        read: {
          method: "GET",
          url: `${CG}/api/v3/onchain/networks/solana/pools/${v(Slot.PoolAddr)}`,
          headers: HEADERS,
          body: null,
        },
        decode: {
          format: "text",
          fields: {
            r: { regex: `(?s)"${v(Slot.RatioField)}":"([0-9]+(?:\\.[0-9]{1,27})?)[0-9]*".*"base_token":\\{"data":\\{"id":"solana_${v(Slot.BaseMint)}"` },
            res: { regex: `(?s)"reserve_in_usd":"([0-9]+)[.0-9]*".*"quote_token":\\{"data":\\{"id":"solana_${v(Slot.QuoteMint)}"` },
            b1: { regex: `"h1":\\{"buys":([0-9]+),` },
            s1: { regex: `"h1":\\{"buys":[0-9]+,"sells":([0-9]+),` },
          },
        },
      },
    },
    transform: outcome(stale, thin, big, unfair),
    assert: asserts,
    output: { type: "uint256", decimals: "0" },
    aggregation: null,
  };
}

export function buildSource(shape: Shape, v: SlotText): Obj {
  return shape === "agg" ? aggSource(v) : poolSource(shape, v);
}
