#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TLA_JAR="${TLA_JAR:-/usr/local/share/tla/tla2tools.jar}"
EXPECTED_SHA256="df7cef5d37bcca879817424c001696e07fd094d68a72690449af3045fd972469"

if [ ! -f "$TLA_JAR" ]; then
  echo "ERROR: tla2tools.jar not found at $TLA_JAR" >&2
  exit 1
fi

ACTUAL_SHA256="$(sha256sum "$TLA_JAR" | awk '{print $1}')"
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "ERROR: tla2tools.jar SHA256 mismatch!" >&2
  echo "  expected: $EXPECTED_SHA256" >&2
  echo "  actual:   $ACTUAL_SHA256" >&2
  exit 1
fi
echo "✓ Verified tla2tools.jar SHA256: $ACTUAL_SHA256"

TMP_META="$(mktemp -d)"
trap 'rm -rf "$TMP_META"' EXIT

cd "$REPO_ROOT/formal/tla"

for tla_file in *.tla; do
  base="${tla_file%.tla}"
  fixed_cfg="${base}_Fixed.cfg"
  echo ""
  echo "=== TLC FIXED: ${tla_file} (${fixed_cfg}) ==="
  java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC \
    -workers auto -deadlock -noTE -metadir "$TMP_META/${base}_fixed" \
    -config "$fixed_cfg" "$tla_file"

  for buggy_cfg in "${base}"_Buggy*.cfg; do
    echo ""
    echo "=== TLC BUGGY (MUST FAIL): ${tla_file} (${buggy_cfg}) ==="
    set +e
    output="$(java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC \
      -workers 1 -deadlock -noTE -metadir "$TMP_META/${buggy_cfg%.cfg}" \
      -config "$buggy_cfg" "$tla_file" 2>&1)"
    status=$?
    set -e
    if [ "$status" -eq 0 ]; then
      echo "ERROR: Expected ${buggy_cfg} to fail with an invariant violation, but TLC exited 0!" >&2
      echo "$output" >&2
      exit 1
    fi
    if ! printf '%s\n' "$output" | grep -q "Invariant .* is violated"; then
      echo "ERROR: ${buggy_cfg} failed for a non-invariant reason (exit=$status):" >&2
      echo "$output" >&2
      exit 1
    fi
    violated="$(printf '%s\n' "$output" | grep -m1 "Invariant .* is violated")"
    echo "✓ Confirmed buggy model reproduces invariant failure: $violated"
  done
done

echo ""
echo "✓ All TLA+ fixed models passed and all buggy models reproduced expected invariant failures."
