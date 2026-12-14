#!/usr/bin/env bash
# Devnet mint aliases (set_alias, signed by the Guard admin): a test mint renders as its mainnet
# counterpart, so the nodes can price it. Without --mint, lists the aliases. A plan and a
# simulation only, unless --yes.
#   ADMIN_KEYPAIR=~/keys/admin.json scripts/deploy/alias.sh [--mint <test mint> --real <mainnet mint>] [--real-decimals N] [--yes]
# ADMIN_KEYPAIR defaults to DEPLOYER_KEYPAIR (init makes the deployer admin).
source "$(dirname "$0")/lib.sh"
export RPC_URL CU_PRICE EXPECTED_PROGRAM_ID
exec node "$ROOT/packages/admin/src/alias.ts" "$@"
