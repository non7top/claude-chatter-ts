#!/bin/sh
# Fails unless the packed tarball in the given directory holds exactly what
# should ship: the compiled library and the CLI, never sources or tests.
set -eu

dir="${1:?usage: check-package.sh <dir containing the .tgz>}"

count=0
for tarball in "$dir"/*.tgz; do
  [ -e "$tarball" ] || continue
  count=$((count + 1))
  listing=$(tar -tzf "$tarball")

  for required in package/package.json package/README.md package/LICENSE \
    package/bin/cli.js package/dist/src/index.js package/dist/src/index.d.ts \
    package/dist/src/cli.js; do
    if ! printf '%s\n' "$listing" | grep -qx "$required"; then
      echo "missing from $tarball: $required" >&2
      exit 1
    fi
  done

  if printf '%s\n' "$listing" | grep -E '^package/(src|tests|dist/tests)/'; then
    echo "$tarball ships sources or tests" >&2
    exit 1
  fi

  # Install the tarball the way a consumer would and load every entry point.
  abs=$(cd "$(dirname "$tarball")" && pwd)/$(basename "$tarball")
  scratch=$(mktemp -d)
  # The container has no network: pack the runtime dependency already installed for the build.
  dep_dir=$(dirname "$(node -p "require.resolve('so-peercred/package.json')")")
  npm pack --ignore-scripts --silent --pack-destination "$scratch" "$dep_dir" >/dev/null
  (
    cd "$scratch"
    npm init -y >/dev/null
    npm install --offline --no-audit --no-fund "$abs" "$scratch"/so-peercred-*.tgz >/dev/null
    node -e "const m = require('claude-chatter'); if (typeof m.ClaudeClient !== 'function') process.exit(1)"
    ./node_modules/.bin/chatter >/dev/null
    ./node_modules/.bin/claude-chatter >/dev/null
  )
  rm -rf "$scratch"
done

if [ "$count" -eq 0 ]; then
  echo "no .tgz found in $dir" >&2
  exit 1
fi
echo "package contents ok ($count tarball)"
