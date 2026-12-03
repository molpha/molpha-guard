//! LiteSVM harness for Guard: the program, a Molpha `Registry` account at its canonical PDA
//! holding five test node keys, an aggregate-Schnorr signer for those keys, the published
//! templates from `vectors/render.json` (format v2), and a "venue" made of plain token transfers.

#![allow(clippy::result_large_err, clippy::too_many_arguments)]

use std::path::PathBuf;

use anchor_lang::prelude::{Clock, Pubkey};
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::{system_program, AccountDeserialize, InstructionData, ToAccountMetas};
use libsecp256k1::{curve::Scalar, PublicKey, SecretKey};
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata, TransactionResult};
use litesvm::LiteSVM;
use solana_account::Account;
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;

use molpha_guard::{
    constants::*,
    errors::GuardError,
    render,
    state::{CheckEntry, Hint, MintAlias, Policy, PolicyParams},
};
use molpha_verifier::{
    solana::{
        registry_account_len, PROGRAM_ID as MOLPHA_PROGRAM_ID, REGISTRY_DISCRIMINATOR, REGISTRY_MEMBER_LEN,
        REGISTRY_NODES_OFFSET, REGISTRY_SEED_PREFIX,
    },
    Attestation, AttestationPayload, CoalitionKey, SchnorrSignature,
};

pub const SOL: u64 = 1_000_000_000;
pub const TOKEN_PROGRAM_ID: Pubkey = Pubkey::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_PROGRAM_ID: Pubkey = Pubkey::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const INSTRUCTIONS_SYSVAR: Pubkey = anchor_lang::compat::solana_instructions_sysvar::ID;

/// Real mint addresses, so rendered sources name real tokens; the accounts are test mints.
pub const WSOL: Pubkey = Pubkey::from_str_const("So11111111111111111111111111111111111111112");
pub const USDC: Pubkey = Pubkey::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
pub const BONK: Pubkey = Pubkey::from_str_const("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263");
/// An unlisted pump token and a pool pairing it with SOL (shapes from the harness fixtures).
pub const CATBOY: Pubkey = Pubkey::from_str_const("7u5N2a6aRjL3EpmvFp5LL7dNBHqeC6EAhZ6MMsUspump");
pub const CAT_POOL: Pubkey = Pubkey::from_str_const("EvsNVnUzckXUndTwga3bDmKygQLbYDARAjHz6DikQp6b");

pub const REGISTRY_VERSION: u32 = 5;
pub const NODE_COUNT: usize = 5;
pub const TEMPLATE_VERSION: u32 = 1;
pub const FAMILY_AGG: u16 = 1;
pub const FAMILY_POOL: u16 = 2;
pub const T0: i64 = 1_796_238_000;

pub fn root(rel: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join(rel)
}

pub fn keccak(parts: &[&[u8]]) -> [u8; 32] {
    solana_keccak_hasher::hashv(parts).to_bytes()
}

// ---------------------------------------------------------------- signing

fn scalar(b: &[u8; 32]) -> Scalar {
    let mut s = Scalar::default();
    let _ = s.set_b32(b);
    s
}

pub fn node_secret(i: usize) -> Scalar {
    scalar(&keccak(&[b"guard-test-node", &[i as u8]]))
}

fn public(s: &Scalar) -> PublicKey {
    PublicKey::from_secret_key(&SecretKey::parse(&s.b32()).unwrap())
}

/// Registry-stored (x, y) of node `i`.
pub fn node_xy(i: usize) -> ([u8; 32], [u8; 32]) {
    let u = public(&node_secret(i)).serialize();
    (u[1..33].try_into().unwrap(), u[33..65].try_into().unwrap())
}

pub fn bitmap(nodes: &[usize]) -> [u8; 32] {
    let mut bm = [0u8; 32];
    for &i in nodes {
        bm[31 - i / 8] |= 1 << (i % 8);
    }
    bm
}

