# Deploying the Guard API

The Guard API (`go/cmd/guard-api`) runs as one container per environment on that environment's gateway
host, beside the gateway, behind the gateway's own Caddy. Two workflows do the work:

- **Guard API image** (`.github/workflows/guard-api-image.yml`) runs the `guardapi` tests, then builds
  `go/Dockerfile` and pushes `ghcr.io/molpha/molpha-guard/guard-api`. It runs on every push to `main`
  that touches `go/`, on `guard-api/v*` tags, and by hand. Tags: `main`, `sha-<short>`, and the version
  of a `guard-api/vX.Y.Z` tag.
- **Guard API deploy** (`.github/workflows/guard-api-deploy.yml`) is manual only. Pick the GitHub
  environment (`guard-api-dev` or `guard-api-main`) and an image tag. It checks the environment's
  settings, writes them to a 0600 env file on the host, runs the container on the gateway's Docker
  network, waits for `/health`, adds its site to the gateway's Caddy, then calls
  `https://<domain>/v1/info` and fails if the API cannot read the gateway.

One instance per environment: the sponsor's daily counts and the CoinGecko budget are in memory and
restart from zero when the container restarts (spec decision G3). The delegate's on-chain maximum still
bounds what a restart can spend.

## On the gateway host

The gateway's deploy owns Docker, the `molpha-gateway-net` network and Caddy (ports 80 and 443) on its
host. The Guard API only adds to them:

- **The container** `guard-api` joins `molpha-gateway-net`, so it reaches the gateway at
  `http://molpha-gateway:8080` without leaving the host (the default `MOLPHA_GATEWAY_URL`), and Caddy
  reaches it at `guard-api:8090`. Ports 8090 (API) and 9190 (metrics) are bound to 127.0.0.1 only.
- **The site** is one file, `/var/lib/molpha-gateway/caddy/sites/guard-api.caddy`. The gateway's Caddyfile
  imports every `sites/*.caddy`, and the gateway's deploy creates that folder and never writes into it, so a
  gateway deploy keeps the Guard site. The Guard deploy swaps the file in only if Caddy accepts the whole
  config with it, then reloads Caddy; a refused file is put back as it was. Certificates use the gateway's
  `GATEWAY_TLS_EMAIL`.

The gateway's deploy must have the `sites/` import (molpha/gateway, `deploy/caddy-sites`) before the
Guard API's first deploy; the Guard deploy stops with a message if it does not, or if the gateway's Caddy
is not running. The CoinGecko key and the delegate key sit on the same host as the gateway's keypair, as
the CoinGecko key did when the gateway held it.

## GitHub environments

Create `guard-api-dev` and `guard-api-main` in molpha/molpha-guard (Settings, Environments). Settings
are per environment.

The host pulls the image with the deploy run's own token (`packages: read`), so no registry token is
stored anywhere; the host logs out of ghcr.io right after the pull, and the token expires when the run ends.

### Secrets

| Name | What |
| --- | --- |
| `GUARD_API_SSH_PRIVATE_KEY` | SSH key (ed25519) of `GUARD_API_SSH_USER` on the gateway host: the gateway's own deploy key, set again here (secrets do not cross repositories), or a key of its own |
| `SOLANA_RPC_URL` | RPC the API reads Guard accounts, the Molpha Registry and mints from. Kept as a secret because an authenticated URL carries its key |
| `CG_KEY` | Molpha's CoinGecko key. It leaves the API only sealed for the nodes |
| `SPONSOR_DELEGATE_KEY` | The delegate keypair (JSON array or base58). Only where `SPONSORED_POLICIES` is set |

### Variables

