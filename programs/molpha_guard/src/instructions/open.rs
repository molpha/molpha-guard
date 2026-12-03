use anchor_lang::compat::solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
use anchor_lang::prelude::*;
use anchor_lang::Discriminator;
use anchor_spl::token_interface::{transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked};
use molpha_verifier::{
    solana::{verify_attestation, RegistryAccount, PROGRAM_ID as MOLPHA_PROGRAM_ID, REGISTRY_SEED_PREFIX},
    Attestation, CoalitionKey,
};

use crate::{constants::*, errors::GuardError, events::SwapOpened, render, state::*, token_ext};

#[derive(Accounts)]
pub struct GuardedOpen<'info> {
    pub agent: Signer<'info>,
    #[account(
        mut,
        has_one = agent,
        seeds = [POLICY_SEED, policy.owner.as_ref(), &policy.id.to_le_bytes()],
        bump = policy.bump,
        constraint = !policy.paused @ GuardError::PolicyPaused,
        constraint = policy.open.is_none() @ GuardError::AlreadyOpen,
    )]
    pub policy: Box<Account<'info, Policy>>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, constraint = !config.paused @ GuardError::GuardPaused)]
    pub config: Box<Account<'info, GuardConfig>>,
    /// CHECK: vault PDA, signs the loan.
    #[account(seeds = [VAULT_SEED, policy.key().as_ref()], bump = policy.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    pub in_mint: Box<InterfaceAccount<'info, Mint>>,
    pub out_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = in_mint, token::authority = vault, token::token_program = in_token_program)]
    pub vault_in: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = in_mint, token::authority = agent, token::token_program = in_token_program)]
    pub agent_in: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(token::mint = out_mint, token::authority = agent, token::token_program = out_token_program)]
    pub agent_out: Box<InterfaceAccount<'info, TokenAccount>>,
    pub in_token_program: Interface<'info, TokenInterface>,
    pub out_token_program: Interface<'info, TokenInterface>,

    /// A published template of one of the policy's check entries (matched, and its
    /// applicability checked, in the handler).
    #[account(
        seeds = [TEMPLATE_SEED, &template.family.to_le_bytes(), &template.version.to_le_bytes(), &[template.variant]],
        bump = template.bump,
        constraint = template.finalized @ GuardError::TemplateNotFinalized,
    )]
    pub template: Box<Account<'info, Template>>,
    /// CHECK: owner, discriminator and version checked by `molpha_verifier`; canonical PDA and
    /// liveness at the clock checked in the handler.
    pub registry: UncheckedAccount<'info>,
    /// CHECK: the instructions sysvar.
    #[account(address = anchor_lang::compat::solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,

    /// The curator's hint for the template's hinted side; a hinted template needs it.
    #[account(seeds = [HINT_SEED, &hint.family.to_le_bytes(), hint.subject.as_ref()], bump = hint.bump)]
    pub hint: Option<Box<Account<'info, Hint>>>,
    /// Devnet demo: test mints rendered as the real mints they stand for.
    #[account(seeds = [ALIAS_SEED, in_mint.key().as_ref()], bump = in_alias.bump)]
    pub in_alias: Option<Box<Account<'info, MintAlias>>>,
    #[account(seeds = [ALIAS_SEED, out_mint.key().as_ref()], bump = out_alias.bump)]
    pub out_alias: Option<Box<Account<'info, MintAlias>>>,
}

