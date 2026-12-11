#!/usr/bin/env bash
# Create a Guard policy with the default checks and print its address (for the gateway's
# GUARD_SPONSOR_POLICIES). Needs init.sh to have published the templates. A plan only, unless --yes.
#   POLICY_OWNER_KEYPAIR=~/keys/owner.json scripts/deploy/policy.sh --id 1 [--agent <pubkey>] [--yes]
# Options: --id, --agent, --min-signatures, --max-age-s, --max-drift-s, --max-swaps-per-day.
source "$(dirname "$0")/lib.sh"
[[ -n "${POLICY_OWNER_KEYPAIR:-}" ]] || die "set POLICY_OWNER_KEYPAIR to the policy owner's keypair file"
export RPC_URL CU_PRICE EXPECTED_PROGRAM_ID POLICY_OWNER_KEYPAIR
exec node "$ROOT/packages/admin/src/policy.ts" "$@"
