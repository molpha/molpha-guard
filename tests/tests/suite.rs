//! Guard end to end in LiteSVM: open, a venue, close; every refusal spec §7.3 and plan B4 list.

#![allow(clippy::result_large_err)]

use anchor_lang::prelude::Pubkey;
use anchor_lang::AccountDeserialize;
use guard_tests::*;
use molpha_guard::{
    errors::GuardError,
    state::{CheckEntry, PolicyParams},
};
use solana_signer::Signer;

const MS: u64 = 1000;

fn sol_usdc() -> Swap {
    Swap {
        in_mint: WSOL,
        out_mint: USDC,
        in_amount: SOL,
        min_out: 150_000_000,
        family: FAMILY_AGG,
        hint: None,
        in_alias: None,
        out_alias: None,
    }
}

fn fresh_ts() -> u64 {
    T0 as u64 * MS - 2_000
}

/// open + venue + close for `s`, with the venue paying `out`.
fn run(
    env: &mut Env,
    s: &Swap,
    att: (molpha_verifier::Attestation, molpha_verifier::CoalitionKey),
    out: u64,
) -> litesvm::types::TransactionResult {
    let mut ixs = vec![env.open_ix(s, att.0, att.1)];
    ixs.extend(env.venue_ixs(s, s.in_amount, out));
    ixs.push(env.close_ix(s));
    let (agent, maker) = (env.agent.insecure_clone(), env.maker.insecure_clone());
    env.send(&ixs, &[&agent, &maker])
}

#[test]
fn pass_lends_and_collects() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);

    let mut ixs = vec![env.open_ix(&s, att.0.clone(), att.1)];
    ixs.extend(env.venue_ixs(&s, s.in_amount, 151_000_000));
    ixs.push(env.close_ix(&s));
    let (agent, maker) = (env.agent.insecure_clone(), env.maker.insecure_clone());
    let size = tx_size(&env, &ixs, &[&agent, &maker]);
    let meta = env.ok(&ixs, &[&agent, &maker]);

    let vault = env.vault;
    assert_eq!(env.token_amount(&env.token_of(&vault, &WSOL)), 9 * SOL);
    assert_eq!(env.token_amount(&env.token_of(&vault, &USDC)), 151_000_000);
    assert_eq!(env.token_amount(&env.token_of(&agent.pubkey(), &WSOL)), 0);
    assert_eq!(env.token_amount(&env.token_of(&agent.pubkey(), &USDC)), 0);
    let p = env.policy_state();
    assert!(p.open.is_none());
    assert_eq!(p.swaps_today, 1);
    assert_eq!(p.last_attestation_ms, fresh_ts());

    let cu = guard_cu(&meta);
    println!(
        "agg, 3 signers: guarded_open {} CU, guarded_close {} CU, tx total {} CU, legacy tx {} bytes",
        cu[0], cu[1], meta.compute_units_consumed, size
    );
}

#[test]
fn five_signers_cost() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2, 3, 4]);
    let mut ixs = vec![env.open_ix(&s, att.0, att.1)];
    ixs.extend(env.venue_ixs(&s, s.in_amount, 151_000_000));
    ixs.push(env.close_ix(&s));
    let (agent, maker) = (env.agent.insecure_clone(), env.maker.insecure_clone());
    let meta = env.ok(&ixs, &[&agent, &maker]);
    println!("agg, 5 signers: guarded_open {} CU", guard_cu(&meta)[0]);
}

#[test]
fn keeps_the_agents_own_funds() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let agent = env.agent.pubkey();
    env.token(&agent, &WSOL, 3 * SOL);
    env.token(&agent, &USDC, 7_000_000);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);
    // The venue takes only half the loan: the rest goes back to the vault.
    let mut ixs = vec![env.open_ix(&s, att.0, att.1)];
    ixs.extend(env.venue_ixs(&s, SOL / 2, 150_000_000));
    ixs.push(env.close_ix(&s));
    let (a, m) = (env.agent.insecure_clone(), env.maker.insecure_clone());
    env.ok(&ixs, &[&a, &m]);
    let vault = env.vault;
    assert_eq!(env.token_amount(&env.token_of(&vault, &WSOL)), 10 * SOL - SOL / 2);
    assert_eq!(env.token_amount(&env.token_of(&vault, &USDC)), 150_000_000);
    assert_eq!(env.token_amount(&env.token_of(&agent, &WSOL)), 3 * SOL);
    assert_eq!(env.token_amount(&env.token_of(&agent, &USDC)), 7_000_000);
}

