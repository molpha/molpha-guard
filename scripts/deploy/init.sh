#!/usr/bin/env bash
# Initialize the deployed Guard program: config (deployer = admin and curator), optional curator,
# and every template of vectors/render.json at TEMPLATE_VERSION (default 1). Idempotent; a plan
# only, unless --yes.
#   DEPLOYER_KEYPAIR=~/keys/deployer.json scripts/deploy/init.sh [--yes]
#   GUARD_CURATOR=<pubkey> ...   hands hint curation to another key
source "$(dirname "$0")/lib.sh"
require_deployer
export RPC_URL CU_PRICE EXPECTED_PROGRAM_ID DEPLOYER_KEYPAIR
exec node "$ROOT/packages/admin/src/init.ts" "$@"
