use anchor_lang::prelude::*;

use crate::render;

#[account]
#[derive(InitSpace)]
pub struct GuardConfig {
    pub admin: Pubkey,
    pub paused: bool,
    pub bump: u8,
}

/// A published check source for one shape. The template body follows the header in the account
/// data (at `Template::BODY_OFFSET`); Anchor reads the header only.
#[account]
#[derive(InitSpace)]
pub struct Template {
    pub version: u32,
    pub shape: u8,
    pub finalized: bool,
    pub bump: u8,
    pub len: u32,
}

impl Template {
    pub const BODY_OFFSET: usize = 8 + Template::INIT_SPACE;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq, InitSpace)]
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

impl From<&Thresholds> for render::Thresholds {
    fn from(t: &Thresholds) -> Self {
        render::Thresholds {
            max_deviation_bps: t.max_deviation_bps,
            max_trade_usd: t.max_trade_usd,
            max_ref_age_s: t.max_ref_age_s,
            min_volume_usd: t.min_volume_usd,
            max_size_bps_volume: t.max_size_bps_volume,
            min_reserve_usd: t.min_reserve_usd,
            max_size_bps_reserve: t.max_size_bps_reserve,
            min_tx_1h: t.min_tx_1h,
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub struct PolicyParams {
    pub template_version: u32,
    pub thresholds: Thresholds,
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

/// A curator's pin of a mint that the aggregate does not price to one pool.
#[account]
#[derive(InitSpace)]
pub struct PoolPin {
    pub unlisted: Pubkey,
    pub pool: Pubkey,
    pub base: Pubkey,
    pub quote: Pubkey,
    pub bump: u8,
}

impl From<&PoolPin> for render::Pin {
    fn from(p: &PoolPin) -> Self {
        render::Pin {
            unlisted: p.unlisted.to_bytes(),
            pool: p.pool.to_bytes(),
            base: p.base.to_bytes(),
            quote: p.quote.to_bytes(),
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
