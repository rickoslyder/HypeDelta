#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Immutable TLA+ Tools release v1.7.4
# Official URL: https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
TLA_JAR="${TLA_JAR:-/usr/local/share/tla/tla2tools-v1.7.4.jar}"
EXPECTED_SHA256="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

if [ ! -f "$TLA_JAR" ]; then
  echo "ERROR: tla2tools-v1.7.4.jar not found at $TLA_JAR" >&2
  exit 1
fi

ACTUAL_SHA256="$(sha256sum "$TLA_JAR" | awk '{print $1}')"
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "ERROR: tla2tools.jar SHA256 mismatch!" >&2
  echo "  expected: $EXPECTED_SHA256" >&2
  echo "  actual:   $ACTUAL_SHA256" >&2
  exit 1
fi
echo "✓ Verified immutable tla2tools v1.7.4 SHA256: $ACTUAL_SHA256"

# Explicit mapping of each buggy model config to the exact invariant it MUST violate.
expected_invariant_for_cfg() {
  case "$1" in
    BatchProcessing_Buggy.cfg)       echo "NoDroppedEmbeddings" ;;
    BatchProcessing_BuggyDup.cfg)    echo "NoDuplicateClaims" ;;
    BatchProcessing_BuggySplit.cfg)  echo "NoSplitBatchAfterCrash" ;;
    OperationLease_Buggy.cfg)        echo "ZombieHoldsTerminatingSlot" ;;
    OperationLease_BuggyClobber.cfg) echo "NoStaleLockClobber" ;;
    OperationLease_BuggyOverlap.cfg) echo "NoConflictingActiveWorkers" ;;
    *)
      echo "ERROR: Unmapped buggy config '$1' — add its expected invariant to scripts/verify-tla.sh" >&2
      return 1
      ;;
  esac
}

TMP_META="$(mktemp -d)"
trap 'rm -rf "$TMP_META"' EXIT

cd "$REPO_ROOT/formal/tla"

for tla_file in *.tla; do
  base="${tla_file%.tla}"
  fixed_cfg="${base}_Fixed.cfg"
  echo ""
  echo "=== TLC FIXED: ${tla_file} (${fixed_cfg}) ==="
  java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC \
    -workers auto -deadlock -cleanup -metadir "$TMP_META/${base}_fixed" \
    -config "$fixed_cfg" "$tla_file"

  for buggy_cfg in "${base}"_Buggy*.cfg; do
    expected_inv="$(expected_invariant_for_cfg "$buggy_cfg")"
    echo ""
    echo "=== TLC BUGGY (MUST VIOLATE ${expected_inv}): ${tla_file} (${buggy_cfg}) ==="
    set +e
    output="$(java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC \
      -workers 1 -deadlock -cleanup -metadir "$TMP_META/${buggy_cfg%.cfg}" \
      -config "$buggy_cfg" "$tla_file" 2>&1)"
    status=$?
    set -e
    if [ "$status" -ne 12 ]; then
      echo "ERROR: Expected ${buggy_cfg} to fail with TLC safety violation exit code 12, got exit=${status}!" >&2
      echo "$output" >&2
      exit 1
    fi
    if ! printf '%s\n' "$output" | grep -Fq "Invariant ${expected_inv} is violated."; then
      echo "ERROR: ${buggy_cfg} did not fail with expected invariant '${expected_inv}' (exit=$status):" >&2
      echo "$output" >&2
      exit 1
    fi
    violated="$(printf '%s\n' "$output" | grep -Fm1 "Invariant ${expected_inv} is violated.")"
    echo "✓ Confirmed buggy model reproduces expected invariant failure (rc=12): $violated"
  done
done

echo ""
echo "✓ All TLA+ fixed models passed and all buggy models reproduced exact expected invariant failures."
