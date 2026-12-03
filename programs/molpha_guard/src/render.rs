//! Rebuilds a check source from a published template: the third renderer beside
//! `packages/template` (TypeScript) and `go/guardcheck`. `vectors/render.json` holds all three to
//! the same bytes. Pure code over byte arrays, so host tests run it directly.
//!
//! Template body: `"MGT1" | u8 shape | u16 LE part count | parts`, where a part is
//! `0, u16 LE len, bytes` (literal) or `1, u8 slot id` (slot).

use solana_keccak_hasher::hashv;

pub const SHAPE_AGG: u8 = 0;
pub const SHAPE_POOL_XIN_YQ: u8 = 1;
pub const SHAPE_POOL_XIN_Y: u8 = 2;
pub const SHAPE_POOL_XOUT_YQ: u8 = 3;
pub const SHAPE_POOL_XOUT_Y: u8 = 4;

pub const SLOT_IN_MINT: u8 = 1;
pub const SLOT_OUT_MINT: u8 = 2;
pub const SLOT_Q_MINT: u8 = 3;
pub const SLOT_Y_MINT: u8 = 4;
pub const SLOT_POOL_ADDR: u8 = 5;
pub const SLOT_BASE_MINT: u8 = 6;
pub const SLOT_QUOTE_MINT: u8 = 7;
pub const SLOT_RATIO_FIELD: u8 = 8;
pub const SLOT_IN_TOKENS: u8 = 9;
pub const SLOT_IN_TOKENS_1E4: u8 = 10;
pub const SLOT_IN_TOKENS_K: u8 = 11;
pub const SLOT_MIN_OUT_TOKENS_1E4: u8 = 12;
pub const SLOT_MAX_AGE_S: u8 = 13;
pub const SLOT_MIN_VOLUME_USD: u8 = 14;
pub const SLOT_MAX_SIZE_BPS_VOLUME: u8 = 15;
pub const SLOT_MAX_TRADE_USD: u8 = 16;
pub const SLOT_MIN_RESERVE_USD: u8 = 17;
pub const SLOT_MAX_SIZE_RESERVE_FRAC: u8 = 18;
pub const SLOT_MIN_TX_1H: u8 = 19;
pub const SLOT_MAX: u8 = 19;

/// The largest mint decimals the sources' 36-digit scale budget allows.
pub const MAX_DECIMALS: u8 = 9;
pub const MAGIC: &[u8; 4] = b"MGT1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenderError {
    BadTemplate,
    SameMint,
    BadPin,
    PinNotForMint,
    WrongShape,
    Decimals,
    Deviation,
}

/// Thresholds that the source embeds, with their on-chain widths.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Thresholds {
    pub max_deviation_bps: u16,
    pub max_trade_usd: u32,
    pub max_ref_age_s: u16,
    pub min_volume_usd: u32,
    pub max_size_bps_volume: u16,
    pub min_reserve_usd: u32,
    pub max_size_bps_reserve: u16,
    pub min_tx_1h: u32,
}

/// A curator's pin of an unlisted mint to one pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pin {
    pub unlisted: [u8; 32],
    pub pool: [u8; 32],
    pub base: [u8; 32],
    pub quote: [u8; 32],
}

/// The swap the attestation must answer, with the mints as the source names them.
#[derive(Debug, Clone, Copy)]
pub struct Request<'a> {
    pub in_mint: &'a [u8; 32],
    pub out_mint: &'a [u8; 32],
    pub in_amount: u64,
    pub min_out: u64,
    pub in_decimals: u8,
    pub out_decimals: u8,
}

/// Aggregate unless one side has a pin, then the pool shape that fits.
pub fn shape_of(in_mint: &[u8; 32], out_mint: &[u8; 32], pin: Option<&Pin>) -> Result<u8, RenderError> {
    if in_mint == out_mint {
        return Err(RenderError::SameMint);
    }
    let Some(p) = pin else { return Ok(SHAPE_AGG) };
    if p.base == p.quote || (p.unlisted != p.base && p.unlisted != p.quote) {
        return Err(RenderError::BadPin);
    }
    let q = if p.unlisted == p.base { &p.quote } else { &p.base };
    let x_in = *in_mint == p.unlisted;
    if !x_in && *out_mint != p.unlisted {
        return Err(RenderError::PinNotForMint);
    }
    let y = if x_in { out_mint } else { in_mint };
    Ok(match (x_in, y == q) {
        (true, true) => SHAPE_POOL_XIN_YQ,
        (true, false) => SHAPE_POOL_XIN_Y,
        (false, true) => SHAPE_POOL_XOUT_YQ,
        (false, false) => SHAPE_POOL_XOUT_Y,
    })
}

