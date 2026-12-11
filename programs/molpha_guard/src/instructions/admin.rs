use anchor_lang::prelude::*;
use anchor_spl::token_interface::Mint;
use solana_keccak_hasher::hashv;

use crate::{constants::*, errors::GuardError, render, state::*};

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + GuardConfig::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, GuardConfig>,
    pub system_program: Program<'info, System>,
}

pub fn init_config(ctx: Context<InitConfig>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    c.admin = ctx.accounts.admin.key();
    c.curator = ctx.accounts.admin.key();
    c.paused = false;
    c.bump = ctx.bumps.config;
    Ok(())
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, GuardConfig>,
}

pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
    ctx.accounts.config.paused = paused;
    Ok(())
}

pub fn set_admin(ctx: Context<AdminOnly>, admin: Pubkey) -> Result<()> {
    ctx.accounts.config.admin = admin;
    Ok(())
}

pub fn set_curator(ctx: Context<AdminOnly>, curator: Pubkey) -> Result<()> {
    ctx.accounts.config.curator = curator;
    Ok(())
}

#[derive(Accounts)]
#[instruction(family: u16, version: u32, variant: u8, len: u32)]
pub struct InitTemplate<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, GuardConfig>,
    #[account(
        init,
        payer = admin,
        space = Template::BODY_OFFSET + len as usize,
        seeds = [TEMPLATE_SEED, &family.to_le_bytes(), &version.to_le_bytes(), &[variant]],
        bump,
    )]
    pub template: Account<'info, Template>,
    pub system_program: Program<'info, System>,
}

pub fn init_template(ctx: Context<InitTemplate>, family: u16, version: u32, variant: u8, len: u32) -> Result<()> {
    require!(family != 0 && (render::HEADER_LEN as u32..=MAX_TEMPLATE_LEN).contains(&len), GuardError::BadTemplate);
    let t = &mut ctx.accounts.template;
    t.family = family;
    t.version = version;
    t.variant = variant;
    t.finalized = false;
    t.bump = ctx.bumps.template;
    t.len = len;
    Ok(())
}

#[derive(Accounts)]
pub struct EditTemplate<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, GuardConfig>,
    #[account(
        mut,
        seeds = [TEMPLATE_SEED, &template.family.to_le_bytes(), &template.version.to_le_bytes(), &[template.variant]],
        bump = template.bump,
        constraint = !template.finalized @ GuardError::TemplateFinalized,
    )]
    pub template: Account<'info, Template>,
}

pub fn write_template(ctx: Context<EditTemplate>, offset: u32, bytes: Vec<u8>) -> Result<()> {
    let len = ctx.accounts.template.len as usize;
    let start = offset as usize;
    let end = start.checked_add(bytes.len()).ok_or(GuardError::TemplateOverflow)?;
    require!(end <= len, GuardError::TemplateOverflow);
    let info = ctx.accounts.template.to_account_info();
    let mut data = info.try_borrow_mut_data()?;
    data[Template::BODY_OFFSET + start..Template::BODY_OFFSET + end].copy_from_slice(&bytes);
    Ok(())
}

/// Publishes the template once its bytes hash to what the TS generator produced and parse as a
/// template of the account's family and variant. Immutable afterwards: a policy pins a version.
pub fn finalize_template(ctx: Context<EditTemplate>, keccak: [u8; 32]) -> Result<()> {
    let info = ctx.accounts.template.to_account_info();
    {
        let data = info.try_borrow_data()?;
        let body = &data[Template::BODY_OFFSET..];
        require!(hashv(&[body]).to_bytes() == keccak, GuardError::TemplateHash);
        let h = render::validate(body).map_err(|_| error!(GuardError::BadTemplate))?;
        let t = &ctx.accounts.template;
        require!(h.family == t.family && h.variant == t.variant, GuardError::BadTemplate);
    }
    ctx.accounts.template.finalized = true;
    Ok(())
}

#[derive(Accounts)]
#[instruction(family: u16, subject: Pubkey)]
pub struct SetHint<'info> {
    #[account(mut)]
    pub curator: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = curator)]
    pub config: Account<'info, GuardConfig>,
    #[account(
        init_if_needed,
        payer = curator,
        space = 8 + Hint::INIT_SPACE,
        seeds = [HINT_SEED, &family.to_le_bytes(), subject.as_ref()],
        bump,
    )]
    pub hint: Account<'info, Hint>,
    pub system_program: Program<'info, System>,
}

/// Creates or re-points a hint (a pump token that graduates moves to a new pool). The program
/// does not know what a family's keys mean; the curator vouches for them.
pub fn set_hint(
    ctx: Context<SetHint>,
    family: u16,
    subject: Pubkey,
    counter: Pubkey,
    keys: [Pubkey; 4],
    text0: String,
    text1: String,
) -> Result<()> {
    require!(
        family != 0
            && subject != counter
            && render::valid_hint_text(text0.as_bytes())
            && render::valid_hint_text(text1.as_bytes()),
        GuardError::BadHint
    );
    let h = &mut ctx.accounts.hint;
    h.family = family;
    h.subject = subject;
    h.counter = counter;
    h.keys = keys;
    h.text0 = text0;
    h.text1 = text1;
    h.bump = ctx.bumps.hint;
    Ok(())
}

#[derive(Accounts)]
pub struct RemoveHint<'info> {
    #[account(mut)]
    pub curator: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = curator)]
    pub config: Account<'info, GuardConfig>,
    #[account(
        mut,
        close = curator,
        seeds = [HINT_SEED, &hint.family.to_le_bytes(), hint.subject.as_ref()],
        bump = hint.bump,
    )]
    pub hint: Account<'info, Hint>,
}

pub fn remove_hint(_ctx: Context<RemoveHint>) -> Result<()> {
    Ok(())
}

#[derive(Accounts)]
pub struct SetAlias<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, GuardConfig>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        init_if_needed,
        payer = admin,
        space = 8 + MintAlias::INIT_SPACE,
        seeds = [ALIAS_SEED, mint.key().as_ref()],
        bump,
    )]
    pub alias: Account<'info, MintAlias>,
    pub system_program: Program<'info, System>,
}

/// Devnet demo: render `real` wherever this test mint trades. The admin vouches that `real` has
/// the test mint's decimals.
pub fn set_alias(ctx: Context<SetAlias>, real: Pubkey) -> Result<()> {
    let a = &mut ctx.accounts.alias;
    a.mint = ctx.accounts.mint.key();
    a.real = real;
    a.bump = ctx.bumps.alias;
    Ok(())
}
