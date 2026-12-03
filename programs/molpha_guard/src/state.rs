use anchor_lang::prelude::*;

use crate::render;

#[account]
#[derive(InitSpace)]
pub struct GuardConfig {
    pub admin: Pubkey,
    /// Sets and removes hints.
    pub curator: Pubkey,
    pub paused: bool,
    pub bump: u8,
}

/// A published check source: one variant of one family at one version. The body follows the
/// header in the account data (at `Template::BODY_OFFSET`); Anchor reads the header only.
#[account]
#[derive(InitSpace)]
pub struct Template {
    pub family: u16,
    pub version: u32,
    pub variant: u8,
    pub finalized: bool,
    pub bump: u8,
    pub len: u32,
}

impl Template {
    pub const BODY_OFFSET: usize = 8 + Template::INIT_SPACE;
}

/// One check the owner accepts: a family at a pinned template version, with its thresholds.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq, InitSpace)]
pub struct CheckEntry {
    pub family: u16,
    pub template_version: u32,
    /// p0 max_deviation_bps (< 10000), p1 max_trade_usd, p2 max_ref_age_s; p3..p7 per family.
    pub params: [u32; 8],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct PolicyParams {
    /// One to `MAX_CHECKS` entries, in the owner's preference order; (family, version) unique.
    #[max_len(4)]
    pub checks: Vec<CheckEntry>,
    /// Node signatures required, on top of the round's own quorum.
    pub min_signatures: u8,
    pub max_attestation_age_s: u32,
    /// How far ahead of the chain clock a round may be dated (the clock lags wall time).
    pub max_future_drift_s: u32,
    pub max_swaps_per_day: u16,
}

/// The swap between `guarded_open` and `guarded_close` of one transaction.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub struct OpenSwap {
    pub in_mint: Pubkey,
    pub out_mint: Pubkey,
    pub agent_in: Pubkey,
    pub agent_out: Pubkey,
    pub in_amount: u64,
    pub min_out: u64,
    /// Agent balances before the loan; `guarded_close` sweeps what is above them.
    pub agent_in_before: u64,
    pub agent_out_before: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Policy {
    pub owner: Pubkey,
    pub id: u64,
    pub agent: Pubkey,
    pub paused: bool,
    pub bump: u8,
    pub vault_bump: u8,
    pub params: PolicyParams,
    pub day: i64,
    pub swaps_today: u16,
    pub last_attestation_ms: u64,
    pub open: Option<OpenSwap>,
}

/// A curator's facts about one mint for one family: what it is quoted against and where (a
/// pool, an id). Re-pointed when a token migrates.
#[account]
#[derive(InitSpace)]
pub struct Hint {
    pub family: u16,
    pub subject: Pubkey,
    pub counter: Pubkey,
    pub keys: [Pubkey; 4],
    #[max_len(32)]
    pub text0: String,
    #[max_len(32)]
    pub text1: String,
    pub bump: u8,
}

impl Hint {
    pub fn render(&self) -> render::Hint<'_> {
        render::Hint {
            subject: self.subject.to_bytes(),
            counter: self.counter.to_bytes(),
            keys: self.keys.map(|k| k.to_bytes()),
            texts: [self.text0.as_bytes(), self.text1.as_bytes()],
        }
    }
}

/// Devnet demo only: a test mint stands in for `real` in the rendered source. Same decimals.
#[account]
#[derive(InitSpace)]
pub struct MintAlias {
    pub mint: Pubkey,
    pub real: Pubkey,
    pub bump: u8,
}