/// One template part.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part<'a> {
    Lit(&'a [u8]),
    Slot(u8),
}

/// Walks a template body. `validate` drives it to the end once, at publish time.
pub struct Parts<'a> {
    body: &'a [u8],
    at: usize,
    left: u16,
}

impl<'a> Parts<'a> {
    pub fn new(body: &'a [u8]) -> Result<(u8, Self), RenderError> {
        if body.len() < 7 || &body[..4] != MAGIC || body[4] > SHAPE_POOL_XOUT_Y {
            return Err(RenderError::BadTemplate);
        }
        let left = u16::from_le_bytes([body[5], body[6]]);
        Ok((body[4], Parts { body, at: 7, left }))
    }
}

impl<'a> Iterator for Parts<'a> {
    type Item = Result<Part<'a>, RenderError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.left == 0 {
            return None;
        }
        self.left -= 1;
        let b = self.body;
        let i = self.at;
        let part = match b.get(i) {
            Some(0) if i + 3 <= b.len() => {
                let n = usize::from(u16::from_le_bytes([b[i + 1], b[i + 2]]));
                if i + 3 + n > b.len() {
                    return Some(Err(RenderError::BadTemplate));
                }
                self.at = i + 3 + n;
                Part::Lit(&b[i + 3..i + 3 + n])
            }
            Some(1) if i + 2 <= b.len() && (1..=SLOT_MAX).contains(&b[i + 1]) => {
                self.at = i + 2;
                Part::Slot(b[i + 1])
            }
            _ => return Some(Err(RenderError::BadTemplate)),
        };
        Some(Ok(part))
    }
}

/// Checks a whole body: known shape, well-formed parts, no trailing bytes. Returns the shape and
/// the set of slots it uses (bit `id`).
pub fn validate(body: &[u8]) -> Result<(u8, u32), RenderError> {
    let (shape, mut parts) = Parts::new(body)?;
    let mut used = 0u32;
    for p in parts.by_ref() {
        if let Part::Slot(id) = p? {
            used |= 1 << id;
        }
    }
    if parts.at != body.len() {
        return Err(RenderError::BadTemplate);
    }
    Ok((shape, used))
}

const B58: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Base58 of a 32-byte key (at most 44 characters).
pub fn base58(key: &[u8; 32]) -> Vec<u8> {
    let zeros = key.iter().take_while(|&&b| b == 0).count();
    // Little-endian digits in base 58^5 (fits u32), five base-58 digits per limb.
    const BIG: u64 = 58 * 58 * 58 * 58 * 58;
    let mut limbs = [0u32; 10];
    let mut len = 0usize;
    for &byte in &key[zeros..] {
        let mut carry = u64::from(byte);
        for limb in limbs[..len].iter_mut() {
            carry += u64::from(*limb) << 8;
            *limb = (carry % BIG) as u32;
            carry /= BIG;
        }
        while carry > 0 {
            limbs[len] = (carry % BIG) as u32;
            len += 1;
            carry /= BIG;
        }
    }
    let mut digits = [0u8; 50];
    let mut n = 0usize;
    for limb in &limbs[..len] {
        let mut v = *limb;
        for _ in 0..5 {
            digits[n] = (v % 58) as u8;
            n += 1;
            v /= 58;
        }
    }
    while n > 0 && digits[n - 1] == 0 {
        n -= 1;
    }
    let mut out = Vec::with_capacity(zeros + n);
    out.resize(zeros, b'1');
    out.extend(digits[..n].iter().rev().map(|&d| B58[usize::from(d)]));
    out
}

/// `n * 10^-d` as a canonical decimal constant: no exponent, no trailing fractional zeros.
pub fn dec(n: u128, d: u8) -> Vec<u8> {
    let mut digits = [0u8; 40];
    let mut len = 0usize;
    let mut v = n;
    loop {
        digits[len] = b'0' + (v % 10) as u8;
        len += 1;
        v /= 10;
        if v == 0 {
            break;
        }
    }
    let d = usize::from(d);
    while len <= d && d > 0 {
        digits[len] = b'0';
        len += 1;
    }
    // digits is little-endian: [0, d) is the fraction.
    let mut frac_start = 0usize;
    while frac_start < d && digits[frac_start] == b'0' {
        frac_start += 1;
    }
    let mut out = Vec::with_capacity(len + 1);
    out.extend(digits[d..len].iter().rev());
    if frac_start < d {
        out.push(b'.');
        out.extend(digits[frac_start..d].iter().rev());
    }
    out
}

