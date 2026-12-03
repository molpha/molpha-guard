use anchor_lang::prelude::*;
use anchor_spl::token_interface::{transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::{constants::*, errors::GuardError, events::SwapClosed};

#[derive(Accounts)]
pub struct GuardedClose<'info> {
    pub agent: Signer<'info>,
    #[account(
        mut,
        has_one = agent,
        seeds = [POLICY_SEED, policy.owner.as_ref(), &policy.id.to_le_bytes()],
        bump = policy.bump,
    )]
    pub policy: Box<Account<'info, crate::state::Policy>>,
    /// CHECK: vault PDA; owns the vault token accounts.
    #[account(seeds = [VAULT_SEED, policy.key().as_ref()], bump = policy.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    pub in_mint: Box<InterfaceAccount<'info, Mint>>,
    pub out_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = in_mint, token::authority = vault, token::token_program = in_token_program)]
    pub vault_in: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = out_mint, token::authority = vault, token::token_program = out_token_program)]
    pub vault_out: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub agent_in: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub agent_out: Box<InterfaceAccount<'info, TokenAccount>>,
    pub in_token_program: Interface<'info, TokenInterface>,
    pub out_token_program: Interface<'info, TokenInterface>,
}

/// Sweeps what the swap left above the agent's own balances into the vault: unspent input back,
/// all output in. Reverts the whole transaction unless the output reaches `min_out`.
pub fn guarded_close<'info>(ctx: Context<'info, GuardedClose<'info>>) -> Result<()> {
    let a = &ctx.accounts;
    let open = a.policy.open.ok_or(GuardError::NotOpen)?;
    require!(
        open.in_mint == a.in_mint.key()
            && open.out_mint == a.out_mint.key()
            && open.agent_in == a.agent_in.key()
            && open.agent_out == a.agent_out.key(),
        GuardError::OpenMismatch
    );

    let out_received = a.agent_out.amount.saturating_sub(open.agent_out_before);
    require!(out_received >= open.min_out, GuardError::ShortOutput);
    let in_returned = a.agent_in.amount.saturating_sub(open.agent_in_before);

    let sweep = |program: &Interface<'info, TokenInterface>,
                 from: &InterfaceAccount<'info, TokenAccount>,
                 to: &InterfaceAccount<'info, TokenAccount>,
                 mint: &InterfaceAccount<'info, Mint>,
                 amount: u64|
     -> Result<()> {
        if amount == 0 {
            return Ok(());
        }
        transfer_checked(
            CpiContext::new(
                program.key(),
                TransferChecked {
                    from: from.to_account_info(),
                    mint: mint.to_account_info(),
                    to: to.to_account_info(),
                    authority: a.agent.to_account_info(),
                },
            ),
            amount,
            mint.decimals,
        )
    };
    sweep(&a.out_token_program, &a.agent_out, &a.vault_out, &a.out_mint, out_received)?;
    sweep(&a.in_token_program, &a.agent_in, &a.vault_in, &a.in_mint, in_returned)?;

    let policy_key = a.policy.key();
    ctx.accounts.policy.open = None;
    emit!(SwapClosed {
        policy: policy_key,
        in_amount: open.in_amount,
        in_returned,
        out_received,
        min_out: open.min_out,
    });
    Ok(())
}
