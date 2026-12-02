#!/usr/bin/env bash
# Archive scan: missing gitleaks aborts, the opt-out warns, a finding aborts.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")" && pwd)
IMAGE=loopiterregistry7536.azurecr.io/loopiter:scan
FIXTURE=$ROOT/testdata/planted-key.txt

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export XDG_CACHE_HOME=$work/xdg
platform=$work/platform
mkdir -p "$platform" "$work/bin"
git -C "$platform" init -q
git -C "$platform" config user.email test@example.test
git -C "$platform" config user.name test
printf 'FROM scratch\n' > "$platform/Dockerfile.azure"
git -C "$platform" add Dockerfile.azure
git -C "$platform" commit -q -m init

mkdir -p "$work/curlbin" "$work/gitleaksbin" "$work/sumbin"
cat > "$work/curlbin/curl" <<'EOF'
#!/bin/sh
echo "simulated download failure" >&2
exit 1
EOF
cat > "$work/gitleaksbin/gitleaks" <<'EOF'
#!/bin/sh
if [ "$1" = "version" ]; then
  printf '%s\n' "8.30.1"
  exit 0
fi
printf '%s\n' "$*" > "${GITLEAKS_ARGS_FILE:?}"
exit 1
EOF
mkdir -p "$work/oldbin"
cat > "$work/oldbin/gitleaks" <<'EOF'
#!/bin/sh
if [ "$1" = "version" ]; then
  printf '%s\n' "8.0.0"
  exit 0
fi
printf '%s\n' "old-scanner" > "${GITLEAKS_ARGS_FILE:?}"
exit 0
EOF
chmod 755 "$work/oldbin/gitleaks"
cat > "$work/sumbin/sha256sum" <<'EOF'
#!/bin/sh
exit 1
EOF
chmod 755 "$work/curlbin/curl" "$work/gitleaksbin/gitleaks" "$work/sumbin/sha256sum"

base_path=$(printf '%s' "$PATH" | tr ':' '\n' | while IFS= read -r dir; do
  [[ -z "$dir" || -x "$dir/gitleaks" ]] && continue
  printf '%s:' "$dir"
done)

miss_err=$(mktemp)
miss_code=0
miss_out=$(PATH="$work/curlbin:$base_path" LOOPITER_PLATFORM_DIR="$platform" \
  "$ROOT/deploy.sh" dev "$IMAGE" build 2>"$miss_err") || miss_code=$?
if [[ "$miss_code" -eq 0 || "$miss_out" == *"acr build"* ]]; then
  echo "a failed gitleaks download must stop the build" >&2
  printf '%s\n' "$miss_out" >&2
  cat "$miss_err" >&2
  exit 1
fi
if ! grep -q 'Failed to download gitleaks' "$miss_err"; then
  echo "download failure must name gitleaks" >&2
  cat "$miss_err" >&2
  exit 1
fi
rm -f "$miss_err"

old_args=$work/old-args
old_err=$(mktemp)
old_code=0
old_out=$(GITLEAKS_ARGS_FILE=$old_args PATH="$work/oldbin:$work/curlbin:$base_path" \
  LOOPITER_PLATFORM_DIR="$platform" \
  "$ROOT/deploy.sh" dev "$IMAGE" build 2>"$old_err") || old_code=$?
if [[ "$old_code" -eq 0 || "$old_out" == *"acr build"* || -f "$old_args" ]]; then
  echo "a different gitleaks version must not scan the archive" >&2
  printf '%s\n' "$old_out" >&2
  cat "$old_err" >&2
  exit 1
fi
rm -f "$old_err"

bad_cache="$work/xdg/loopiter/gitleaks-8.30.1"
mkdir -p "$bad_cache"
printf '%s\n' '#!/bin/sh' 'echo trusted-side-file' 'exit 0' > "$bad_cache/gitleaks"
chmod 755 "$bad_cache/gitleaks"
printf '%s\n' "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb" > "$bad_cache/SHA256"
cache_err=$(mktemp)
cache_code=0
cache_out=$(XDG_CACHE_HOME="$work/xdg" PATH="$work/curlbin:$base_path" LOOPITER_PLATFORM_DIR="$platform" \
  "$ROOT/deploy.sh" dev "$IMAGE" build 2>"$cache_err") || cache_code=$?
if [[ "$cache_code" -eq 0 || "$cache_out" == *"acr build"* || "$cache_out" == *"trusted-side-file"* ]]; then
  echo "a cached binary must be re-hashed before it is trusted" >&2
  printf '%s\n' "$cache_out" >&2
  cat "$cache_err" >&2
  exit 1
fi
rm -f "$cache_err"

skip_err=$(mktemp)
skip_out=$(PATH="$base_path" LOOPITER_DEPLOY_DRY_RUN=1 LOOPITER_SKIP_SECRET_SCAN=1 \
  LOOPITER_PLATFORM_DIR="$platform" \
  "$ROOT/deploy.sh" dev "$IMAGE" build 2>"$skip_err")
if [[ "$skip_out" != *"acr build"* ]] || ! grep -q 'LOOPITER_SKIP_SECRET_SCAN=1' "$skip_err"; then
  echo "the opt-out must warn and continue" >&2
  printf '%s\n' "$skip_out" >&2
  cat "$skip_err" >&2
  exit 1
fi
rm -f "$skip_err"