/// Values of the slots in `used` (bit per slot id), index = slot id. Unused slots stay empty, so
/// the program spends base58 work only on the mints its template names.
pub fn slot_values(
    shape: u8,
    used: u32,
    r: &Request,
    t: &Thresholds,
    pin: Option<&Pin>,
) -> Result<[Vec<u8>; SLOT_MAX as usize + 1], RenderError> {
    if t.max_deviation_bps >= 10_000 {
        return Err(RenderError::Deviation);
    }
    if r.in_decimals > MAX_DECIMALS || r.out_decimals > MAX_DECIMALS {
        return Err(RenderError::Decimals);
    }
    if shape_of(r.in_mint, r.out_mint, pin)? != shape {
        return Err(RenderError::WrongShape);
    }
    let mut v: [Vec<u8>; SLOT_MAX as usize + 1] = Default::default();
    // A mint can fill several slots (the pool's quote is often the other side); encode it once.
    let mut cache: Vec<([u8; 32], Vec<u8>)> = Vec::with_capacity(4);
    let mut mint = |key: &[u8; 32]| -> Vec<u8> {
        if let Some((_, s)) = cache.iter().find(|(k, _)| k == key) {
            return s.clone();
        }
        let s = base58(key);
        cache.push((*key, s.clone()));
        s
    };
    let wants = |id: u8| used & (1 << id) != 0;
    let num = |x: u64| dec(u128::from(x), 0);
    let amount = u128::from(r.in_amount);

    if wants(SLOT_IN_MINT) {
        v[SLOT_IN_MINT as usize] = mint(r.in_mint);
    }
    if wants(SLOT_OUT_MINT) {
        v[SLOT_OUT_MINT as usize] = mint(r.out_mint);
    }
    v[SLOT_IN_TOKENS as usize] = dec(amount, r.in_decimals);
    v[SLOT_IN_TOKENS_1E4 as usize] = dec(amount * 10_000, r.in_decimals);
    v[SLOT_IN_TOKENS_K as usize] = dec(amount * u128::from(10_000 - t.max_deviation_bps), r.in_decimals);
    v[SLOT_MIN_OUT_TOKENS_1E4 as usize] = dec(u128::from(r.min_out) * 10_000, r.out_decimals);
    v[SLOT_MAX_AGE_S as usize] = num(t.max_ref_age_s.into());
    v[SLOT_MIN_VOLUME_USD as usize] = num(t.min_volume_usd.into());
    v[SLOT_MAX_SIZE_BPS_VOLUME as usize] = num(t.max_size_bps_volume.into());
    v[SLOT_MAX_TRADE_USD as usize] = num(t.max_trade_usd.into());
    v[SLOT_MIN_RESERVE_USD as usize] = num(t.min_reserve_usd.into());
    v[SLOT_MAX_SIZE_RESERVE_FRAC as usize] = dec(u128::from(t.max_size_bps_reserve), 4);
    v[SLOT_MIN_TX_1H as usize] = num(t.min_tx_1h.into());

    if let (true, Some(p)) = (shape != SHAPE_AGG, pin) {
        let x_is_base = p.unlisted == p.base;
        let q = if x_is_base { &p.quote } else { &p.base };
        let y = if *r.in_mint == p.unlisted { r.out_mint } else { r.in_mint };
        let pairs: [(u8, &[u8; 32]); 5] = [
            (SLOT_Q_MINT, q),
            (SLOT_Y_MINT, y),
            (SLOT_POOL_ADDR, &p.pool),
            (SLOT_BASE_MINT, &p.base),
            (SLOT_QUOTE_MINT, &p.quote),
        ];
        for (id, key) in pairs {
            if wants(id) {
                v[id as usize] = mint(key);
            }
        }
        v[SLOT_RATIO_FIELD as usize] = if x_is_base {
            b"quote_token_price_base_token".to_vec()
        } else {
            b"base_token_price_quote_token".to_vec()
        };
    }
    Ok(v)
}

/// keccak256 of the rendered source, hashed part by part without building it.
pub fn source_id(body: &[u8], values: &[Vec<u8>]) -> Result<[u8; 32], RenderError> {
    let (_, parts) = Parts::new(body)?;
    let mut slices: Vec<&[u8]> = Vec::with_capacity(128);
    for p in parts {
        slices.push(match p? {
            Part::Lit(b) => b,
            Part::Slot(id) => &values[usize::from(id)],
        });
    }
    Ok(hashv(&slices).to_bytes())
}

/// The rendered source bytes (tests and off-chain callers).
pub fn render(body: &[u8], values: &[Vec<u8>]) -> Result<Vec<u8>, RenderError> {
    let (_, parts) = Parts::new(body)?;
    let mut out = Vec::with_capacity(body.len() + 512);
    for p in parts {
        match p? {
            Part::Lit(b) => out.extend_from_slice(b),
            Part::Slot(id) => out.extend_from_slice(&values[usize::from(id)]),
        }
    }
    Ok(out)
}
