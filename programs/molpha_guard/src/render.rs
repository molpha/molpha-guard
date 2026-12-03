//! Rebuilds a check source from a published template: the third renderer beside
//! `packages/template` (TypeScript) and `go/guardcheck`. `vectors/render.json` holds all three to
//! the same bytes. Pure code over byte arrays, so host tests run it directly. Nothing here names a
//! data provider: a family's templates carry it, and the request, a policy entry's params and a
//! curated hint fill them (spec v0.2 section 8).
//!
//! Template body (format v2):
//! `"MGT2" | u16 LE family | u8 variant | u8 hint_side | u8 other_rel | u16 LE part count | parts`,
//! where a part is `0, u16 LE len, bytes` (literal) or `1, u8 slot type, u8 arg` (slot).

use solana_keccak_hasher::hashv;

pub const MAGIC: &[u8; 4] = b"MGT2";
pub const HEADER_LEN: usize = 11;

/// Slot types, as in packages/template/src/slots.ts. Ids are part of the account format.
pub const SLOT_MINT_IN: u8 = 1; // base58 of the in mint (after a devnet alias)
pub const SLOT_MINT_OUT: u8 = 2; // base58 of the out mint
pub const SLOT_MINT_OTHER: u8 = 3; // base58 of the side that is not the hinted mint
pub const SLOT_HINT_COUNTER: u8 = 4; // base58 of hint.counter
pub const SLOT_HINT_KEY: u8 = 5; // arg i (0..3): base58 of hint.keys[i]
pub const SLOT_HINT_TEXT: u8 = 6; // arg i (0..1): hint.texts[i]
pub const SLOT_AMOUNT_IN: u8 = 7; // arg m: in_amount / 10^dec x {1, 10^4, 10^4 - p0}[m]
pub const SLOT_MIN_OUT: u8 = 8; // arg m: min_out / 10^dec x {1, 10^4}[m]
pub const SLOT_PARAM: u8 = 9; // arg index<<4 | scale: params[index] / 10^scale

/// Which request mint a hinted template's hint is for.
pub const HINT_NONE: u8 = 0;
pub const HINT_IN: u8 = 1;
pub const HINT_OUT: u8 = 2;
/// How the other mint relates to the hint's counter.
pub const OTHER_ANY: u8 = 0;
pub const OTHER_IS_COUNTER: u8 = 1;
pub const OTHER_NOT_COUNTER: u8 = 2;

/// The largest mint decimals the sources' 36-digit scale budget allows.
pub const MAX_DECIMALS: u8 = 9;
/// Hint texts go inside JSON strings and regexes: at most 32 letters, digits or underscores.
pub const MAX_HINT_TEXT: usize = 32;

/// A policy entry's thresholds: p0 max_deviation_bps (< 10000), p1 max_trade_usd, p2
/// max_ref_age_s; p3..p7 are the family's own.
pub type Params = [u32; 8];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenderError {
    BadTemplate,
    SameMint,
    NotApplicable,
    BadHint,
    Decimals,
    Deviation,
}

/// A template's header: its family, variant and applicability.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    pub family: u16,
    pub variant: u8,
    pub hint_side: u8,
    pub other_rel: u8,
}

/// A curator's facts about one mint for one family.
#[derive(Debug, Clone, Copy)]
pub struct Hint<'a> {
    pub subject: [u8; 32],
    pub counter: [u8; 32],
    pub keys: [[u8; 32]; 4],
    pub texts: [&'a [u8]; 2],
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

pub fn valid_hint_text(t: &[u8]) -> bool {
    t.len() <= MAX_HINT_TEXT && t.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
}

fn hinted(slot: u8) -> bool {
    matches!(slot, SLOT_MINT_OTHER | SLOT_HINT_COUNTER | SLOT_HINT_KEY | SLOT_HINT_TEXT)
}

fn max_arg(slot: u8) -> Option<u8> {
    Some(match slot {
        SLOT_MINT_IN | SLOT_MINT_OUT | SLOT_MINT_OTHER | SLOT_HINT_COUNTER => 0,
        SLOT_HINT_KEY => 3,
        SLOT_HINT_TEXT => 1,
        SLOT_AMOUNT_IN => 2,
        SLOT_MIN_OUT => 1,
        SLOT_PARAM => 0x7f,
        _ => return None,
    })
}

/// The template's applicability rule for a request and the hint supplied for its hinted side.
pub fn applies(h: &Header, r: &Request, hint: Option<&Hint>) -> bool {
    if r.in_mint == r.out_mint {
        return false;
    }
    if h.hint_side == HINT_NONE {
        return true;
    }
    let Some(hint) = hint else { return false };
    let (hinted_mint, other) = if h.hint_side == HINT_OUT { (r.out_mint, r.in_mint) } else { (r.in_mint, r.out_mint) };
    if hint.subject != *hinted_mint {
        return false;
    }
    match h.other_rel {
        OTHER_IS_COUNTER => *other == hint.counter,
        OTHER_NOT_COUNTER => *other != hint.counter,
        _ => true,
    }
}

/// One template part.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part<'a> {
    Lit(&'a [u8]),
    Slot(u8, u8),
}

/// Walks a template body, checking each part as it goes. `validate` drives it to the end once,
/// at publish time.
pub struct Parts<'a> {
    body: &'a [u8],
    at: usize,
    left: u16,
    hinted: bool,
}