#[test]
fn every_block_code_refuses() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    for code in [0u8, 2, 3, 4, 5] {
        let att = env.attest(&s, code, fresh_ts() + u64::from(code) * 100, &[0, 1, 2]);
        expect_err(run(&mut env, &s, att, 151_000_000), GuardError::CheckBlocked);
    }
}

#[test]
fn short_delivery_reverts_everything() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);
    expect_err(run(&mut env, &s, att, 149_999_999), GuardError::ShortOutput);
    let vault = env.vault;
    assert_eq!(env.token_amount(&env.token_of(&vault, &WSOL)), 10 * SOL);
    assert_eq!(env.policy_state().swaps_today, 0);
}

#[test]
fn freshness_window() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let t0 = T0 as u64 * MS;
    let att = env.attest(&s, 1, t0 - 46 * MS, &[0, 1, 2]);
    expect_err(run(&mut env, &s, att, 151_000_000), GuardError::AttestationStale);
    let att = env.attest(&s, 1, t0 + 31 * MS, &[0, 1, 2]);
    expect_err(run(&mut env, &s, att, 151_000_000), GuardError::TimestampInFuture);
    // The edges pass: 45 s old, and 30 s ahead of a lagging chain clock.
    let att = env.attest(&s, 1, t0 - 45 * MS, &[0, 1, 2]);
    run(&mut env, &s, att, 151_000_000).unwrap();
    let att = env.attest(&s, 1, t0 + 30 * MS, &[0, 1, 2]);
    run(&mut env, &s, att, 151_000_000).unwrap();
}

#[test]
fn one_attestation_opens_one_swap() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);
    run(&mut env, &s, att.clone(), 151_000_000).unwrap();
    env.set_time(T0 + 1);
    expect_err(run(&mut env, &s, att, 151_000_000), GuardError::AttestationReplayed);
    // An older round, even unused, is refused too: rounds must move forward.
    let older = env.attest(&s, 1, fresh_ts() - 100, &[0, 1, 2]);
    expect_err(run(&mut env, &s, older, 151_000_000), GuardError::AttestationReplayed);
}

#[test]
fn attestation_binds_the_exact_request() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);

    let bigger = Swap { in_amount: 2 * SOL, ..s };
    expect_err(run(&mut env, &bigger, att.clone(), 301_000_000), GuardError::WrongSource);
    let looser = Swap { min_out: 100_000_000, ..s };
    expect_err(run(&mut env, &looser, att.clone(), 151_000_000), GuardError::WrongSource);
    let other_mint = Swap { out_mint: BONK, ..s };
    env.fund(&other_mint, 10 * SOL);
    expect_err(run(&mut env, &other_mint, att.clone(), 151_000_000), GuardError::WrongSource);

    // The thresholds are in the source too: loosening the policy voids the attestation.
    let mut params: PolicyParams = default_params();
    params.checks[0].params[0] = 500;
    let owner = env.owner.insecure_clone();
    let up = env.owner_ix(molpha_guard::instruction::UpdatePolicy { params });
    env.ok(&[up], &[&owner]);
    env.fund(&s, 10 * SOL);
    expect_err(run(&mut env, &s, att, 151_000_000), GuardError::WrongSource);
}

#[test]
fn signature_and_quorum() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1]);
    expect_err(run(&mut env, &s, att, 151_000_000), GuardError::BelowMinSignatures);

    let (mut att, ck) = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);
    att.signature.agg_sig_s[31] ^= 1;
    expect_err(run(&mut env, &s, (att, ck), 151_000_000), GuardError::InvalidAttestation);

    // A bitmap naming a node that did not sign.
    let (mut att, _) = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);
    att.signature.signers_bitmap = bitmap(&[0, 1, 3]);
    let ck = molpha_verifier::coalition_key(&[node_xy(0), node_xy(1), node_xy(3)]).unwrap();
    expect_err(run(&mut env, &s, (att, ck), 151_000_000), GuardError::InvalidAttestation);
}

