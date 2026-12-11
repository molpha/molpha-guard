//! Account bytes the program writes, for the Go decoders (`go/guardcheck/accounts.go`).
//!
//! `GUARD_WRITE_ACCOUNTS=1 cargo test -p guard-tests --test accounts` runs a scenario in LiteSVM and
//! writes `vectors/accounts.json`: each account's data with the fields Anchor reads from it. Without
//! the variable the test checks that the committed bytes still deserialize, in today's layout, to
//! the committed fields, so a layout change fails here until the file is regenerated.

#![allow(clippy::result_large_err)]

use anchor_lang::prelude::Pubkey;
use anchor_lang::{AccountDeserialize, AccountSerialize};
use guard_tests::*;
use molpha_guard::state::{GuardConfig, Hint, MintAlias, OpenSwap, Policy, Template};
use serde_json::{json, Value};
use solana_signer::Signer;

const PATH: &str = "vectors/accounts.json";

fn b58(k: &Pubkey) -> String {
    k.to_string()
}

fn fields(kind: &str, data: &[u8]) -> Value {
    let d = &mut &data[..];
    match kind {
        "config" => {
            let c = GuardConfig::try_deserialize(d).unwrap();
            json!({ "admin": b58(&c.admin), "curator": b58(&c.curator), "paused": c.paused, "bump": c.bump })
        }
        "template" => {
            let t = Template::try_deserialize(d).unwrap();
            let body = &data[Template::BODY_OFFSET..Template::BODY_OFFSET + t.len as usize];
            json!({
                "family": t.family, "version": t.version, "variant": t.variant, "finalized": t.finalized,
                "bump": t.bump, "len": t.len, "bodyKeccak": format!("0x{}", hex::encode(keccak(&[body]))),
            })
        }
        "hint" => {
            let h = Hint::try_deserialize(d).unwrap();
            json!({
                "family": h.family, "subject": b58(&h.subject), "counter": b58(&h.counter),
                "keys": h.keys.iter().map(b58).collect::<Vec<_>>(), "texts": [h.text0, h.text1], "bump": h.bump,
            })
        }
        "alias" => {
            let a = MintAlias::try_deserialize(d).unwrap();
            json!({ "mint": b58(&a.mint), "real": b58(&a.real), "bump": a.bump })
        }
        "policy" => {
            let p = Policy::try_deserialize(d).unwrap();
            json!({
                "owner": b58(&p.owner), "id": p.id.to_string(), "agent": b58(&p.agent), "paused": p.paused,
                "bump": p.bump, "vaultBump": p.vault_bump,
                "checks": p.params.checks.iter().map(|e| json!({
                    "family": e.family, "templateVersion": e.template_version, "params": e.params,
                })).collect::<Vec<_>>(),
                "minSignatures": p.params.min_signatures,
                "maxAttestationAgeS": p.params.max_attestation_age_s,
                "maxFutureDriftS": p.params.max_future_drift_s,
                "maxSwapsPerDay": p.params.max_swaps_per_day,
                "day": p.day.to_string(), "swapsToday": p.swaps_today,
                "lastAttestationMs": p.last_attestation_ms.to_string(),
                "open": p.open.map(|o| json!({
                    "inMint": b58(&o.in_mint), "outMint": b58(&o.out_mint),
                    "agentIn": b58(&o.agent_in), "agentOut": b58(&o.agent_out),
                    "inAmount": o.in_amount.to_string(), "minOut": o.min_out.to_string(),
                    "agentInBefore": o.agent_in_before.to_string(), "agentOutBefore": o.agent_out_before.to_string(),
                })),
            })
        }
        _ => unreachable!(),
    }
}

