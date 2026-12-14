# Publishing @molpha/guard

How to put the Guard client (`packages/client`) on npm. The first version goes out by hand. Later
versions go out from GitHub Actions, the way `@molpha/sdk` and `@molpha/mcp` do.

## What ships

`npm pack` builds the package (`prepack` runs `tsc -p tsconfig.build.json`) and ships only:
- `dist/`: ES modules and `.d.ts` files, with imports rewritten from `.ts` to `.js`;
- `README.md` and `LICENSE`;
- `package.json`.

The tests, the IDL copy and the TypeScript sources stay out.

The package is ESM-only and needs Node 20.19 or newer. Its dependencies are pinned: `@solana/web3.js`
1.98.4, `@noble/curves` and `@noble/hashes` 2.4.0.

It has to be built: Node does not strip types from files under `node_modules`, so a package that
exports `.ts` sources would not load.

## Before the first publish

1. **License.** MIT, as `@molpha/sdk` and `@molpha/mcp`. The file is at the repository root and in
   `packages/client/`, because npm ships a LICENSE only from the package's own folder.
2. **npm account.** You need an account that is a member of the `molpha` npm organization, with
   publish rights and two-factor authentication on.
3. **Version.** The first release is `0.1.0`, as in `package.json` now.

## First publish (by hand)

From a clean checkout of `main`:

```bash
pnpm install --frozen-lockfile
pnpm --filter @molpha/guard test
pnpm --filter @molpha/guard typecheck
cd packages/client
npm pack --dry-run
```

`npm pack --dry-run` lists what would ship. Check that it is the eight files under `dist/` plus
`README.md`, `LICENSE` and `package.json`. Then:

```bash
npm login
npm publish --access public
```

npm asks for the one-time code. `prepack` builds `dist/` first.

## Check the published package

```bash
npm view @molpha/guard version
```

Then, in an empty folder, install it and make one free call (render runs no round):

```bash
npm init -y && npm pkg set type=module && npm install @molpha/guard
```

```js
// check.mjs
import { render } from "@molpha/guard";
const r = await render(
  { policy: "4rCmHdrn1wcjSp3WdZLvWcrVgGbQHxxnfBsiLsKu72iV", inMint: "So11111111111111111111111111111111111111112",
    outMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", inAmount: 50_000_000n, minOut: 2_850_000n },
  { apiUrl: "https://guard-api.molpha.io" },
);
console.log(r.check.familyName, r.request.signaturesRequired);
```

`node check.mjs` should print `cg.aggregate 3`.

## Later versions (from GitHub Actions)

`.github/workflows/release.yml` publishes later versions with changesets, as `sdk` and `mcp` do. npm logs
the workflow in through OIDC, so no npm token is stored anywhere. npm lets you attach a trusted publisher
only to a package that already exists, which is why the first version went out by hand.

### One-time setup on npmjs.com

1. Open the `@molpha/guard` package, then Settings, then Trusted publisher, and choose GitHub Actions:
   - organization `molpha`
   - repository `molpha-guard`
   - workflow `release.yml`
   - no environment
2. In the same settings, require two-factor authentication and disallow tokens, so only the workflow and
   2FA logins can publish.

Until step 1 is done, publishing a new version fails with a 404 from npm. A run with nothing to publish
does not reach npm, so it passes.

### Releasing a change

1. In the PR that changes `packages/client`, add a changeset:

   ```bash
   pnpm changeset
   ```

   Pick `@molpha/guard`, the bump (patch, minor or major) and a line for the changelog, and commit the
   file it writes under `.changeset/`. The private packages (`admin`, `template`) are never versioned.
2. When the PR merges into `main`, the Release workflow opens or updates a "chore: release" PR. That PR
   bumps `packages/client/package.json` and writes `packages/client/CHANGELOG.md`.
3. Merging the "chore: release" PR runs the workflow again. It typechecks and tests the client, packs it
   and loads the tarball in an empty project, then publishes the new version with provenance and tags
   the release (`@molpha/guard@<version>`).

A push to `main` with no pending changeset publishes nothing: `changeset publish` skips a version npm
already has.

### What the workflow needs

- `permissions: id-token: write`, plus `contents` and `pull-requests: write` for the release PR.
- No `registry-url` in `actions/setup-node`: it would write a placeholder token that stops the OIDC login.
- npm 11.5.1 or newer for OIDC, but not 12: `changeset publish` runs `pnpm publish --no-git-checks`, and
  npm 12 rejects that flag. The workflow pins npm 11.5.2, as `sdk` does.