pub fn guarded_open(
    ctx: Context<GuardedOpen>,
    in_amount: u64,
    min_out: u64,
    attestation: Attestation,
    coalition_key: CoalitionKey,
) -> Result<()> {
    require!(in_amount > 0 && min_out > 0, GuardError::ZeroAmount);
    let a = &ctx.accounts;
    let policy_key = a.policy.key();
    let params = &a.policy.params;
    let now = Clock::get()?.unix_timestamp;

    // 1. Mints differ and are plain enough to account for; the day's cap.
    require_keys_neq!(a.in_mint.key(), a.out_mint.key(), GuardError::SameMint);
    token_ext::check_mint(&a.in_mint.to_account_info())?;
    token_ext::check_mint(&a.out_mint.to_account_info())?;
    let day = now.div_euclid(SECONDS_PER_DAY);
    let swaps_today = if a.policy.day == day { a.policy.swaps_today } else { 0 };
    require!(swaps_today < params.max_swaps_per_day, GuardError::DailyLimit);

    // 2. The template is one the owner accepted: its (family, version) is a check entry.
    let t = &a.template;
    let entry = params
        .checks
        .iter()
        .find(|e| e.family == t.family && e.template_version == t.version)
        .ok_or(error!(GuardError::TemplateNotInPolicy))?;
    let hint = match a.hint.as_deref() {
        Some(h) => {
            require!(h.family == t.family, GuardError::BadHint);
            Some(h.render())
        }
        None => None,
    };

    // 3. The expected source id: the template rendered for this exact request with the entry's
    // params and the hint, once its applicability holds.
    let in_name = a.in_alias.as_ref().map_or(a.in_mint.key(), |x| x.real).to_bytes();
    let out_name = a.out_alias.as_ref().map_or(a.out_mint.key(), |x| x.real).to_bytes();
    let expected = {
        let info = t.to_account_info();
        let data = info.try_borrow_data()?;
        let body = &data[Template::BODY_OFFSET..];
        let req = render::Request {
            in_mint: &in_name,
            out_mint: &out_name,
            in_amount,
            min_out,
            in_decimals: a.in_mint.decimals,
            out_decimals: a.out_mint.decimals,
        };
        let values = render::slot_values(body, &req, &entry.params, hint.as_ref()).map_err(|e| match e {
            render::RenderError::SameMint => error!(GuardError::SameMint),
            render::RenderError::NotApplicable => error!(GuardError::NotApplicable),
            render::RenderError::BadHint => error!(GuardError::BadHint),
            render::RenderError::Decimals => error!(GuardError::Decimals),
            render::RenderError::Deviation => error!(GuardError::BadPolicy),
            render::RenderError::BadTemplate => error!(GuardError::BadTemplate),
        })?;
        render::source_id(body, &values).map_err(|_| error!(GuardError::BadTemplate))?
    };
    let (family, template_version, variant) = (t.family, t.version, t.variant);
    let (min_signatures, max_future_drift_s, max_attestation_age_s) =
        (params.min_signatures, params.max_future_drift_s, params.max_attestation_age_s);

    // 4. A canonical Molpha registry, live now.
    {
        let registry = RegistryAccount::load(&a.registry).map_err(|e| {
            msg!("molpha verifier: {}", e.code());
            error!(GuardError::InvalidRegistry)
        })?;
        let canonical = Pubkey::create_program_address(
            &[REGISTRY_SEED_PREFIX, &registry.version().to_le_bytes(), &[registry.bump()]],
            &MOLPHA_PROGRAM_ID,
        )
        .map_err(|_| error!(GuardError::InvalidRegistry))?;
        require!(canonical == a.registry.key() && registry.is_active_at(now), GuardError::InvalidRegistry);
    }

    // 5. This request, enough node signers, a pass.
    let payload = &attestation.payload;
    require!(payload.source_id == expected, GuardError::WrongSource);
    require!(
        payload.signatures_required >= min_signatures
            && node_signers(&attestation.signature.signers_bitmap) >= u32::from(min_signatures),
        GuardError::BelowMinSignatures
    );
    let mut pass = [0u8; 32];
    pass[31] = OUTCOME_PASS;
    if payload.value != pass {
        msg!("guard: outcome {}", payload.value[31]);
        return err!(GuardError::CheckBlocked);
    }

    // 6. Fresh, not ahead of the clock beyond the drift, and newer than the last one used.
    let round_secs = i64::try_from(payload.timestamp_secs()).unwrap_or(i64::MAX);
    require!(round_secs <= now.saturating_add(i64::from(max_future_drift_s)), GuardError::TimestampInFuture);
    require!(now.saturating_sub(round_secs) <= i64::from(max_attestation_age_s), GuardError::AttestationStale);
    require!(payload.timestamp > a.policy.last_attestation_ms, GuardError::AttestationReplayed);

    verify_attestation(&attestation, &a.registry, Some(&coalition_key)).map_err(|e| {
        msg!("molpha verifier: {}", e.code());
        error!(GuardError::InvalidAttestation)
    })?;

    // 7. Bracket: this is the policy's only guarded_open, called top-level, with one later
    // top-level guarded_close for the same policy.
    check_bracket(&a.instructions.to_account_info(), &policy_key)?;

    // 8. Record the open swap, then lend.
    let open = OpenSwap {
        in_mint: a.in_mint.key(),
        out_mint: a.out_mint.key(),
        agent_in: a.agent_in.key(),
        agent_out: a.agent_out.key(),
        in_amount,
        min_out,
        agent_in_before: a.agent_in.amount,
        agent_out_before: a.agent_out.amount,
    };
    let seeds: &[&[u8]] = &[VAULT_SEED, policy_key.as_ref(), &[a.policy.vault_bump]];
    transfer_checked(
        CpiContext::new_with_signer(
            a.in_token_program.key(),
            TransferChecked {
                from: a.vault_in.to_account_info(),
                mint: a.in_mint.to_account_info(),
                to: a.agent_in.to_account_info(),
                authority: a.vault.to_account_info(),
            },
            &[seeds],
        ),
        in_amount,
        a.in_mint.decimals,
    )?;

    let in_mint = a.in_mint.key();
    let out_mint = a.out_mint.key();
    let policy = &mut ctx.accounts.policy;
    policy.day = day;
    policy.swaps_today = swaps_today + 1;
    policy.last_attestation_ms = payload.timestamp;
    policy.open = Some(open);

    emit!(SwapOpened {
        policy: policy_key,
        source_id: expected,
        timestamp_ms: payload.timestamp,
        family,
        template_version,
        variant,
        in_mint,
        out_mint,
        in_amount,
        min_out,
    });
    Ok(())
}

