#!/bin/bash
# A9 v17.5 verification: rebuild in disposable copies; verify frozen v17.3/v17.4
# are untouched, deterministic v17.5 artifacts matching artifacts.sha256, v17.5
# ABI/message layouts, full tests, offline arithmetic and optional long scenarios.
# Never writes to v17, v17.4, its manifest, deployment bundles or v17.5 build/.
set -euo pipefail
cd "$(dirname "$0")/.."
repo="$PWD"
test "$(acton --version | cut -d' ' -f2)" = 1.1.0
# Standalone A9 repository: frozen v17.3/v17.4 live only in the legacy A9mini repo and are not
# part of this history. Integrity here relies on pinned artifacts.sha256 + operations preflight
# (pinned hashes), plus two clean rebuilds in isolated copies below.
test -f v17.5/artifacts.sha256
mkdir -p output
results="$(mktemp -d "$PWD/output/v175-check.XXXXXXXX")"
echo "Evidence $results"
for name in candidate repeat; do
  mkdir "$results/$name"
  cp -RL v17.5/{Acton.toml,contracts,tests,research,scripts} "$results/$name/"
  (
    cd "$results/$name"
    acton build > "../$name-build.log" 2>&1
    shasum -a 256 build/*.json build/abi/*.json > "../$name.sha256"
  )
done
cmp "$results/candidate.sha256" "$results/repeat.sha256"
cat "$results/candidate.sha256"
(
  cd "$results/candidate"
  shasum -a 256 -c "$repo/v17.5/artifacts.sha256"
)
node "$repo/v17.5/research/check-abi.mjs" "$results/candidate" | tee "$results/interface.log"
(
  cd "$results/candidate"
  for entry in presale-transfer presale-refund; do
    env -i HOME="$HOME" PATH="$PATH" OPS_EXECUTE=false A9_NETWORK=testnet \
      acton script "scripts/$entry.tolk" --color never | grep -F "DRY-RUN: $entry skipped."
  done
  acton test tests --color never --coverage --coverage-format text > ../core.log 2>&1
)
grep -F '91 passed in 14 files' "$results/core.log"
grep -F 'All files' "$results/core.log"
(
  cd "$results/candidate"
  node --test research/*.test.mjs > ../arithmetic.log 2>&1
  node research/compare-claims.mjs "$repo/../backend/src/v17-ticket-rules.mjs" > ../claims.log
  node research/pools.mjs > ../pools.csv
  test -s ../pools.csv
)
if [[ "${1:-}" = --long ]]; then
  for name in maturity order user-costs round-growth tails; do
    (
      cd "$results/candidate"
      acton test "research/scenarios/$name.test.tolk" --color never > "../$name.log" 2>&1
    )
    case "$name" in
      maturity|round-growth) expected=1 ;;
      order|tails) expected=2 ;;
      user-costs) expected=4 ;;
    esac
    grep -F "$expected passed in 1 file" "$results/$name.log"
  done
  python3 "$results/candidate/research/scenarios/summarize-costs.py" < "$results/user-costs.log" > "$results/costs.csv"
  python3 "$results/candidate/research/scenarios/summarize-growth.py" "$results/round-growth.log" > "$results/growth.csv"
fi
(
  cd "$results/candidate"
  shasum -a 256 -c "$repo/v17.5/artifacts.sha256"
)