fn generate() -> Value {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();

    // A hint, a devnet alias and one completed swap, so counters and the replay mark are set.
    let hint = env.pool_hint_ix(CATBOY, CAT_POOL, CATBOY, WSOL);
    env.ok(&[hint], &[&admin]);
    let test_usdc = Pubkey::new_unique();
    env.svm.set_account(test_usdc, mint_account(6)).unwrap();
    let alias = env.set_alias_ix(test_usdc, USDC);
    env.ok(&[alias], &[&admin]);
    let s = Swap {
        in_mint: WSOL,
        out_mint: USDC,
        in_amount: SOL,
        min_out: 150_000_000,
        family: FAMILY_AGG,
        hint: None,
        in_alias: None,
        out_alias: None,
    };
    env.fund(&s, 10 * SOL);
    let att = env.attest(&s, 1, T0 as u64 * 1000 - 2_000, &[0, 1, 2]);
    let mut ixs = vec![env.open_ix(&s, att.0, att.1)];
    ixs.extend(env.venue_ixs(&s, s.in_amount, 151_000_000));
    ixs.push(env.close_ix(&s));
    let (a, m) = (env.agent.insecure_clone(), env.maker.insecure_clone());
    env.ok(&ixs, &[&a, &m]);

    let mut out = Vec::new();
    let mut push = |kind: &str, key: Pubkey, data: Vec<u8>, note: &str| {
        out.push(json!({ "kind": kind, "note": note, "address": b58(&key), "dataHex": hex::encode(&data), "fields": fields(kind, &data) }));
    };
    push("config", config_pda(), env.account(&config_pda()).unwrap().data, "written by init_config");
    for (family, variant) in [(FAMILY_AGG, 0u8), (FAMILY_POOL, 3)] {
        let k = template_pda(family, TEMPLATE_VERSION, variant);
        push("template", k, env.account(&k).unwrap().data, "written by init/write/finalize_template");
    }
    let k = hint_pda(FAMILY_POOL, &CATBOY);
    push("hint", k, env.account(&k).unwrap().data, "written by set_hint");
    let k = alias_pda(&test_usdc);
    push("alias", k, env.account(&k).unwrap().data, "written by set_alias");
    let policy = env.policy;
    let data = env.account(&policy).unwrap().data;
    push("policy", policy, data.clone(), "written by init_policy and one guarded_open/guarded_close");

    // The record guarded_open leaves for guarded_close (never at rest on chain: same layout, set here).
    let mut p = Policy::try_deserialize(&mut &data[..]).unwrap();
    p.open = Some(OpenSwap {
        in_mint: WSOL,
        out_mint: USDC,
        agent_in: env.token_of(&env.agent.pubkey(), &WSOL),
        agent_out: env.token_of(&env.agent.pubkey(), &USDC),
        in_amount: SOL,
        min_out: 150_000_000,
        agent_in_before: 7,
        agent_out_before: u64::MAX,
    });
    let mut open = Vec::new();
    p.try_serialize(&mut open).unwrap();
    open.resize(data.len(), 0);
    push("policy", policy, open, "the same policy with an open swap, serialized by Anchor");

    json!({
        "comment": "Account data as the Guard program writes it (LiteSVM), with the fields Anchor reads. Generated by tests/tests/accounts.rs; regenerate with GUARD_WRITE_ACCOUNTS=1 after a layout change.",
        "programId": molpha_guard::ID.to_string(),
        "accounts": out,
    })
}

#[test]
fn account_vectors() {
    let path = root(PATH);
    if std::env::var_os("GUARD_WRITE_ACCOUNTS").is_some() {
        let v = generate();
        std::fs::write(&path, serde_json::to_string_pretty(&v).unwrap() + "\n").unwrap();
        return;
    }
    let v: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("generate with GUARD_WRITE_ACCOUNTS=1")).unwrap();
    for acc in v["accounts"].as_array().unwrap() {
        let kind = acc["kind"].as_str().unwrap();
        let data = hex::decode(acc["dataHex"].as_str().unwrap()).unwrap();
        assert_eq!(fields(kind, &data), acc["fields"], "{kind} {}: regenerate {PATH}", acc["address"]);
    }
}
