#!/usr/bin/env bash
# Read-only checks before deploying the Guard program. Spends nothing.
#   DEPLOYER_KEYPAIR=~/keys/deployer.json scripts/deploy/preflight.sh [--with-tests]
# Exits non-zero if anything that would make the deploy wrong or fail is off.
source "$(dirname "$0")/lib.sh"
FAILED=0
WITH_TESTS=0
[[ "${1:-}" == "--with-tests" ]] && WITH_TESTS=1

echo "Preflight: Guard → $(rpc_host)"

echo "Toolchain"
solana_v="$(solana --version | awk '{print $2}')"
anchor_v="$(anchor --version | awk '{print $2}')"
(( ${solana_v%%.*} >= SOLANA_MIN_DEPLOY_MAJOR )) && ok "solana-cli $solana_v (deploys sBPF v3)" \
  || fail "solana-cli $solana_v cannot parse a v3 ELF: deploy needs >= $SOLANA_MIN_DEPLOY_MAJOR.0 (set SOLANA_BIN_DIR to a 4.x bin dir)"
[[ "$anchor_v" == "1.2.1" ]] && ok "anchor $anchor_v" || fail "anchor $anchor_v, expected 1.2.1"

echo "Cluster"
genesis="$(solana genesis-hash --url "$RPC_URL")"
DEVNET=0
if [[ "$genesis" == "$DEVNET_GENESIS" ]]; then DEVNET=1; ok "devnet (genesis $genesis)"
else warn "not devnet: genesis $genesis (fine only for a local rehearsal)"; fi

echo "Program identity"
[[ -f "$PROGRAM_KEYPAIR" ]] || die "program keypair missing: $PROGRAM_KEYPAIR (it is the program address; restore it from your backup)"
kp_id="$(solana-keygen pubkey "$PROGRAM_KEYPAIR")"
src_id="$(sed -nE 's/^declare_id!\("([^"]+)"\);/\1/p' "$ROOT/programs/molpha_guard/src/lib.rs")"
toml_id="$(sed -nE '/^\[programs\.devnet\]/,/^\[/{s/^molpha_guard = "([^"]+)"/\1/p;}' "$ROOT/Anchor.toml")"
[[ -f "$PROGRAM_IDL" ]] || die "no $PROGRAM_IDL: run anchor build --arch $SBPF_ARCH"
idl_id="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$PROGRAM_IDL")"
vec_id="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["programId"])' "$ROOT/vectors/render.json")"
for pair in "keypair:$kp_id" "declare_id:$src_id" "Anchor.toml devnet:$toml_id" "target IDL:$idl_id" "vectors/render.json:$vec_id"; do
  name="${pair%%:*}"; id="${pair#*:}"
  [[ "$id" == "$EXPECTED_PROGRAM_ID" ]] && ok "$name = $id" || fail "$name = $id, expected $EXPECTED_PROGRAM_ID"
done

echo "Build"
[[ -f "$PROGRAM_SO" ]] || die "no $PROGRAM_SO: run anchor build --arch $SBPF_ARCH"
newest_src="$(find "$ROOT/programs" "$ROOT/Cargo.lock" -type f -newer "$PROGRAM_SO" | head -1)"
[[ -z "$newest_src" ]] && ok "molpha_guard.so ($(file_size "$PROGRAM_SO") bytes) is newer than every source" \
  || fail "source changed after the last build ($newest_src): run anchor build --arch $SBPF_ARCH"
sbpf="$(sbpf_version "$PROGRAM_SO")"
gate="$(sbpf_feature "$sbpf")"
simd0500="$(feature_state "$SIMD0500_FEATURE")"
if [[ "v$sbpf" != "$SBPF_ARCH" ]]; then
  fail "molpha_guard.so is sBPF v$sbpf, expected $SBPF_ARCH: run anchor build --arch $SBPF_ARCH"
elif [[ "$gate" == "unknown" ]]; then
  fail "molpha_guard.so has an unknown sBPF version ($sbpf)"
elif [[ -n "$gate" && "$(feature_state "$gate")" != "active" ]]; then
  fail "sBPF v$sbpf is not enabled on this cluster (feature $gate)"
elif (( sbpf < 3 )) && [[ "$simd0500" == "active" ]]; then
  fail "SIMD-0500 is active on this cluster: it refuses to deploy sBPF v$sbpf (needs v3)"
else
  ok "molpha_guard.so is sBPF v$sbpf, enabled on this cluster (SIMD-0500 $simd0500)"
fi
if [[ $WITH_TESTS == 1 ]]; then
  (cd "$ROOT" && cargo test --workspace --locked -q >/dev/null 2>&1) && ok "cargo test --workspace" || fail "cargo test --workspace failed"
  (cd "$ROOT" && pnpm -r test >/dev/null 2>&1) && ok "package tests" || fail "package tests failed"
fi

echo "Dependencies"
if [[ "$(account_owner "$MOLPHA_ID")" == "$BPF_UPGRADEABLE_LOADER" ]]; then
  ok "Molpha program $MOLPHA_ID (guarded_open verifies against its registry)"
elif [[ $DEVNET == 1 ]]; then
  fail "Molpha program $MOLPHA_ID not found on devnet"
else
  warn "Molpha program $MOLPHA_ID not on this cluster: guarded_open cannot verify here (deploy and init still work)"
fi

echo "Target and deployer"
require_deployer
deployer="$(solana-keygen pubkey "$DEPLOYER_KEYPAIR")"
ok "deployer $deployer"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
so_size="$(file_size "$PROGRAM_SO")"
if solana program show --url "$RPC_URL" "$EXPECTED_PROGRAM_ID" >"$tmp/show" 2>/dev/null; then
  authority="$(awk -F': *' '/^Authority/{print $2}' "$tmp/show")"
  data_len="$(awk -F': *' '/^Data Length/{print $2}' "$tmp/show" | awk '{print $1}')"
  [[ "$authority" == "$deployer" ]] && ok "already deployed: this is an UPGRADE (authority = deployer, data length $data_len)" \
    || fail "already deployed with upgrade authority $authority, not the deployer"
else
  ok "not deployed yet: this is a FIRST deploy"
fi
# Program data (exact size) + the upload buffer (refunded after) + ~0.05 SOL fees; init adds ~0.2 SOL
# of rent (config, five templates).
need_lamports=$(( $(rent_lamports $((so_size + 45))) * 2 + 250000000 ))
bal_lamports="$(solana balance --lamports --url "$RPC_URL" "$deployer" | awk '{print $1}')"
need_sol="$(python3 -c "print(f'{$need_lamports/1e9:.3f}')")"
bal_sol="$(python3 -c "print(f'{$bal_lamports/1e9:.3f}')")"
(( bal_lamports >= need_lamports )) && ok "deployer balance $bal_sol SOL ≥ $need_sol SOL needed (deploy + init)" \
  || fail "deployer balance $bal_sol SOL < $need_sol SOL needed (devnet faucet: solana airdrop / faucet.solana.com)"

echo
if [[ $FAILED == 0 ]]; then echo "Preflight passed."; else echo "Preflight FAILED: fix the items above."; exit 1; fi