#[test]
fn registry_must_be_canonical_and_live() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);

    // A copy of the registry at another address, owned by the Molpha program.
    let fake = Pubkey::new_unique();
    let acc = env.account(&env.registry).unwrap();
    env.svm.set_account(fake, acc.clone()).unwrap();
    let mut ixs = vec![env.open_ix(&s, att.0.clone(), att.1)];
    ixs[0].accounts[12].pubkey = fake;
    ixs.extend(env.venue_ixs(&s, s.in_amount, 151_000_000));
    ixs.push(env.close_ix(&s));
    let (a, m) = (env.agent.insecure_clone(), env.maker.insecure_clone());
    expect_err(env.send(&ixs, &[&a, &m]), GuardError::InvalidRegistry);

    // The real registry after its grace window ended.
    let mut retired = acc;
    retired.data[8..16].copy_from_slice(&(T0 - 10).to_le_bytes());
    let reg = env.registry;
    env.svm.set_account(reg, retired).unwrap();
    expect_err(run(&mut env, &s, att, 151_000_000), GuardError::InvalidRegistry);
}

#[test]
fn bracket_rules() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let (a, m) = (env.agent.insecure_clone(), env.maker.insecure_clone());

    // No close: the agent would keep the loan.
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);
    let mut ixs = vec![env.open_ix(&s, att.0.clone(), att.1)];
    ixs.extend(env.venue_ixs(&s, s.in_amount, 151_000_000));
    expect_err(env.send(&ixs, &[&a, &m]), GuardError::BadBracket);

    // Close before open.
    let mut ixs = vec![env.close_ix(&s), env.open_ix(&s, att.0.clone(), att.1)];
    ixs.extend(env.venue_ixs(&s, s.in_amount, 151_000_000));
    expect_err(env.send(&ixs, &[&a, &m]), GuardError::NotOpen);

    // Two opens for the policy.
    let att2 = env.attest(&s, 1, fresh_ts() + 100, &[0, 1, 2]);
    let mut ixs = vec![env.open_ix(&s, att.0.clone(), att.1), env.open_ix(&s, att2.0, att2.1)];
    ixs.extend(env.venue_ixs(&s, s.in_amount, 151_000_000));
    ixs.push(env.close_ix(&s));
    expect_err(env.send(&ixs, &[&a, &m]), GuardError::BadBracket);

    // Two closes.
    let mut ixs = vec![env.open_ix(&s, att.0.clone(), att.1)];
    ixs.extend(env.venue_ixs(&s, s.in_amount, 151_000_000));
    ixs.push(env.close_ix(&s));
    ixs.push(env.close_ix(&s));
    expect_err(env.send(&ixs, &[&a, &m]), GuardError::BadBracket);

    // A close is not an open: a lone close finds nothing to settle.
    expect_err(env.send(&[env.close_ix(&s)], &[&a]), GuardError::NotOpen);
}

#[test]
fn only_the_agent_and_only_when_live() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);

    let intruder = solana_keypair::Keypair::new();
    env.svm.airdrop(&intruder.pubkey(), SOL).unwrap();
    let mut open = env.open_ix(&s, att.0.clone(), att.1);
    open.accounts[0].pubkey = intruder.pubkey();
    expect_anchor_err(env.send(&[open], &[&intruder]), anchor_lang::error::ErrorCode::ConstraintHasOne);

    let owner = env.owner.insecure_clone();
    let pause = env.owner_ix(molpha_guard::instruction::PausePolicy { paused: true });
    env.ok(&[pause], &[&owner]);
    expect_err(run(&mut env, &s, att.clone(), 151_000_000), GuardError::PolicyPaused);
    let unpause = env.owner_ix(molpha_guard::instruction::PausePolicy { paused: false });
    env.ok(&[unpause], &[&owner]);

    let mut params = default_params();
    params.max_swaps_per_day = 1;
    let up = env.owner_ix(molpha_guard::instruction::UpdatePolicy { params });
    env.ok(&[up], &[&owner]);
    let (params_after, att) = (env.policy_state().params, env.attest(&s, 1, fresh_ts(), &[0, 1, 2]));
    assert_eq!(params_after.max_swaps_per_day, 1);
    run(&mut env, &s, att, 151_000_000).unwrap();
    let att = env.attest(&s, 1, fresh_ts() + 100, &[0, 1, 2]);
    expect_err(run(&mut env, &s, att, 151_000_000), GuardError::DailyLimit);
    // The next day the count resets.
    env.set_time(T0 + 86_400);
    let att = env.attest(&s, 1, (T0 as u64 + 86_400) * MS - 1_000, &[0, 1, 2]);
    run(&mut env, &s, att, 151_000_000).unwrap();
}

