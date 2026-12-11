#!/usr/bin/env bash
# Deploy (or upgrade) the Guard program. Runs preflight first; spends SOL only with --yes.
#   DEPLOYER_KEYPAIR=~/keys/deployer.json scripts/deploy/deploy.sh          # preflight + plan
#   DEPLOYER_KEYPAIR=~/keys/deployer.json scripts/deploy/deploy.sh --yes    # deploy
# Then initialize it: scripts/deploy/init.sh (config + templates), scripts/deploy/policy.sh.
source "$(dirname "$0")/lib.sh"
YES=0
[[ "${1:-}" == "--yes" ]] && YES=1

"$(dirname "$0")/preflight.sh"
require_deployer
deployer="$(solana-keygen pubkey "$DEPLOYER_KEYPAIR")"
so_size="$(file_size "$PROGRAM_SO")"

echo
echo "Plan"
echo "  program    $EXPECTED_PROGRAM_ID ($PROGRAM_KEYPAIR)"
echo "  binary     $PROGRAM_SO ($so_size bytes, sha256 $(sha256_of "$PROGRAM_SO"))"
echo "  deployer   $deployer (fee payer and upgrade authority)"
echo "  cluster    $(rpc_host)"
echo "  priority   $CU_PRICE micro-lamports/CU"
if [[ $YES == 0 ]]; then
  echo
  echo "Dry run. Re-run with --yes to deploy."
  exit 0
fi

echo
echo "Deploying…"
# If this is interrupted, the upload buffer keeps its SOL: `solana program show --buffers` lists it;
# re-run with `--buffer <BUFFER_ADDRESS>` to resume, or `solana program close <BUFFER>` to refund it.
solana program deploy "$PROGRAM_SO" \
  --url "$RPC_URL" \
  --keypair "$DEPLOYER_KEYPAIR" \
  --fee-payer "$DEPLOYER_KEYPAIR" \
  --upgrade-authority "$DEPLOYER_KEYPAIR" \
  --program-id "$PROGRAM_KEYPAIR" \
  --with-compute-unit-price "$CU_PRICE" \
  --max-sign-attempts 50 \
  --use-rpc

echo
"$(dirname "$0")/verify.sh"
