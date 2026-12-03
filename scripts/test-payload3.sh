#!/usr/bin/env bash
# Runs the suites against Payload 3 by copying the repository into .tmp/matrix-v3 and pinning every
# Payload package to v3. Usage: scripts/test-payload3.sh [typecheck|unit|int|e2e|all] (default: all).
# `int` runs on the database TEST_DB selects; `all` runs it on sqlite, postgres and mongodb.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
V3="${PAYLOAD3_VERSION:-3.94.2}"
DIR="$ROOT/.tmp/matrix-v3"
WHAT="${1:-all}"

mkdir -p "$DIR"
rsync -a --delete \
  --exclude node_modules --exclude .git --exclude .tmp --exclude dist --exclude coverage \
  --exclude 'dev/.next' --exclude 'dev/*.db*' --exclude test-results --exclude playwright-report \
  "$ROOT/" "$DIR/"

node -e '
const fs = require("fs")
const file = process.argv[1] + "/package.json"
const p = JSON.parse(fs.readFileSync(file, "utf8"))
for (const name of Object.keys(p.devDependencies)) {
  if (name === "payload" || name.startsWith("@payloadcms/")) p.devDependencies[name] = process.argv[2]
}
fs.writeFileSync(file, JSON.stringify(p, null, 2) + "\n")
' "$DIR" "$V3"

cd "$DIR"
# The suites skip the few tests with a known Payload 3 + MongoDB issue; see TESTING.md.
export PAYLOAD_MAJOR=3
rm -f bun.lock
bun install >/dev/null
node -e 'console.log("[matrix] payload", JSON.parse(require("fs").readFileSync("node_modules/payload/package.json", "utf8")).version)'

run() { echo "[matrix] $*"; "$@"; }
case "$WHAT" in
  typecheck) run npm run typecheck ;;
  unit) run npx vitest run --project unit ;;
  int) run npx vitest run --project int ;;
  e2e)
    npx cross-env PAYLOAD_CONFIG_PATH=./dev/payload.config.ts payload generate:importmap >/dev/null
    E2E_PORT=3210 run npx playwright test ;;
  all)
    run npm run typecheck
    run npx vitest run --project unit
    for db in sqlite postgres mongodb; do TEST_DB=$db run npx vitest run --project int; done
    npx cross-env PAYLOAD_CONFIG_PATH=./dev/payload.config.ts payload generate:importmap >/dev/null
    E2E_PORT=3210 run npx playwright test ;;
  *) echo "Usage: $0 [typecheck|unit|int|e2e|all]" >&2; exit 2 ;;
esac
