#!/usr/bin/env bash
# Shared settings for the deploy scripts. Source it; do not run it.
# Never echo key material: only public keys and paths are printed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RPC_URL="${RPC_URL:-https://api.devnet.solana.com}"
DEVNET_GENESIS="EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
PROGRAM_SO="${PROGRAM_SO:-$ROOT/target/deploy/molpha_guard.so}"
PROGRAM_KEYPAIR="${PROGRAM_KEYPAIR:-$ROOT/target/deploy/molpha_guard-keypair.json}"
PROGRAM_IDL="$ROOT/target/idl/molpha_guard.json"
EXPECTED_PROGRAM_ID="${EXPECTED_PROGRAM_ID:-GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg}"
# Fee payer and upgrade authority, and the Guard admin that init sets. Keep it outside the repository.
DEPLOYER_KEYPAIR="${DEPLOYER_KEYPAIR:-}"
# Priority fee for deploy and init transactions (micro-lamports per CU).
CU_PRICE="${CU_PRICE:-10000}"
# sBPF version to build: `anchor build --arch v3` (Anchor 1.2.1's default). Devnet runs Agave 4.5
# with SIMD-0500 active, which refuses to deploy or upgrade v0, v1 and v2.
SBPF_ARCH="v3"
# Deploying a v3 binary needs solana-cli >= 4.0: 3.x cannot parse the current v3 ELF. Builds may
# stay on the pinned 3.1.10; point the deploy scripts at a 4.x CLI with SOLANA_BIN_DIR
# (e.g. ~/.local/share/solana/install/releases/4.1.1/solana-release/bin).
if [[ -n "${SOLANA_BIN_DIR:-}" ]]; then
  [[ -x "$SOLANA_BIN_DIR/solana" ]] || { echo "SOLANA_BIN_DIR has no solana binary: $SOLANA_BIN_DIR" >&2; exit 1; }
  PATH="$SOLANA_BIN_DIR:$PATH"
fi
SOLANA_MIN_DEPLOY_MAJOR=4

# guarded_open verifies attestations against Molpha's registry under this program (the
# molpha-verifier crate has it built in).
MOLPHA_ID="MoLFzbM2hpKDGRmsbvB4vLdrNLHyZU8TkXQ1izbbtmB"
BPF_UPGRADEABLE_LOADER="BPFLoaderUpgradeab1e11111111111111111111111"

ok()   { printf '  \033[32mok\033[0m   %s\n' "$*"; }
warn() { printf '  \033[33mwarn\033[0m %s\n' "$*"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$*"; FAILED=1; }
die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# The RPC host only: an RPC URL may carry an API key.
rpc_host() { printf '%s' "$RPC_URL" | sed -E 's#^[a-z]+://([^/?]+).*#\1#'; }

# Rent-exempt minimum in lamports for an account of $1 bytes.
rent_lamports() { solana rent --lamports --url "$RPC_URL" "$1" | awk '/Rent-exempt/{print $3}'; }

# sBPF version of an ELF: the low byte of e_flags (offset 48).
sbpf_version() { python3 -c 'import struct,sys; print(struct.unpack_from("<I", open(sys.argv[1], "rb").read(52), 48)[0])' "$1"; }
# Feature gate that enables sBPF version $1 (v0 needs none), as in Agave >= 4.0.
sbpf_feature() {
  case "$1" in
    0) echo "" ;;
    1) echo "JE86WkYvTrzW8HgNmrHY7dFYpCmSptUpKupbo2AdQ9cG" ;;
    2) echo "F6UVKh1ujTEFK3en2SyAL3cdVnqko1FVEXWhmdLRu6WP" ;;
    3) echo "5cC3foj77CWun58pC51ebHFUWavHWKarWyR5UUik7dnC" ;;
    *) echo "unknown" ;;
  esac
}
# SIMD-0500: once active, the loader refuses to deploy, upgrade or finalize v0, v1 and v2.
SIMD0500_FEATURE="B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g"

# JSON-RPC call; prints the raw response.
rpc() { curl -s -X POST "$RPC_URL" -H 'content-type: application/json' -d "$1"; }

# Whether feature $1 is active on the cluster, read from its account. Prints "active", "pending" or "absent".
feature_state() {
  rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getAccountInfo\",\"params\":[\"$1\",{\"encoding\":\"base64\"}]}" \
    | python3 -c '
import base64, json, sys
v = json.load(sys.stdin)["result"]["value"]
if not v or v["owner"] != "Feature111111111111111111111111111111111111": print("absent"); sys.exit()
d = base64.b64decode(v["data"][0])
print("active" if len(d) >= 9 and d[0] == 1 else "pending")'
}

account_owner() {
  rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getAccountInfo\",\"params\":[\"$1\",{\"encoding\":\"base64\",\"dataSlice\":{\"offset\":0,\"length\":0}}]}" |
    python3 -c 'import sys,json; v=json.load(sys.stdin)["result"]["value"]; print(v["owner"] if v else "")'
}

file_size() { wc -c < "$1" | tr -d ' '; }
sha256_of() { shasum -a 256 "$1" | awk '{print $1}'; }

require_deployer() {
  [[ -n "$DEPLOYER_KEYPAIR" ]] || die "set DEPLOYER_KEYPAIR to the deployer keypair file (fee payer, upgrade authority, Guard admin)"
  [[ -f "$DEPLOYER_KEYPAIR" ]] || die "DEPLOYER_KEYPAIR does not exist: $DEPLOYER_KEYPAIR"
  case "$(cd "$(dirname "$DEPLOYER_KEYPAIR")" && pwd)/" in
    "$ROOT"/*) die "DEPLOYER_KEYPAIR is inside the repository; keep it outside" ;;
  esac
}