/// Aggregate Schnorr as the verifier checks it: with x = Σ x_i, X = xG, R = kG and
/// e = keccak(X.x || parity || msg || addr(R)) mod n, s = k + e·x; the verifier's ecrecover
/// yields s·G − e·X = R and compares its address to the commitment.
pub fn sign(payload: AttestationPayload, nodes: &[usize]) -> (Attestation, CoalitionKey) {
    let bm = bitmap(nodes);
    let msg = molpha_verifier::message::compute_message_hash(&payload, bm);
    let mut x = Scalar::default();
    for &i in nodes {
        x += node_secret(i);
    }
    let xc = public(&x).serialize_compressed();
    let k = scalar(&keccak(&[b"guard-test-nonce", &msg]));
    let r = public(&k).serialize();
    let commitment: [u8; 20] = keccak(&[&r[1..]])[12..].try_into().unwrap();
    let e = scalar(&keccak(&[&xc[1..], &[xc[0] & 1], &msg, &commitment]));
    let s = k + e * x;
    let signers: Vec<_> = nodes.iter().map(|&i| node_xy(i)).collect();
    (
        Attestation { payload, signature: SchnorrSignature { agg_sig_s: s.b32(), commitment, signers_bitmap: bm } },
        molpha_verifier::coalition_key(&signers).unwrap(),
    )
}

pub fn outcome(code: u8) -> [u8; 32] {
    let mut v = [0u8; 32];
    v[31] = code;
    v
}

// ---------------------------------------------------------------- accounts

pub fn registry_pda(version: u32) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[REGISTRY_SEED_PREFIX, &version.to_le_bytes()], &MOLPHA_PROGRAM_ID)
}

pub fn registry_data(version: u32, bump: u8) -> Vec<u8> {
    let mut d = vec![0u8; registry_account_len(NODE_COUNT)];
    d[..8].copy_from_slice(&REGISTRY_DISCRIMINATOR);
    // grace_active_until 0 (current), active_from 0
    d[24..28].copy_from_slice(&version.to_le_bytes());
    d[28] = NODE_COUNT as u8;
    d[29] = 0; // providers
    d[30] = 2; // redundancy buffer
    d[31] = bump;
    for i in 0..NODE_COUNT {
        let off = REGISTRY_NODES_OFFSET + i * REGISTRY_MEMBER_LEN;
        d[off] = 0xa0;
        d[off + 31] = i as u8 + 1;
        let (x, y) = node_xy(i);
        d[off + 32..off + 64].copy_from_slice(&x);
        d[off + 64..off + 96].copy_from_slice(&y);
    }
    d
}

pub fn mint_account(decimals: u8) -> Account {
    let mut d = vec![0u8; 82];
    d[0..4].copy_from_slice(&1u32.to_le_bytes());
    d[4..36].copy_from_slice(Pubkey::new_unique().as_ref());
    d[44] = decimals;
    d[45] = 1;
    Account { lamports: SOL, data: d, owner: TOKEN_PROGRAM_ID, executable: false, rent_epoch: 0 }
}

pub fn token_account(owner: &Pubkey, mint: &Pubkey, amount: u64) -> Account {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1;
    Account { lamports: SOL / 100, data: d, owner: TOKEN_PROGRAM_ID, executable: false, rent_epoch: 0 }
}

pub fn spl_transfer(from: &Pubkey, to: &Pubkey, authority: &Pubkey, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*from, false),
            AccountMeta::new(*to, false),
            AccountMeta::new_readonly(*authority, true),
        ],
        data,
    }
}

pub fn set_cu_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction {
        program_id: Pubkey::from_str_const("ComputeBudget111111111111111111111111111111"),
        accounts: vec![],
        data,
    }
}

// ---------------------------------------------------------------- PDAs and instructions

pub fn config_pda() -> Pubkey {
    Pubkey::find_program_address(&[CONFIG_SEED], &molpha_guard::ID).0
}
pub fn template_pda(family: u16, version: u32, variant: u8) -> Pubkey {
    Pubkey::find_program_address(
        &[TEMPLATE_SEED, &family.to_le_bytes(), &version.to_le_bytes(), &[variant]],
        &molpha_guard::ID,
    )
    .0
}
pub fn policy_pda(owner: &Pubkey, id: u64) -> Pubkey {
    Pubkey::find_program_address(&[POLICY_SEED, owner.as_ref(), &id.to_le_bytes()], &molpha_guard::ID).0
}
pub fn vault_pda(policy: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[VAULT_SEED, policy.as_ref()], &molpha_guard::ID).0
}
pub fn hint_pda(family: u16, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[HINT_SEED, &family.to_le_bytes(), mint.as_ref()], &molpha_guard::ID).0
}
pub fn alias_pda(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[ALIAS_SEED, mint.as_ref()], &molpha_guard::ID).0
}

fn ix(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction { program_id: molpha_guard::ID, accounts: accounts.to_account_metas(None), data: data.data() }
}

