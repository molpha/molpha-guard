# Changesets

Every change to `@molpha/guard` (`packages/client`) that should reach npm carries a changeset:

```bash
pnpm changeset
```

Pick `@molpha/guard`, the bump (patch, minor or major) and a line for the changelog, and commit the
file it writes here. On `main`, the Release workflow opens a "chore: release" PR that bumps the version
and writes `packages/client/CHANGELOG.md`; merging that PR publishes to npm. See
`docs/publish-client.md`.