| Name | Required | What |
| --- | --- | --- |
| `GUARD_API_HOST`, `GUARD_API_SSH_USER` | yes | The gateway host of this environment (the gateway's `GATEWAY_HOST`) and an SSH user that can run Docker and write `/var/lib/molpha-guard-api` and the gateway's `caddy/sites/` |
| `GUARD_API_DOMAIN` | yes | Public name, for example `guard-api-dev.molpha.io`; its DNS A record must point at the gateway host before the deploy, so Caddy can get a certificate |
| `GATEWAY_CONTAINER` | no | The gateway's container name (default `molpha-gateway`, as both gateway deploys name it); its network and Caddy are `<name>-net` and `<name>-caddy` |
| `MOLPHA_GATEWAY_URL` | no | The gateway rounds run on (default `http://<GATEWAY_CONTAINER>:8080`, the gateway on the same host) |
| `MOLPHA_PROGRAM_ID` | yes | The Molpha program that gateway serves. The API refuses to run rounds if the gateway reports another one |
| `GUARD_PROGRAM_ID` | yes | The Guard program: `GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg` on devnet |
| `GUARD_TEMPLATES` | no | Comma-separated curated template keccaks to enable (default: all curated templates) |
| `CG_PER_SECOND`, `CG_PER_MINUTE`, `CG_PER_DAY` | no | CoinGecko call budget (default 30, 400, none) |
| `SPONSORED_POLICIES` | no | Policies Molpha pays for, comma-separated (demo policy: `4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV`) |
| `SPONSOR_OWNER` | with sponsoring | Owner of the subscription the delegate signs for |
| `SPONSOR_PER_DAY` | no | Sponsored rounds per policy per UTC day (default 500) |
| `SPONSOR_ANY_PER_DAY` | no | Also sponsor every other Guard policy, this many rounds each per UTC day (default 0: only the listed ones). Lets a new owner's agent try Guard without paying |
| `SPONSOR_ANY_TOTAL` | no | All those other policies' rounds together per UTC day (default 300), so creating policies cannot drain the subscription |
| `RATE_PER_ADDRESS` | no | Requests per second per client address (default 2) |

Sponsoring only works where the sponsor subscription lives. Molpha's demo subscription and its delegate
are on program `MoLFzbM…` (the main gateway), so set `SPONSORED_POLICIES` and `SPONSOR_ANY_PER_DAY` on `guard-api-main` only. On
dev the API serves x402, RequestAuth and session payments, and returns the gateway's 402 quote otherwise.

Setting secrets without them appearing in shell history or logs (each command prompts, or reads a file):

```bash
gh secret set CG_KEY -R molpha/molpha-guard -e guard-api-main
```

```bash
gh secret set SPONSOR_DELEGATE_KEY -R molpha/molpha-guard -e guard-api-main < /path/to/delegate-keypair.json
```

## Order

1. DNS records for both names pointing at the gateway hosts, and both GitHub environments, as above.
2. Merge the gateway's `sites/` import (molpha/gateway `deploy/caddy-sites`) to `dev` and deploy the dev
   gateway; after the dev to main promotion, deploy the main gateway.
3. Merge molpha/molpha-guard#2, then #3, then this change, into `main`. The image workflow pushes
   `guard-api:main` and `guard-api:sha-<short>`.
4. Run **Guard API deploy** for `guard-api-dev` with tag `main`. The run's last step prints the API's
   `/v1/info` summary (network, programs, gateway, template count, sponsored policies).
5. Check by hand. `/v1/render` reads chain only and runs no round:

   ```bash
   curl -s https://guard-api-dev.molpha.io/v1/render -H 'content-type: application/json' -d '{"policy":"4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV","inMint":"So11111111111111111111111111111111111111112","outMint":"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v","inAmount":"1000000000","minOut":"150000000"}'
   ```

   A `/v1/check` spends a round (sponsored, paid or quoted) and is the WP6 end-to-end run.
6. The same for `guard-api-main`, once the main gateway has the import.
7. Clean up the gateway (molpha/gateway). Its `dev` branch no longer reads any of these; `main` still
   does until dev is promoted, so do this after the promotion:
   - environment `dev`: variable `GUARD_SPONSOR_ENABLED`
   - repository secret `PROVIDERS_COINGECKO_API_KEY` (the old copy of the CoinGecko key)
   - any `GUARD_*` or `PROVIDERS_COINGECKO_*` variable still set on either environment

## Operating it

- **Rollback:** run the deploy again with an older `sha-<short>` tag.
- **Rotating the CoinGecko key or the delegate:** update the secret, then run the deploy again with the
  same tag; the env file is rewritten and the container restarted.
- **Logs:** `docker logs guard-api` on the host (JSON). The key, the RPC URL and the delegate key are never
  logged.
- **Metrics:** Prometheus text on `127.0.0.1:9190` on the host (`guard_api_checks_total`,
  `guard_api_refusals_total`, `guard_api_cg_calls_total`, `guard_api_upstream_seconds`). Read it over SSH,
  for example `ssh <host> curl -s 127.0.0.1:9190`.
- **Files on the host:** `/var/lib/molpha-guard-api/secrets/guard-api.env` (0600, holds the secrets) and
  `/var/lib/molpha-gateway/caddy/sites/guard-api.caddy` (the site block; certificates live with the
  gateway's Caddy data).
- **Removing it:** `docker rm -f guard-api`, delete `sites/guard-api.caddy`, then
  `docker exec molpha-gateway-caddy caddy reload --config /etc/caddy/Caddyfile`.
