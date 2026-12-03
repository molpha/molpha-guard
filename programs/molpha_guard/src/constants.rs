pub const CONFIG_SEED: &[u8] = b"config";
pub const TEMPLATE_SEED: &[u8] = b"template";
pub const POLICY_SEED: &[u8] = b"policy";
pub const VAULT_SEED: &[u8] = b"vault";
pub const PIN_SEED: &[u8] = b"pin";
pub const ALIAS_SEED: &[u8] = b"alias";

/// Signed outcome codes (32-byte big-endian word). Only `PASS` opens a swap.
pub const OUTCOME_PASS: u8 = 1;

/// Node slots in the signers bitmap: bits `[0, 64)`; provider bits start at 64.
pub const NODE_SLOTS: usize = 64;

pub const SECONDS_PER_DAY: i64 = 86_400;

/// Largest template body the program accepts (the shapes are about 2.6 KB).
pub const MAX_TEMPLATE_LEN: u32 = 8_192;
