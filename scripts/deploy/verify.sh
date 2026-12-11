#!/usr/bin/env bash
# Check what is deployed: owner, upgrade authority, and that the on-chain bytes are the local build.
#   scripts/deploy/verify.sh
source "$(dirname "$0")/lib.sh"
FAILED=0
echo "Verify: $EXPECTED_PROGRAM_ID on $(rpc_host)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

solana program show --url "$RPC_URL" "$EXPECTED_PROGRAM_ID" >"$tmp/show" 2>&1 || die "program not found: $(cat "$tmp/show")"
sed 's/^/  /' "$tmp/show"
solana program dump --url "$RPC_URL" "$EXPECTED_PROGRAM_ID" "$tmp/deployed.so" >/dev/null
local_size="$(file_size "$PROGRAM_SO")"
# Program data may be longer than the binary (padding from extensions): compare the prefix and
# require the rest to be zero.
head -c "$local_size" "$tmp/deployed.so" >"$tmp/prefix.so"
if cmp -s "$tmp/prefix.so" "$PROGRAM_SO"; then
  tail_nonzero="$(tail -c +$((local_size + 1)) "$tmp/deployed.so" | tr -d '\0' | wc -c | tr -d ' ')"
  [[ "$tail_nonzero" == 0 ]] && ok "on-chain bytes = local build (sha256 $(sha256_of "$PROGRAM_SO"))" \
    || fail "on-chain program has extra non-zero bytes after the local build"
else
  fail "on-chain bytes differ from $PROGRAM_SO (deployed sha256 of prefix $(sha256_of "$tmp/prefix.so"))"
fi
if [[ -n "${DEPLOYER_KEYPAIR:-}" && -f "${DEPLOYER_KEYPAIR:-}" ]]; then
  authority="$(awk -F': *' '/^Authority/{print $2}' "$tmp/show")"
  [[ "$authority" == "$(solana-keygen pubkey "$DEPLOYER_KEYPAIR")" ]] && ok "upgrade authority is the deployer" \
    || fail "upgrade authority is $authority, not the deployer"
fi
[[ $FAILED == 0 ]] && echo "Verified." || { echo "Verification FAILED."; exit 1; }
