#!/usr/bin/env bash
# Curated hints (set_hint / remove_hint, signed by the curator). Without options, lists the hints.
# A plan and a simulation only, unless --yes.
#   scripts/deploy/hint.sh --unlisted <mint> --pool <pool address> [--yes]     # a cg.pool pin, base/quote from GeckoTerminal
#   scripts/deploy/hint.sh --family N --subject <mint> --counter <mint> [--key K]... [--text T]... [--yes]
#   scripts/deploy/hint.sh --remove --family N --subject <mint> [--yes]
# Key: CURATOR_KEYPAIR, else ADMIN_KEYPAIR or DEPLOYER_KEYPAIR (init makes the admin curator).
source "$(dirname "$0")/lib.sh"
export RPC_URL CU_PRICE EXPECTED_PROGRAM_ID
exec node "$ROOT/packages/admin/src/hint.ts" "$@"