impl<'a> Parts<'a> {
    pub fn new(body: &'a [u8]) -> Result<(Header, Self), RenderError> {
        if body.len() < HEADER_LEN || &body[..4] != MAGIC {
            return Err(RenderError::BadTemplate);
        }
        let h = Header {
            family: u16::from_le_bytes([body[4], body[5]]),
            variant: body[6],
            hint_side: body[7],
            other_rel: body[8],
        };
        if h.family == 0
            || h.hint_side > HINT_OUT
            || h.other_rel > OTHER_NOT_COUNTER
            || (h.hint_side == HINT_NONE && h.other_rel != OTHER_ANY)
        {
            return Err(RenderError::BadTemplate);
        }
        let left = u16::from_le_bytes([body[9], body[10]]);
        Ok((h, Parts { body, at: HEADER_LEN, left, hinted: h.hint_side != HINT_NONE }))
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
            Some(1) if i + 3 <= b.len() => {
                let (t, arg) = (b[i + 1], b[i + 2]);
                match max_arg(t) {
                    Some(m) if arg <= m && (self.hinted || !hinted(t)) => {}
                    _ => return Some(Err(RenderError::BadTemplate)),
                }
                self.at = i + 3;
                Part::Slot(t, arg)
            }
            _ => return Some(Err(RenderError::BadTemplate)),
        };
        Some(Ok(part))
    }
}

/// Checks a whole body: a meaningful header, known slots with valid args, hint slots only in a
/// hinted template, no trailing bytes. Returns the header.
pub fn validate(body: &[u8]) -> Result<Header, RenderError> {
    let (h, mut parts) = Parts::new(body)?;
    for p in parts.by_ref() {
        p?;
    }
    if parts.at != body.len() {
        return Err(RenderError::BadTemplate);
    }
    Ok(h)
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

/// The values of the slots a template uses, one per distinct (type, arg).
#[derive(Debug, Default)]
pub struct Values {
    entries: Vec<((u8, u8), Vec<u8>)>,
}

impl Values {
    pub fn get(&self, t: u8, arg: u8) -> Option<&[u8]> {
        self.entries.iter().find(|(k, _)| *k == (t, arg)).map(|(_, v)| v.as_slice())
    }
}

/// Formats every slot the template uses, after checking the request against the template's
/// applicability with `hint` (ignored by an unhinted template). Each mint is base58-encoded once.
pub fn slot_values(body: &[u8], r: &Request, p: &Params, hint: Option<&Hint>) -> Result<Values, RenderError> {
    if p[0] >= 10_000 {
        return Err(RenderError::Deviation);
    }
    if r.in_decimals > MAX_DECIMALS || r.out_decimals > MAX_DECIMALS {
        return Err(RenderError::Decimals);
    }
    if r.in_mint == r.out_mint {
        return Err(RenderError::SameMint);
    }
    let (h, parts) = Parts::new(body)?;
    let hint = if h.hint_side == HINT_NONE { None } else { hint };
    if let Some(x) = hint {
        if !x.texts.iter().all(|t| valid_hint_text(t)) {
            return Err(RenderError::BadHint);
        }
    }
    if !applies(&h, r, hint) {
        return Err(RenderError::NotApplicable);
    }
    let other = if h.hint_side == HINT_IN { r.out_mint } else { r.in_mint };

    let mut cache: Vec<([u8; 32], Vec<u8>)> = Vec::with_capacity(4);
    let mut mint = |key: &[u8; 32]| -> Vec<u8> {
        if let Some((_, s)) = cache.iter().find(|(k, _)| k == key) {
            return s.clone();
        }
        let s = base58(key);
        cache.push((*key, s.clone()));
        s
    };
    let amount = u128::from(r.in_amount);
    let mut v = Values { entries: Vec::with_capacity(16) };
    for part in parts {
        let Part::Slot(t, arg) = part? else { continue };
        if v.get(t, arg).is_some() {
            continue;
        }
        let a = usize::from(arg);
        // `applies` held, so a hinted slot has its hint.
        let value = match (t, hint) {
            (SLOT_MINT_IN, _) => mint(r.in_mint),
            (SLOT_MINT_OUT, _) => mint(r.out_mint),
            (SLOT_MINT_OTHER, _) => mint(other),
            (SLOT_HINT_COUNTER, Some(x)) => mint(&x.counter),
            (SLOT_HINT_KEY, Some(x)) => mint(&x.keys[a]),
            (SLOT_HINT_TEXT, Some(x)) => x.texts[a].to_vec(),
            (SLOT_AMOUNT_IN, _) => {
                let m = [1u128, 10_000, 10_000 - u128::from(p[0])][a];
                dec(amount * m, r.in_decimals)
            }
            (SLOT_MIN_OUT, _) => dec(u128::from(r.min_out) * [1u128, 10_000][a], r.out_decimals),
            (SLOT_PARAM, _) => dec(u128::from(p[a >> 4]), arg & 0xf),
            _ => return Err(RenderError::BadTemplate),
        };
        v.entries.push(((t, arg), value));
    }
    Ok(v)
}

/// keccak256 of the rendered source, hashed part by part without building it.
pub fn source_id(body: &[u8], values: &Values) -> Result<[u8; 32], RenderError> {
    let (_, parts) = Parts::new(body)?;
    let mut slices: Vec<&[u8]> = Vec::with_capacity(128);
    for p in parts {
        slices.push(match p? {
            Part::Lit(b) => b,
            Part::Slot(t, arg) => values.get(t, arg).ok_or(RenderError::BadTemplate)?,
        });
    }
    Ok(hashv(&slices).to_bytes())
}

/// The rendered source bytes (tests and off-chain callers).
pub fn render(body: &[u8], values: &Values) -> Result<Vec<u8>, RenderError> {
    let (_, parts) = Parts::new(body)?;
    let mut out = Vec::with_capacity(body.len() + 512);
    for p in parts {
        match p? {
            Part::Lit(b) => out.extend_from_slice(b),
            Part::Slot(t, arg) => out.extend_from_slice(values.get(t, arg).ok_or(RenderError::BadTemplate)?),
        }
    }
    Ok(out)
}