dry_err=$(mktemp)
dry_out=$(PATH="$base_path" LOOPITER_DEPLOY_DRY_RUN=1 LOOPITER_PLATFORM_DIR="$platform" \
  "$ROOT/deploy.sh" dev "$IMAGE" build 2>"$dry_err")
if [[ "$dry_out" != *"acr build"* || "$dry_out" != *"secret scan skipped in dry-run"* ]]; then
  echo "dry-run must skip the secret scan and still print the build" >&2
  printf '%s\n' "$dry_out" >&2
  cat "$dry_err" >&2
  exit 1
fi
rm -f "$dry_err"

sum_err=$(mktemp)
sum_code=0
sum_out=$(PATH="$work/sumbin:$base_path" LOOPITER_PLATFORM_DIR="$platform" \
  "$ROOT/deploy.sh" dev "$IMAGE" build 2>"$sum_err") || sum_code=$?
if [[ "$sum_code" -eq 0 || "$sum_out" == *"acr build"* ]]; then
  echo "a checksum failure must stop the build" >&2
  printf '%s\n' "$sum_out" >&2
  cat "$sum_err" >&2
  exit 1
fi
if ! grep -q 'Checksum mismatch' "$sum_err"; then
  echo "checksum failure must be reported" >&2
  cat "$sum_err" >&2
  exit 1
fi
rm -f "$sum_err"

path_args=$work/path-args
path_err=$(mktemp)
path_code=0
path_out=$(GITLEAKS_ARGS_FILE=$path_args PATH="$work/gitleaksbin:$work/curlbin:$base_path" \
  LOOPITER_PLATFORM_DIR="$platform" \
  "$ROOT/deploy.sh" dev "$IMAGE" build 2>"$path_err") || path_code=$?
if [[ "$path_code" -eq 0 || "$path_out" == *"acr build"* || -f "$path_args" ]]; then
  echo "a gitleaks binary on PATH must not be used" >&2
  printf '%s\n' "$path_out" >&2
  cat "$path_err" >&2
  exit 1
fi
rm -f "$path_err"

if [[ ! -x /tmp/gitleaks && ! -x "$(command -v gitleaks || true)" ]]; then
  echo "archive scan ok"
  exit 0
fi
gitleaks_bin=$(command -v gitleaks || true)
if [[ -x /tmp/gitleaks ]]; then
  gitleaks_bin=/tmp/gitleaks
fi
cp "$FIXTURE" "$platform/leak.txt"
git -C "$platform" add leak.txt
git -C "$platform" commit -q -m leak
find_err=$(mktemp)
find_code=0
find_out=$(PATH="$base_path" LOOPITER_PLATFORM_DIR="$platform" \
  "$ROOT/deploy.sh" dev "$IMAGE" build 2>"$find_err") || find_code=$?
if [[ "$find_code" -eq 0 || "$find_out" == *"acr build"* ]]; then
  echo "a planted key must stop the build" >&2
  printf '%s\n' "$find_out" >&2
  cat "$find_err" >&2
  exit 1
fi
if ! grep -q 'Archive scan failed' "$find_err"; then
  echo "a planted key must report that the archive scan failed" >&2
  cat "$find_err" >&2
  exit 1
fi
planted=$(sed -n 's/.*"\([^"]*\)".*/\1/p' "$FIXTURE")
if grep -q "$planted" "$find_err"; then
  echo "findings must be redacted" >&2
  exit 1
fi
rm -f "$find_err"

repo=$(cd "$ROOT/../.." && pwd)
sample=$work/allowlist
mkdir -p "$sample"
decision=$(printf '0123456789abcdef%.0s' 1 2 3 4)
printf '  "decisionKey": "%s",\n' "$decision" > "$sample/report.json"
if ! "$gitleaks_bin" dir "$sample" --config "$repo/.gitleaks.toml" --no-banner --redact --exit-code 1 >/dev/null; then
  echo "a pretty-printed decisionKey line must stay allowlisted" >&2
  exit 1
fi
printf '  "decisionKey": "%s", api_key = "%s"\n' "$decision" "$planted" > "$sample/wide.json"
wide_code=0
"$gitleaks_bin" dir "$sample" --config "$repo/.gitleaks.toml" --no-banner --redact --exit-code 1 >/dev/null 2>&1 || wide_code=$?
if [[ "$wide_code" -eq 0 ]]; then
  echo "a secret on a decisionKey line must still be reported" >&2
  exit 1
fi
decoy=$work/decoy
mkdir -p "$decoy/prefix/infrastructure/azure/testdata"
cp "$FIXTURE" "$decoy/prefix/infrastructure/azure/testdata/planted-key.txt"
decoy_code=0
"$gitleaks_bin" dir "$decoy" --config "$repo/.gitleaks.toml" --no-banner --redact --exit-code 1 >/dev/null 2>&1 || decoy_code=$?
if [[ "$decoy_code" -eq 0 ]]; then
  echo "the planted-key path must match only that exact file" >&2
  exit 1
fi
exact=$work/exact
mkdir -p "$exact/infrastructure/azure/testdata"
cp "$FIXTURE" "$exact/infrastructure/azure/testdata/planted-key.txt"
exact_code=0
(
  cd "$exact"
  "$gitleaks_bin" dir infrastructure/azure/testdata --config "$repo/.gitleaks.toml" --no-banner --redact --exit-code 1 >/dev/null 2>&1
) || exact_code=$?
if [[ "$exact_code" -ne 0 ]]; then
  echo "the planted fixture path must stay allowlisted" >&2
  exit 1
fi
echo "archive scan ok"
