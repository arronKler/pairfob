#!/usr/bin/env bash
# Android release gate, for an APK-only release whose changes stayed inside
# --android-only scope. Covers the page the APK bundles, the channel publisher
# and the APK's own provenance checks. Run scripts/verify.sh --android-only
# <verified-commit> instead of calling this directly: it checks the scope first.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

step() {
  local label="$1" start=$SECONDS
  shift
  echo "verify: starting $label"
  "$@"
  echo "verify: $label passed in $((SECONDS - start))s"
}

check_registry() {
  local lockfile
  for lockfile in "$ROOT/pwa/bun.lock" "$ROOT/mobile/bun.lock" "$ROOT/workers/pairfob-downloads/bun.lock"; do
    [[ -f "$lockfile" ]] || continue
    if grep -q 'bnpm\.byted\.org' "$lockfile"; then
      echo "verify: internal package registry in $lockfile" >&2
      return 1
    fi
  done
}

check_android_native_changes() {
  local baseline="${PAIRFOB_ANDROID_BASELINE:-}"
  [[ -n "$baseline" ]] || return 1
  local changed
  changed="$(
    {
      git -C "$ROOT" diff --name-only --no-renames "$baseline" -- mobile/android
      git -C "$ROOT" ls-files --others --exclude-standard -- mobile/android
    } | sort -u
  )"
  [[ -z "$changed" ]] && return 1
  local path
  while IFS= read -r path; do
    [[ -n "$path" ]] || continue
    if [[ "$path" == "mobile/android/app/build.gradle" ]]; then
      if bun -e '
        import { execFileSync } from "node:child_process";
        import { readFileSync } from "node:fs";
        const [root, base, rel] = process.argv.slice(1);
        const norm = (s: string) => s.replace(/versionCode\s+\d+/, "versionCode <code>").replace(/versionName\s+"[^"\r\n]*"/, "versionName \"<name>\"");
        const before = norm(execFileSync("git", ["-C", root, "show", `${base}:${rel}`], { encoding: "utf8" }));
        const after = norm(readFileSync(`${root}/${rel}`, "utf8"));
        process.exit(before === after ? 0 : 1);
      ' "$ROOT" "$baseline" "$path" 2>/dev/null; then
        continue
      fi
    fi
    return 0
  done <<< "$changed"
  return 1
}

bash -n "$ROOT/scripts/build-android-release.sh"
bash -n "$ROOT/scripts/publish-android-beta.sh"
step "source size" bash "$ROOT/scripts/check-source-size.sh"
step "public registry" check_registry
step "Android provenance" python3 "$ROOT/scripts/android-provenance.test.py"
step "download channel" python3 "$ROOT/scripts/download-channel.test.py"

android_sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
if [[ -x "$ROOT/mobile/android/gradlew" && -d "$ROOT/mobile/node_modules" && -d "$android_sdk" ]] && command -v java >/dev/null 2>&1; then
  step "Android compile and unit tests" bash -c 'cd "$1/mobile/android" && ./gradlew compileDebugJavaWithJavac testDebugUnitTest' _ "$ROOT"
elif check_android_native_changes; then
  echo "verify-android: native Android files under mobile/android/ changed, but Android SDK / Gradle / mobile node_modules are unavailable to verify them" >&2
  exit 1
fi

cd "$ROOT/pwa"
# Bun's 5 s default sits at the cost of the heaviest architecture and DOM tests
# on a loaded machine. Isolate each file so no leak reaches the next.
step "PWA tests" bun test src --isolate --timeout 30000
step "PWA QA" bun run test:qa
step "PWA types" bun run typecheck
step "PWA QA types" bun run typecheck:qa
step "PWA performance tooling" bun run test:performance
step "PWA asset retention" bun test "$ROOT/scripts/retain-pwa-assets.test.ts"
# The APK ships dist-native, so measure and budget that exact bundle.
step "PWA native build" bun run build:native
step "PWA startup budget" bun scripts/performance-budget.ts dist-native

cd "$ROOT/workers/pairfob-downloads"
step "Download Worker tests" bun test src