pub const AGG_PARAMS: [u32; 8] = [150, 1000, 60, 1_000_000, 10, 0, 0, 0];
pub const POOL_PARAMS: [u32; 8] = [150, 1000, 60, 50_000, 200, 10, 0, 0];

/// The aggregate first, the pool family as the fallback for unlisted mints.
pub fn default_params() -> PolicyParams {
    PolicyParams {
        checks: vec![
            CheckEntry { family: FAMILY_AGG, template_version: TEMPLATE_VERSION, params: AGG_PARAMS },
            CheckEntry { family: FAMILY_POOL, template_version: TEMPLATE_VERSION, params: POOL_PARAMS },
        ],
        min_signatures: 3,
        max_attestation_age_s: 45,
        max_future_drift_s: 30,
        max_swaps_per_day: 10,
    }
}

/// One swap request and the accounts it moves between.
#[derive(Clone, Copy)]
pub struct Swap {
    pub in_mint: Pubkey,
    pub out_mint: Pubkey,
    pub in_amount: u64,
    pub min_out: u64,
    /// The policy entry the agent runs, and the hint account it supplies.
    pub family: u16,
    pub hint: Option<Pubkey>,
    pub in_alias: Option<Pubkey>,
    pub out_alias: Option<Pubkey>,
}

pub struct Env {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub owner: Keypair,
    pub agent: Keypair,
    /// The counterparty of the "venue": holds both tokens, signs its leg.
    pub maker: Keypair,
    pub registry: Pubkey,
    pub policy: Pubkey,
    pub vault: Pubkey,
    pub templates: Vec<(render::Header, Vec<u8>)>,
}

impl Env {
    pub fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(molpha_guard::ID, root("target/deploy/molpha_guard.so"))
            .expect("build the program first: `anchor build`");
        let (registry, bump) = registry_pda(REGISTRY_VERSION);
        svm.set_account(
            registry,
            Account {
                lamports: SOL,
                data: registry_data(REGISTRY_VERSION, bump),
                owner: MOLPHA_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
        let [admin, owner, agent, maker] = [(); 4].map(|_| Keypair::new());
        for k in [&admin, &owner, &agent, &maker] {
            svm.airdrop(&k.pubkey(), 100 * SOL).unwrap();
        }
        let policy = policy_pda(&owner.pubkey(), 1);
        let vault = vault_pda(&policy);

        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(root("vectors/render.json")).unwrap()).unwrap();
        let templates = v["templates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                let body = hex::decode(t["bodyHex"].as_str().unwrap()).unwrap();
                (render::validate(&body).unwrap(), body)
            })
            .collect();

