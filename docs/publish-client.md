# Publishing @molpha/guard

How to put the Guard client (`packages/client`) on npm. The first version goes out by hand. Later
versions go out from GitHub Actions, the way `@molpha/sdk` and `@molpha/mcp` do.

## What ships

`npm pack` builds the package (`prepack` runs `tsc -p tsconfig.build.json`) and ships only:
- `dist/`: ES modules and `.d.ts` files, with imports rewritten from `.ts` to `.js`;
- `README.md`;
- `package.json`.

The tests, the IDL copy and the TypeScript sources stay out.

The package is ESM-only and needs Node 20.19 or newer. Its dependencies are pinned: `@solana/web3.js`
1.98.4, `@noble/curves` and `@noble/hashes` 2.4.0.

It has to be built: Node does not strip types from files under `node_modules`, so a package that
exports `.ts` sources would not load.

## Before the first publish

1. **License.** Add a `LICENSE` file at the repository root and a `"license"` field in
   `packages/client/package.json`. `@molpha/sdk` and `@molpha/mcp` are MIT. Without a license, npm
   shows none and the package is not open to reuse.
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
`README.md` and `package.json`. Then:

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

npm lets you attach a trusted publisher only to a package that already exists, which is why the first
version goes out by hand. After it does:

1. On npmjs.com, open the `@molpha/guard` package, then Settings, then Trusted publisher, and choose
   GitHub Actions:
   - organization `molpha`
   - repository `molpha-guard`
   - workflow `release.yml`
2. In the same settings, require two-factor authentication and disallow tokens, so only the workflow
   and 2FA logins can publish.
3. Add a `release.yml` that publishes with changesets, as `sdk` and `mcp` do:
   - `permissions: id-token: write`;
   - no `registry-url` in `actions/setup-node`, which would write a placeholder token over the OIDC
     login;
   - npm 11.5.1 or newer, as bundled with Node 24.

   Each change then carries a changeset, and the workflow opens the version PR and publishes when it
   merges, with provenance.