#[test]
fn hinted_pool_for_an_unlisted_token() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let hint = env.pool_hint_ix(CATBOY, CAT_POOL, CATBOY, WSOL);
    env.ok(&[hint], &[&admin]);
    let s = Swap {
        in_mint: CATBOY,
        out_mint: WSOL,
        in_amount: 5_000_000_000,
        min_out: SOL / 10,
        family: FAMILY_POOL,
        hint: Some(hint_pda(FAMILY_POOL, &CATBOY)),
        in_alias: None,
        out_alias: None,
    };
    assert_eq!(env.variant_of(&s), 0); // pool_xin_yq
    env.fund(&s, 100_000_000_000);
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);
    let mut ixs = vec![env.open_ix(&s, att.0.clone(), att.1)];
    ixs.extend(env.venue_ixs(&s, s.in_amount, SOL / 10));
    ixs.push(env.close_ix(&s));
    let (a, m) = (env.agent.insecure_clone(), env.maker.insecure_clone());
    let meta = env.ok(&ixs, &[&a, &m]);
    println!("cg.pool pool_xin_yq, 3 signers: guarded_open {} CU", guard_cu(&meta)[0]);

    // The aggregate entry also applies to the same swap, but renders another source.
    let agg = Swap { family: FAMILY_AGG, hint: None, ..s };
    let att = env.attest(&s, 1, fresh_ts() + 100, &[0, 1, 2]);
    expect_err(run(&mut env, &agg, att, SOL / 10), GuardError::WrongSource);

    // A hinted template needs its hint.
    let unhinted = Swap { hint: None, ..s };
    let att = env.attest(&s, 1, fresh_ts() + 200, &[0, 1, 2]);
    expect_err(run(&mut env, &unhinted, att, SOL / 10), GuardError::NotApplicable);

    // A hint published for another family does not count for this one.
    let wrong = env.set_hint_ix(
        &admin.pubkey(),
        FAMILY_AGG,
        CATBOY,
        WSOL,
        [CAT_POOL, CATBOY, WSOL, Pubkey::default()],
        "quote_token_price_base_token",
        "",
    );
    env.ok(&[wrong], &[&admin]);
    let cross = Swap { hint: Some(hint_pda(FAMILY_AGG, &CATBOY)), ..s };
    let att = env.attest(&s, 1, fresh_ts() + 300, &[0, 1, 2]);
    let mut open = env.open_ix(&cross, att.0, att.1);
    open.accounts[11].pubkey = template_pda(FAMILY_POOL, TEMPLATE_VERSION, 0);
    let mut ixs = vec![open];
    ixs.extend(env.venue_ixs(&s, s.in_amount, SOL / 10));
    ixs.push(env.close_ix(&s));
    expect_err(env.send(&ixs, &[&a, &m]), GuardError::BadHint);

    // USDC -> CATBOY through the CATBOY/SOL pool: X bought, Y is not the pool's counter.
    let s2 = Swap { in_mint: USDC, out_mint: CATBOY, in_amount: 100_000_000, min_out: 1_000_000, ..s };
    assert_eq!(env.variant_of(&s2), 3); // pool_xout_y
    env.fund(&s2, 1_000_000_000);
    let att = env.attest(&s2, 1, fresh_ts() + 400, &[0, 1, 2]);
    let mut ixs = vec![env.open_ix(&s2, att.0, att.1)];
    ixs.extend(env.venue_ixs(&s2, s2.in_amount, 1_000_000));
    ixs.push(env.close_ix(&s2));
    let meta = env.ok(&ixs, &[&a, &m]);
    println!("cg.pool pool_xout_y, 3 signers: guarded_open {} CU", guard_cu(&meta)[0]);
}

