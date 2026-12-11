use anchor_lang::prelude::*;
use anchor_spl::token_interface::{transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::{constants::*, errors::GuardError, state::*};

pub fn validate_params(p: &PolicyParams) -> Result<()> {
    let n = p.checks.len();
    require!(
        (1..=MAX_CHECKS).contains(&n)
            && p.min_signatures >= 1
            && usize::from(p.min_signatures) <= NODE_SLOTS
            && p.max_attestation_age_s >= 1
            && p.max_swaps_per_day >= 1,
        GuardError::BadPolicy
    );
    for (i, e) in p.checks.iter().enumerate() {
        require!(e.family != 0 && e.params[0] < 10_000, GuardError::BadPolicy);
        // guarded_open finds an entry by (family, version): a second one would never apply.
        require!(
            !p.checks[..i].iter().any(|x| x.family == e.family && x.template_version == e.template_version),
            GuardError::BadPolicy
        );
    }
    Ok(())
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct InitPolicy<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + Policy::INIT_SPACE,
        seeds = [POLICY_SEED, owner.key().as_ref(), &id.to_le_bytes()],
        bump,
    )]
    pub policy: Account<'info, Policy>,
    /// CHECK: PDA that owns the vault's token accounts; holds no data.
    #[account(seeds = [VAULT_SEED, policy.key().as_ref()], bump)]
    pub vault: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn init_policy(ctx: Context<InitPolicy>, id: u64, agent: Pubkey, params: PolicyParams) -> Result<()> {
    validate_params(&params)?;
    let p = &mut ctx.accounts.policy;
    p.owner = ctx.accounts.owner.key();
    p.id = id;
    p.agent = agent;
    p.paused = false;
    p.bump = ctx.bumps.policy;
    p.vault_bump = ctx.bumps.vault;
    p.params = params;
    p.day = 0;
    p.swaps_today = 0;
    p.last_attestation_ms = 0;
    p.open = None;
    Ok(())
}

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        has_one = owner,
        seeds = [POLICY_SEED, owner.key().as_ref(), &policy.id.to_le_bytes()],
        bump = policy.bump,
    )]
    pub policy: Account<'info, Policy>,
}

pub fn update_policy(ctx: Context<OwnerOnly>, params: PolicyParams) -> Result<()> {
    validate_params(&params)?;
    ctx.accounts.policy.params = params;
    Ok(())
}

pub fn set_agent(ctx: Context<OwnerOnly>, agent: Pubkey) -> Result<()> {
    ctx.accounts.policy.agent = agent;
    Ok(())
}

pub fn pause_policy(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
    ctx.accounts.policy.paused = paused;
    Ok(())
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,
    #[account(
        has_one = owner,
        seeds = [POLICY_SEED, owner.key().as_ref(), &policy.id.to_le_bytes()],
        bump = policy.bump,
    )]
    pub policy: Account<'info, Policy>,
    /// CHECK: vault PDA, signs the transfer.
    #[account(seeds = [VAULT_SEED, policy.key().as_ref()], bump = policy.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::authority = vault, token::token_program = token_program)]
    pub vault_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, token::token_program = token_program)]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
    require!(amount > 0, GuardError::ZeroAmount);
    let a = &ctx.accounts;
    let policy_key = a.policy.key();
    let seeds: &[&[u8]] = &[VAULT_SEED, policy_key.as_ref(), &[a.policy.vault_bump]];
    transfer_checked(
        CpiContext::new_with_signer(
            a.token_program.key(),
            TransferChecked {
                from: a.vault_token.to_account_info(),
                mint: a.mint.to_account_info(),
                to: a.destination.to_account_info(),
                authority: a.vault.to_account_info(),
            },
            &[seeds],
        ),
        amount,
        a.mint.decimals,
    )
}