/// Set node bits (`[0, NODE_SLOTS)`) of a 256-bit big-endian signers bitmap: its last 8 bytes.
pub(crate) fn node_signers(bitmap: &[u8; 32]) -> u32 {
    const _: () = assert!(NODE_SLOTS == 64);
    let mut low = [0u8; 8];
    low.copy_from_slice(&bitmap[32 - NODE_SLOTS / 8..]);
    u64::from_be_bytes(low).count_ones()
}

/// Both instructions name the policy as their second account.
const POLICY_ACCOUNT_INDEX: usize = 1;

fn check_bracket(sysvar: &AccountInfo, policy: &Pubkey) -> Result<()> {
    let current = usize::from(load_current_index_checked(sysvar)?);
    let open_disc = crate::instruction::GuardedOpen::DISCRIMINATOR;
    let close_disc = crate::instruction::GuardedClose::DISCRIMINATOR;
    let mut opens = 0u32;
    let mut closes_after = 0u32;
    let mut i = 0usize;
    while let Ok(ix) = load_instruction_at_checked(i, sysvar) {
        let ours =
            ix.program_id == crate::ID && ix.accounts.get(POLICY_ACCOUNT_INDEX).map(|m| &m.pubkey) == Some(policy);
        if ours && ix.data.starts_with(open_disc) {
            // The top-level instruction at our index must be this call, not a CPI from it.
            require!(opens == 0 && i == current, GuardError::BadBracket);
            opens += 1;
        } else if ours && ix.data.starts_with(close_disc) {
            require!(i > current, GuardError::BadBracket);
            closes_after += 1;
        }
        i += 1;
    }
    require!(opens == 1 && closes_after == 1, GuardError::BadBracket);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::node_signers;

    #[test]
    fn node_signers_ignores_provider_bits() {
        let mut bm = [0u8; 32];
        bm[31] = 0b1_0110;
        assert_eq!(node_signers(&bm), 3);
        bm[23] = 0b1;
        bm[0] = 0x80;
        assert_eq!(node_signers(&bm), 3);
    }
}