#[test]
fn only_the_policys_checks_apply() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let owner = env.owner.insecure_clone();
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);

    // The owner drops the aggregate: its template no longer opens swaps.
    let mut params = default_params();
    params.checks.remove(0);
    let up = env.owner_ix(molpha_guard::instruction::UpdatePolicy { params });
    env.ok(&[up], &[&owner]);
    let mut ixs = vec![env.open_ix(&s, att.0, att.1)];
    ixs.extend(env.venue_ixs(&s, s.in_amount, 151_000_000));
    ixs.push(env.close_ix(&s));
    let (a, m) = (env.agent.insecure_clone(), env.maker.insecure_clone());
    expect_err(env.send(&ixs, &[&a, &m]), GuardError::TemplateNotInPolicy);

    // Plans the program refuses: none, five, a repeated (family, version), a family 0, p0 >= 10000.
    let mut bad: Vec<PolicyParams> = Vec::new();
    let mut p = default_params();
    p.checks.clear();
    bad.push(p);
    let mut p = default_params();
    p.checks =
        vec![p.checks[0]; 1].into_iter().chain((2..6).map(|f| CheckEntry { family: f, ..p.checks[0] })).collect();
    assert_eq!(p.checks.len(), 5);
    bad.push(p);
    let mut p = default_params();
    p.checks[1] = CheckEntry { params: POOL_PARAMS, ..p.checks[0] };
    bad.push(p);
    let mut p = default_params();
    p.checks[1].family = 0;
    bad.push(p);
    let mut p = default_params();
    p.checks[1].params[0] = 10_000;
    bad.push(p);
    for params in bad {
        let up = env.owner_ix(molpha_guard::instruction::UpdatePolicy { params });
        expect_err(env.send(&[up], &[&owner]), GuardError::BadPolicy);
    }
}

#[test]
fn the_curator_owns_hints() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let curator = solana_keypair::Keypair::new();
    env.svm.airdrop(&curator.pubkey(), SOL).unwrap();
    let set = env.admin_ix(molpha_guard::instruction::SetCurator { curator: curator.pubkey() });
    env.ok(&[set], &[&admin]);

    // The admin no longer sets hints; the curator does, and can re-point and remove them.
    let keys = [CAT_POOL, CATBOY, WSOL, Pubkey::default()];
    let by_admin =
        env.set_hint_ix(&admin.pubkey(), FAMILY_POOL, CATBOY, WSOL, keys, "quote_token_price_base_token", "");
    expect_anchor_err(env.send(&[by_admin], &[&admin]), anchor_lang::error::ErrorCode::ConstraintHasOne);
    let by_curator =
        env.set_hint_ix(&curator.pubkey(), FAMILY_POOL, CATBOY, WSOL, keys, "quote_token_price_base_token", "");
    env.ok(&[by_curator], &[&curator]);
    let moved = Pubkey::new_unique();
    let repoint = env.set_hint_ix(
        &curator.pubkey(),
        FAMILY_POOL,
        CATBOY,
        WSOL,
        [moved, CATBOY, WSOL, Pubkey::default()],
        "quote_token_price_base_token",
        "",
    );
    env.ok(&[repoint], &[&curator]);
    let h = env.hint_state(&hint_pda(FAMILY_POOL, &CATBOY)).unwrap();
    assert_eq!((h.family, h.subject, h.counter, h.keys[0]), (FAMILY_POOL, CATBOY, WSOL, moved));

    // Texts are plain identifiers; a hint names two different mints.
    let quote = env.set_hint_ix(&curator.pubkey(), FAMILY_POOL, BONK, WSOL, keys, "a\"b", "");
    expect_err(env.send(&[quote], &[&curator]), GuardError::BadHint);
    let long = env.set_hint_ix(&curator.pubkey(), FAMILY_POOL, BONK, WSOL, keys, &"a".repeat(33), "");
    expect_err(env.send(&[long], &[&curator]), GuardError::BadHint);
    let selfq = env.set_hint_ix(&curator.pubkey(), FAMILY_POOL, BONK, BONK, keys, "", "");
    expect_err(env.send(&[selfq], &[&curator]), GuardError::BadHint);

    let rm = env.remove_hint_ix(&curator.pubkey(), FAMILY_POOL, &CATBOY);
    env.ok(&[rm], &[&curator]);
    assert!(env.account(&hint_pda(FAMILY_POOL, &CATBOY)).is_none_or(|a| a.lamports == 0));
}

