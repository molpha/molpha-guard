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

#[derive(Accounts)]
#[instruction(version: u32, shape: u8, len: u32)]
pub struct InitTemplate<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, GuardConfig>,
    #[account(
        init,
        payer = admin,
        space = Template::BODY_OFFSET + len as usize,
        seeds = [TEMPLATE_SEED, &version.to_le_bytes(), &[shape]],
        bump,
    )]
    pub template: Account<'info, Template>,
    pub system_program: Program<'info, System>,
}

pub fn init_template(ctx: Context<InitTemplate>, version: u32, shape: u8, len: u32) -> Result<()> {
    require!(
        shape <= render::SHAPE_POOL_XOUT_Y && (7..=MAX_TEMPLATE_LEN).contains(&len),
        GuardError::BadTemplate
    );
    let t = &mut ctx.accounts.template;
    t.version = version;
    t.shape = shape;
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
        seeds = [TEMPLATE_SEED, &template.version.to_le_bytes(), &[template.shape]],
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
/// template of the account's shape. Immutable afterwards: a policy pins a version.
pub fn finalize_template(ctx: Context<EditTemplate>, keccak: [u8; 32]) -> Result<()> {
    let info = ctx.accounts.template.to_account_info();
    {
        let data = info.try_borrow_data()?;
        let body = &data[Template::BODY_OFFSET..];
        require!(hashv(&[body]).to_bytes() == keccak, GuardError::TemplateHash);
        let (shape, _) = render::validate(body).map_err(|_| error!(GuardError::BadTemplate))?;
        require!(shape == ctx.accounts.template.shape, GuardError::BadTemplate);
    }
    ctx.accounts.template.finalized = true;
    Ok(())
}

#[derive(Accounts)]
#[instruction(unlisted: Pubkey)]
pub struct SetPin<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, GuardConfig>,
    #[account(
        init_if_needed,
        payer = admin,
        space = 8 + PoolPin::INIT_SPACE,
        seeds = [PIN_SEED, unlisted.as_ref()],
        bump,
    )]
    pub pin: Account<'info, PoolPin>,
    pub system_program: Program<'info, System>,
}

/// Creates or re-points a pin (a pump token that graduates moves to a new pool).
pub fn set_pin(ctx: Context<SetPin>, unlisted: Pubkey, pool: Pubkey, base: Pubkey, quote: Pubkey) -> Result<()> {
    require!(
        base != quote && (unlisted == base || unlisted == quote),
        GuardError::BadPin
    );
    let p = &mut ctx.accounts.pin;
    p.unlisted = unlisted;
    p.pool = pool;
    p.base = base;
    p.quote = quote;
    p.bump = ctx.bumps.pin;
    Ok(())
}

#[derive(Accounts)]
pub struct RemovePin<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, GuardConfig>,
    #[account(mut, close = admin, seeds = [PIN_SEED, pin.unlisted.as_ref()], bump = pin.bump)]
    pub pin: Account<'info, PoolPin>,
}

pub fn remove_pin(_ctx: Context<RemovePin>) -> Result<()> {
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
