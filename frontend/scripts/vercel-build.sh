#!/bin/sh
# Vercel build (Linux): validators → blueprint → off-chain library → frontend.
# Same steps as `just build`, without `just`. Run from the repository root.
set -eu

AIKEN_VERSION=v1.1.24

# Aiken, from its GitHub release.
if ! command -v aiken >/dev/null 2>&1; then
  mkdir -p .tools/aiken
  curl -sSfL "https://github.com/aiken-lang/aiken/releases/download/${AIKEN_VERSION}/aiken-x86_64-unknown-linux-musl.tar.gz" \
    | tar xz -C .tools/aiken
  PATH="$(dirname "$(find "$PWD/.tools/aiken" -name aiken -type f | head -1)"):$PATH"
  export PATH
fi
aiken --version

# Aiken dependencies, pinned to on-chain/aiken.toml, fetched with git (avoids
# the GitHub API rate limit on shared build machines).
mkdir -p on-chain/build/packages
cd on-chain/build/packages
[ -d aiken-lang-stdlib ] || git clone -q --depth 1 -b v4.0.0 https://github.com/aiken-lang/stdlib.git aiken-lang-stdlib
[ -d input-output-hk-contracts-library-aiken ] || git clone -q --depth 1 -b v0.1.0 https://github.com/input-output-hk/contracts-library-aiken.git input-output-hk-contracts-library-aiken
cat > packages.toml <<'TOML'
[[packages]]
name = "aiken-lang/stdlib"
version = "v4.0.0"
source = "github"

[[packages]]
name = "input-output-hk/contracts-library-aiken"
version = "v0.1.0"
source = "github"
TOML
cd ../..
aiken build
mkdir -p ../blueprint
cp -f plutus.json ../blueprint/plutus.json
cd ..

(cd off-chain && npm install --no-audit --no-fund --loglevel=error && npm run build)
(cd frontend && npm install --no-audit --no-fund --loglevel=error \
  && cp ../deployments/preprod.json public/deployment.preprod.json \
  && npx vite build)