        let mut env = Env { svm, admin, owner, agent, maker, registry, policy, vault, templates };
        env.set_time(T0);
        for (mint, dec) in [(WSOL, 9), (USDC, 6), (BONK, 5), (CATBOY, 6)] {
            env.svm.set_account(mint, mint_account(dec)).unwrap();
        }
        env.publish_templates();
        let (owner_k, agent_k) = (env.owner.insecure_clone(), env.agent.pubkey());
        env.ok(
            &[ix(
                molpha_guard::accounts::InitPolicy {
                    owner: owner_k.pubkey(),
                    policy,
                    vault,
                    system_program: system_program::ID,
                },
                molpha_guard::instruction::InitPolicy { id: 1, agent: agent_k, params: default_params() },
            )],
            &[&owner_k],
        );
        env
    }

    fn publish_templates(&mut self) {
        let admin = self.admin.insecure_clone();
        let a = admin.pubkey();
        self.ok(
            &[ix(
                molpha_guard::accounts::InitConfig {
                    admin: a,
                    config: config_pda(),
                    system_program: system_program::ID,
                },
                molpha_guard::instruction::InitConfig {},
            )],
            &[&admin],
        );
        for (h, body) in self.templates.clone() {
            let template = template_pda(h.family, TEMPLATE_VERSION, h.variant);
            self.ok(
                &[ix(
                    molpha_guard::accounts::InitTemplate {
                        admin: a,
                        config: config_pda(),
                        template,
                        system_program: system_program::ID,
                    },
                    molpha_guard::instruction::InitTemplate {
                        family: h.family,
                        version: TEMPLATE_VERSION,
                        variant: h.variant,
                        len: body.len() as u32,
                    },
                )],
                &[&admin],
            );
            for (n, chunk) in body.chunks(900).enumerate() {
                self.ok(
                    &[ix(
                        molpha_guard::accounts::EditTemplate { admin: a, config: config_pda(), template },
                        molpha_guard::instruction::WriteTemplate { offset: (n * 900) as u32, bytes: chunk.to_vec() },
                    )],
                    &[&admin],
                );
            }
            self.ok(
                &[ix(
                    molpha_guard::accounts::EditTemplate { admin: a, config: config_pda(), template },
                    molpha_guard::instruction::FinalizeTemplate { keccak: keccak(&[&body]) },
                )],
                &[&admin],
            );
        }
    }

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn set_time(&mut self, unix: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp = unix;
        clock.slot += 1;
        self.svm.set_sysvar(&clock);
    }

    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionResult {
        let mut all = vec![set_cu_limit(1_400_000)];
        all.extend_from_slice(ixs);
        let msg = Message::new(&all, Some(&signers[0].pubkey()));
        let tx = Transaction::new(signers, msg, self.svm.latest_blockhash());
        let r = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        r
    }

    #[track_caller]
    pub fn ok(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionMetadata {
        match self.send(ixs, signers) {
            Ok(m) => m,
            Err(f) => panic!("transaction failed: {:?}\n{}", f.err, f.meta.logs.join("\n")),
        }
    }

    pub fn account(&self, key: &Pubkey) -> Option<Account> {
        self.svm.get_account(key)
    }

    pub fn policy_state(&self) -> Policy {
        Policy::try_deserialize(&mut &self.account(&self.policy).unwrap().data[..]).unwrap()
    }

    pub fn token_amount(&self, key: &Pubkey) -> u64 {
        u64::from_le_bytes(self.account(key).unwrap().data[64..72].try_into().unwrap())
    }

    /// Token account owned by `owner` at a deterministic address for (owner, mint).
    pub fn token(&mut self, owner: &Pubkey, mint: &Pubkey, amount: u64) -> Pubkey {
        let key = Pubkey::find_program_address(&[b"test-token", owner.as_ref(), mint.as_ref()], &Pubkey::default()).0;
        self.svm.set_account(key, token_account(owner, mint, amount)).unwrap();
        key
    }

    pub fn token_of(&self, owner: &Pubkey, mint: &Pubkey) -> Pubkey {
        Pubkey::find_program_address(&[b"test-token", owner.as_ref(), mint.as_ref()], &Pubkey::default()).0
    }

    pub fn decimals(&self, mint: &Pubkey) -> u8 {
        self.account(mint).unwrap().data[44]
    }

    fn rendered_mint(&self, m: &Pubkey, alias: Option<Pubkey>) -> [u8; 32] {
        match alias {
            Some(a) => MintAlias::try_deserialize(&mut &self.account(&a).unwrap().data[..]).unwrap().real.to_bytes(),
            None => m.to_bytes(),
        }
    }

    pub fn hint_state(&self, key: &Pubkey) -> Option<Hint> {
        self.account(key).map(|a| Hint::try_deserialize(&mut &a.data[..]).unwrap())
    }

    /// The variant of `s.family` whose applicability holds with the supplied hint, as a router
    /// picks it; 0 when none does (the program then refuses).
    pub fn variant_of(&self, s: &Swap) -> u8 {
        let (in_name, out_name) =
            (self.rendered_mint(&s.in_mint, s.in_alias), self.rendered_mint(&s.out_mint, s.out_alias));
        let hint = s.hint.and_then(|k| self.hint_state(&k));
        let view = hint.as_ref().map(|h| h.render());
        let req = render::Request {
            in_mint: &in_name,
            out_mint: &out_name,
            in_amount: 1,
            min_out: 1,
            in_decimals: 0,
            out_decimals: 0,
        };
        self.templates
            .iter()
            .filter(|(h, _)| h.family == s.family)
            .find(|(h, _)| render::applies(h, &req, view.as_ref()))
            .map_or(0, |(h, _)| h.variant)
    }

    /// The source id the program expects for `s` under the current policy.
    pub fn expected_source_id(&self, s: &Swap) -> [u8; 32] {
        let (in_name, out_name) =
            (self.rendered_mint(&s.in_mint, s.in_alias), self.rendered_mint(&s.out_mint, s.out_alias));
        let variant = self.variant_of(s);
        let (_, body) = self.templates.iter().find(|(h, _)| h.family == s.family && h.variant == variant).unwrap();
        let hint = s.hint.and_then(|k| self.hint_state(&k));
        let req = render::Request {
            in_mint: &in_name,
            out_mint: &out_name,
            in_amount: s.in_amount,
            min_out: s.min_out,
            in_decimals: self.decimals(&s.in_mint),
            out_decimals: self.decimals(&s.out_mint),
        };
        let policy = self.policy_state();
        let entry = policy.params.checks.iter().find(|e| e.family == s.family).expect("family in the policy");
        let values =
            render::slot_values(body, &req, &entry.params, hint.as_ref().map(|h| h.render()).as_ref()).unwrap();
        render::source_id(body, &values).unwrap()
    }

    pub fn attest(&self, s: &Swap, value: u8, timestamp_ms: u64, nodes: &[usize]) -> (Attestation, CoalitionKey) {
        sign(
            AttestationPayload {
                value: outcome(value),
                source_id: self.expected_source_id(s),
                registry_version: REGISTRY_VERSION,
                timestamp: timestamp_ms,
                signatures_required: nodes.len() as u8,
            },
            nodes,
        )
    }

    pub fn open_ix(&self, s: &Swap, att: Attestation, ck: CoalitionKey) -> Instruction {
        let variant = self.variant_of(s);
        let agent = self.agent.pubkey();
        ix(
            molpha_guard::accounts::GuardedOpen {
                agent,
                policy: self.policy,
                config: config_pda(),
                vault: self.vault,
                in_mint: s.in_mint,
                out_mint: s.out_mint,
                vault_in: self.token_of(&self.vault, &s.in_mint),
                agent_in: self.token_of(&agent, &s.in_mint),
                agent_out: self.token_of(&agent, &s.out_mint),
                in_token_program: TOKEN_PROGRAM_ID,
                out_token_program: TOKEN_PROGRAM_ID,
                template: template_pda(s.family, TEMPLATE_VERSION, variant),
                registry: self.registry,
                instructions: INSTRUCTIONS_SYSVAR,
                hint: s.hint,
                in_alias: s.in_alias,
                out_alias: s.out_alias,
            },
            molpha_guard::instruction::GuardedOpen {
                in_amount: s.in_amount,
                min_out: s.min_out,
                attestation: att,
                coalition_key: ck,
            },
        )
    }

    pub fn close_ix(&self, s: &Swap) -> Instruction {
        let agent = self.agent.pubkey();
        ix(
            molpha_guard::accounts::GuardedClose {
                agent,
                policy: self.policy,
                vault: self.vault,
                in_mint: s.in_mint,
                out_mint: s.out_mint,
                vault_in: self.token_of(&self.vault, &s.in_mint),
                vault_out: self.token_of(&self.vault, &s.out_mint),
                agent_in: self.token_of(&agent, &s.in_mint),
                agent_out: self.token_of(&agent, &s.out_mint),
                in_token_program: TOKEN_PROGRAM_ID,
                out_token_program: TOKEN_PROGRAM_ID,
            },
            molpha_guard::instruction::GuardedClose {},
        )
    }

    /// The venue: the agent pays `spend` of the input to the maker, the maker pays `out` back.
    pub fn venue_ixs(&self, s: &Swap, spend: u64, out: u64) -> Vec<Instruction> {
        let (agent, maker) = (self.agent.pubkey(), self.maker.pubkey());
        vec![
            spl_transfer(&self.token_of(&agent, &s.in_mint), &self.token_of(&maker, &s.in_mint), &agent, spend),
            spl_transfer(&self.token_of(&maker, &s.out_mint), &self.token_of(&agent, &s.out_mint), &maker, out),
        ]
    }

    /// Funds the vault's input, the maker's output, and empty agent accounts for a swap.
    pub fn fund(&mut self, s: &Swap, vault_in: u64) {
        let (agent, maker, vault) = (self.agent.pubkey(), self.maker.pubkey(), self.vault);
        self.token(&vault, &s.in_mint, vault_in);
        self.token(&vault, &s.out_mint, 0);
        self.token(&agent, &s.in_mint, 0);
        self.token(&agent, &s.out_mint, 0);
        self.token(&maker, &s.in_mint, 0);
        self.token(&maker, &s.out_mint, u64::MAX / 4);
    }

    pub fn set_hint_ix(
        &self,
        curator: &Pubkey,
        family: u16,
        subject: Pubkey,
        counter: Pubkey,
        keys: [Pubkey; 4],
        text0: &str,
        text1: &str,
    ) -> Instruction {
        ix(
            molpha_guard::accounts::SetHint {
                curator: *curator,
                config: config_pda(),
                hint: hint_pda(family, &subject),
                system_program: system_program::ID,
            },
            molpha_guard::instruction::SetHint {
                family,
                subject,
                counter,
                keys,
                text0: text0.into(),
                text1: text1.into(),
            },
        )
    }

    /// A cg.pool hint for an unlisted mint pinned to a pool (as `guardcheck.PoolHint` builds it).
    pub fn pool_hint_ix(&self, unlisted: Pubkey, pool: Pubkey, base: Pubkey, quote: Pubkey) -> Instruction {
        let (counter, field) = if unlisted == base {
            (quote, "quote_token_price_base_token")
        } else {
            (base, "base_token_price_quote_token")
        };
        self.set_hint_ix(
            &self.admin.pubkey(),
            FAMILY_POOL,
            unlisted,
            counter,
            [pool, base, quote, Pubkey::default()],
            field,
            "",
        )
    }

    pub fn remove_hint_ix(&self, curator: &Pubkey, family: u16, subject: &Pubkey) -> Instruction {
        ix(
            molpha_guard::accounts::RemoveHint {
                curator: *curator,
                config: config_pda(),
                hint: hint_pda(family, subject),
            },
            molpha_guard::instruction::RemoveHint {},
        )
    }

    pub fn admin_ix(&self, data: impl InstructionData) -> Instruction {
        ix(molpha_guard::accounts::AdminOnly { admin: self.admin.pubkey(), config: config_pda() }, data)
    }

    pub fn set_alias_ix(&self, mint: Pubkey, real: Pubkey) -> Instruction {
        ix(
            molpha_guard::accounts::SetAlias {
                admin: self.admin.pubkey(),
                config: config_pda(),
                mint,
                alias: alias_pda(&mint),
                system_program: system_program::ID,
            },
            molpha_guard::instruction::SetAlias { real },
        )
    }

    pub fn owner_ix(&self, data: impl InstructionData) -> Instruction {
        ix(molpha_guard::accounts::OwnerOnly { owner: self.owner.pubkey(), policy: self.policy }, data)
    }

    pub fn withdraw_ix(&self, mint: Pubkey, destination: Pubkey, amount: u64) -> Instruction {
        ix(
            molpha_guard::accounts::Withdraw {
                owner: self.owner.pubkey(),
                policy: self.policy,
                vault: self.vault,
                mint,
                vault_token: self.token_of(&self.vault, &mint),
                destination,
                token_program: TOKEN_PROGRAM_ID,
            },
            molpha_guard::instruction::Withdraw { amount },
        )
    }
}