#[test]
fn devnet_alias_renders_the_real_mint() {
    let mut env = Env::new();
    let test_usdc = Pubkey::new_unique();
    env.svm.set_account(test_usdc, mint_account(6)).unwrap();
    let admin = env.admin.insecure_clone();
    let alias = env.set_alias_ix(test_usdc, USDC);
    env.ok(&[alias], &[&admin]);

    let aliased = Swap {
        in_mint: WSOL,
        out_mint: test_usdc,
        in_amount: SOL,
        min_out: 150_000_000,
        family: FAMILY_AGG,
        hint: None,
        in_alias: None,
        out_alias: Some(alias_pda(&test_usdc)),
    };
    // The attestation names real USDC: the same source as the real pair.
    assert_eq!(env.expected_source_id(&aliased), env.expected_source_id(&sol_usdc()));
    env.fund(&aliased, 10 * SOL);
    let att = env.attest(&aliased, 1, fresh_ts(), &[0, 1, 2]);
    run(&mut env, &aliased, att, 150_000_000).unwrap();

    // Without the alias the test mint renders as itself.
    let plain = Swap { out_alias: None, ..aliased };
    let att = env.attest(&aliased, 1, fresh_ts() + 100, &[0, 1, 2]);
    expect_err(run(&mut env, &plain, att, 150_000_000), GuardError::WrongSource);
}

#[test]
fn token_2022_transfer_fee_mint_is_refused() {
    let mut env = Env::new();
    let fee_mint = Pubkey::new_unique();
    let mut m = mint_account(6);
    m.owner = TOKEN_2022_PROGRAM_ID;
    m.data.resize(165, 0);
    m.data.push(1); // AccountType::Mint
    m.data.extend_from_slice(&1u16.to_le_bytes()); // TransferFeeConfig
    m.data.extend_from_slice(&108u16.to_le_bytes());
    m.data.extend_from_slice(&[0u8; 108]);
    env.svm.set_account(fee_mint, m).unwrap();
    let s = Swap {
        in_mint: fee_mint,
        out_mint: USDC,
        in_amount: 1_000_000,
        min_out: 1_000_000,
        family: FAMILY_AGG,
        hint: None,
        in_alias: None,
        out_alias: None,
    };
    env.fund(&s, 10_000_000);
    for owner in [env.vault, env.agent.pubkey()] {
        let k = env.token_of(&owner, &fee_mint);
        let mut acc = env.account(&k).unwrap();
        acc.owner = TOKEN_2022_PROGRAM_ID;
        env.svm.set_account(k, acc).unwrap();
    }
    let att = env.attest(&s, 1, fresh_ts(), &[0, 1, 2]);
    let mut open = env.open_ix(&s, att.0, att.1);
    open.accounts[9].pubkey = TOKEN_2022_PROGRAM_ID;
    let a = env.agent.insecure_clone();
    expect_err(env.send(&[open], &[&a]), GuardError::UnsupportedMint);
}

#[test]
fn owner_withdraws_and_templates_are_immutable() {
    let mut env = Env::new();
    let s = sol_usdc();
    env.fund(&s, 10 * SOL);
    let owner = env.owner.insecure_clone();
    let dest = env.token(&owner.pubkey(), &WSOL, 0);
    let w = env.withdraw_ix(WSOL, dest, 4 * SOL);
    env.ok(&[w], &[&owner]);
    assert_eq!(env.token_amount(&dest), 4 * SOL);

    // The agent cannot withdraw: the policy address is derived from the signer as owner.
    let agent = env.agent.insecure_clone();
    let mut w = env.withdraw_ix(WSOL, dest, SOL);
    w.accounts[0].pubkey = agent.pubkey();
    expect_anchor_err(env.send(&[w], &[&agent]), anchor_lang::error::ErrorCode::ConstraintSeeds);

    // A published template refuses writes.
    let admin = env.admin.insecure_clone();
    let t = template_pda(FAMILY_AGG, TEMPLATE_VERSION, 0);
    let write = anchor_lang::solana_program::instruction::Instruction {
        program_id: molpha_guard::ID,
        accounts: anchor_lang::ToAccountMetas::to_account_metas(
            &molpha_guard::accounts::EditTemplate { admin: admin.pubkey(), config: config_pda(), template: t },
            None,
        ),
        data: anchor_lang::InstructionData::data(&molpha_guard::instruction::WriteTemplate {
            offset: 0,
            bytes: vec![0],
        }),
    };
    expect_err(env.send(&[write], &[&admin]), GuardError::TemplateFinalized);
    let tpl = molpha_guard::state::Template::try_deserialize(&mut &env.account(&t).unwrap().data[..]).unwrap();
    assert!(tpl.finalized);
}
