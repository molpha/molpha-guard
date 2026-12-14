#!/bin/sh
# Fails if a file about to be committed (or, with --all, any tracked file) looks like it holds a
# secret: a CoinGecko key, a PEM private key, a Solana keypair array, or a key in an API header.
# Run as the pre-commit hook (git config core.hooksPath .githooks) and in CI with --all.
set -eu
if [ "${1:-}" = "--all" ]; then
  files=$(git ls-files)
else
  files=$(git diff --cached --name-only --diff-filter=ACMR)
fi
[ -z "$files" ] && exit 0

pat='CG-[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY|\[ *[0-9]{1,3}( *, *[0-9]{1,3}){63} *\]|x-cg-(pro|demo)-api-key"? *[:=] *"?[A-Za-z0-9-]{20,}'
bad=0
for f in $files; do
  [ -f "$f" ] || continue
  case "$f" in
    .env.example) ;; # the variables' template (no values); its content is still scanned below
    *.env|.env*|*id.json|*deploy_key*|*keypair*.json)
      echo "secret-check: refusing to commit $f (key or env file)"; bad=1; continue ;;
  esac
  # Content from the index when staged, so an unstaged fix does not hide a staged secret.
  if [ "${1:-}" = "--all" ]; then content=$(cat "$f"); else content=$(git show ":$f" 2>/dev/null || cat "$f"); fi
  if printf '%s' "$content" | grep -nE "$pat" >/dev/null; then
    # Line numbers only: never echo the matched value.
    lines=$(printf '%s' "$content" | grep -nE "$pat" | cut -d: -f1 | tr '\n' ' ')
    echo "secret-check: possible secret in $f, line(s) $lines"
    bad=1
  fi
done
exit $bad