impl Default for Env {
    fn default() -> Self {
        Self::new()
    }
}

pub fn custom_code(f: &FailedTransactionMetadata) -> Option<u32> {
    match f.err {
        TransactionError::InstructionError(_, InstructionError::Custom(c)) => Some(c),
        _ => None,
    }
}

#[track_caller]
pub fn expect_err(r: TransactionResult, err: GuardError) {
    let want = anchor_lang::error::ERROR_CODE_OFFSET + err as u32;
    match r {
        Ok(_) => panic!("expected {err:?}, transaction succeeded"),
        Err(f) => {
            assert_eq!(custom_code(&f), Some(want), "expected {err:?}, got {:?}\n{}", f.err, f.meta.logs.join("\n"))
        }
    }
}

#[track_caller]
pub fn expect_anchor_err(r: TransactionResult, code: anchor_lang::error::ErrorCode) {
    match r {
        Ok(_) => panic!("expected {code:?}, transaction succeeded"),
        Err(f) => assert_eq!(
            custom_code(&f),
            Some(code as u32),
            "expected {code:?}, got {:?}\n{}",
            f.err,
            f.meta.logs.join("\n")
        ),
    }
}

/// Compute units the Guard program itself reported for each of its top-level invocations.
pub fn guard_cu(meta: &TransactionMetadata) -> Vec<u64> {
    let tag = format!("Program {} consumed ", molpha_guard::ID);
    meta.logs.iter().filter_map(|l| l.strip_prefix(&tag)).filter_map(|r| r.split(' ').next()?.parse().ok()).collect()
}

pub fn tx_size(env: &Env, ixs: &[Instruction], signers: &[&Keypair]) -> usize {
    let mut all = vec![set_cu_limit(1_400_000)];
    all.extend_from_slice(ixs);
    let msg = Message::new(&all, Some(&signers[0].pubkey()));
    let tx = Transaction::new(signers, msg, env.svm.latest_blockhash());
    1 + 64 * tx.signatures.len() + tx.message.serialize().len()
}
