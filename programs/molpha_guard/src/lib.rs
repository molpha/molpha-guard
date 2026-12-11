//! Molpha Guard: a vault lends a swap's input to its agent only against a Molpha attestation
//! that this exact trade passed a fair-price check, and takes the output back in the same
//! transaction or reverts it.

use anchor_lang::prelude::*;

declare_id!("GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg");

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod render;
pub mod state;
pub mod token_ext;

use instructions::*;
use molpha_verifier::{Attestation, CoalitionKey};
use state::PolicyParams;

#[program]
pub mod molpha_guard {
    use super::*;

    pub fn init_config(ctx: Context<InitConfig>) -> Result<()> {
        instructions::init_config(ctx)
    }

    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        instructions::set_paused(ctx, paused)
    }

    pub fn set_admin(ctx: Context<AdminOnly>, admin: Pubkey) -> Result<()> {
        instructions::set_admin(ctx, admin)
    }

    pub fn set_curator(ctx: Context<AdminOnly>, curator: Pubkey) -> Result<()> {
        instructions::set_curator(ctx, curator)
    }

    pub fn init_template(ctx: Context<InitTemplate>, family: u16, version: u32, variant: u8, len: u32) -> Result<()> {
        instructions::init_template(ctx, family, version, variant, len)
    }

    pub fn write_template(ctx: Context<EditTemplate>, offset: u32, bytes: Vec<u8>) -> Result<()> {
        instructions::write_template(ctx, offset, bytes)
    }

    pub fn finalize_template(ctx: Context<EditTemplate>, keccak: [u8; 32]) -> Result<()> {
        instructions::finalize_template(ctx, keccak)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_hint(
        ctx: Context<SetHint>,
        family: u16,
        subject: Pubkey,
        counter: Pubkey,
        keys: [Pubkey; 4],
        text0: String,
        text1: String,
    ) -> Result<()> {
        instructions::set_hint(ctx, family, subject, counter, keys, text0, text1)
    }

    pub fn remove_hint(ctx: Context<RemoveHint>) -> Result<()> {
        instructions::remove_hint(ctx)
    }

    pub fn set_alias(ctx: Context<SetAlias>, real: Pubkey) -> Result<()> {
        instructions::set_alias(ctx, real)
    }

    pub fn init_policy(ctx: Context<InitPolicy>, id: u64, agent: Pubkey, params: PolicyParams) -> Result<()> {
        instructions::init_policy(ctx, id, agent, params)
    }

    pub fn update_policy(ctx: Context<OwnerOnly>, params: PolicyParams) -> Result<()> {
        instructions::update_policy(ctx, params)
    }

    pub fn set_agent(ctx: Context<OwnerOnly>, agent: Pubkey) -> Result<()> {
        instructions::set_agent(ctx, agent)
    }

    pub fn pause_policy(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
        instructions::pause_policy(ctx, paused)
    }

    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        instructions::withdraw(ctx, amount)
    }

    pub fn guarded_open(
        ctx: Context<GuardedOpen>,
        in_amount: u64,
        min_out: u64,
        attestation: Attestation,
        coalition_key: CoalitionKey,
    ) -> Result<()> {
        instructions::guarded_open(ctx, in_amount, min_out, attestation, coalition_key)
    }

    pub fn guarded_close<'info>(ctx: Context<'info, GuardedClose<'info>>) -> Result<()> {
        instructions::guarded_close(ctx)
    }
}
