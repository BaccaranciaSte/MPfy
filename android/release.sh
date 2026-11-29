#!/usr/bin/env bash
# MPfy releases, run by hand on the PC (Git Bash).
#
#   bash android/release.sh <versionName>   run every test, bump the version, build and sign the APK,
#                                           write latest.json
#   bash android/release.sh --try            install that APK on the phone attached by USB and wait
#                                           for it to reach one of its sources
#   bash android/release.sh --publish        publish what the last build made as a GitHub release
#
# The steps are apart so the version bump is committed and pushed before the tag exists. A build
# starts only with every test green (about ten minutes), and a release goes out only after a real
# phone, with the new app, reached a real source: no test here says that (a release once left the
# phones unable to connect with all of them green). With no phone around: MPFY_NO_PHONE=1.
# The keystore password is read from ~/.mpfy-sign/pass.ps1 when MPFY_KEYSTORE_PASS is not set; it
# only ever goes to the Gradle command, never to the screen or a file.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
gradle_file="$here/app/build.gradle.kts"
util_js="$repo/web/js/util.js"
pkg="$repo/package.json"
lock="$repo/package-lock.json"
out="$here/release"
app_id=com.baccarancia.mpfy
release_digest=eebd3974aeb11734bac7aa96c1dead16fde3ad4887b9a54d3d973158d51ea50e
gh_repo=BaccaranciaSte/MPfy

die() {
  echo "release.sh: $*" >&2
  exit 1
}

# While a build runs: the two files as they were before the bump, put back when the build does not
# finish, and whether a Gradle daemon may hold the password in its environment.
bumped=""
built=0
daemon=0

on_exit() {
  local status=$?
  if [ -n "$bumped" ]; then
    if [ "$built" != 1 ]; then
      cp "$bumped/build.gradle.kts" "$gradle_file"
      cp "$bumped/util.js" "$util_js"
      cp "$bumped/package.json" "$pkg"
      cp "$bumped/package-lock.json" "$lock"
      echo "release.sh: the version bump is undone" >&2
    fi
    rm -rf "$bumped"
  fi
  if [ "$daemon" = 1 ]; then
    (cd "$here" && ./gradlew --stop >/dev/null 2>&1) || true
  fi
  exit "$status"
}
trap on_exit EXIT

sdk_dir() {
  if [ -n "${ANDROID_HOME:-}" ]; then
    cygpath -u "$ANDROID_HOME"
  else
    cygpath -u "${LOCALAPPDATA:?}/Android/Sdk"
  fi
}

clean_tree() {
  [ -z "$(git -C "$repo" status --porcelain -- android web client-core transport package.json package-lock.json)" ]
}

# The one line a pattern matches, or abort.
one_line() {
  local pattern=$1 file=$2 n
  n=$(grep -cE "$pattern" "$file" || true)
  [ "$n" = 1 ] || die "expected one line matching '$pattern' in $file, found $n"
  grep -E "$pattern" "$file"
}

# 0 when $1 is greater than $2, part by part.
version_gt() {
  local a1 a2 a3 b1 b2 b3
  IFS=. read -r a1 a2 a3 <<<"$1"
  IFS=. read -r b1 b2 b3 <<<"$2"
  if [ $((10#$a1)) -ne $((10#$b1)) ]; then [ $((10#$a1)) -gt $((10#$b1)) ]; return; fi
  if [ $((10#$a2)) -ne $((10#$b2)) ]; then [ $((10#$a2)) -gt $((10#$b2)) ]; return; fi
  [ $((10#$a3)) -gt $((10#$b3)) ]
}

sha256_of() {
  sha256sum "$1" | cut -d' ' -f1
}

json_field() {
  node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(j[process.argv[2]]))' "$(cygpath -w "$1")" "$2"
}

# Everything that can say no before a version exists: the source's and the core's tests, the page's
# checks, the app's unit tests. Each log is kept whole in release/.
check_step() {
  local step=$1
  shift
  echo "release.sh: $step"
  "$@" >"$out/test-$step.log" 2>&1 || die "$step failed: see $out/test-$step.log"
}

gate() {
  mkdir -p "$out"
  echo "release.sh: tests first, about ten minutes"
  check_step source-and-core npm --prefix "$repo" test
  check_step page-units node "$repo/web/dev/unit.mjs"
  check_step page-checks node "$repo/web/dev/check.mjs" "$repo/web" "$out/test-page-checks.txt"
  export JAVA_HOME="/c/Program Files/Android/Android Studio/jbr"
  (cd "$here" && check_step app-units ./gradlew testDebugUnitTest --console=plain)
  (cd "$here" && ./gradlew --stop >/dev/null)
}

build() {
  local new=$1
  clean_tree || die "Commit or stash first"
  [[ $new =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "the version must look like 2.1.0"

  local code_line name_line app_line cur_code cur_name
  code_line=$(one_line '^[[:space:]]*versionCode = [0-9]+$' "$gradle_file")
  name_line=$(one_line '^[[:space:]]*versionName = "[0-9]+\.[0-9]+\.[0-9]+"$' "$gradle_file")
  app_line=$(one_line "^export const APP_VERSION = '[0-9]+\.[0-9]+\.[0-9]+';$" "$util_js")
  cur_code=$(sed -E 's/.*= ([0-9]+)$/\1/' <<<"$code_line")
  cur_name=$(sed -E 's/.*"([^"]*)"$/\1/' <<<"$name_line")
  [ -n "$app_line" ] || die "APP_VERSION not found"
  # A new version line (1.0.0 after the development builds) is allowed with MPFY_NEW_LINE=1: the
  # name may go down, the versionCode Android and the updater compare still grows by one.
  version_gt "$new" "$cur_name" || [ "${MPFY_NEW_LINE:-}" = 1 ] || die "$new is not greater than $cur_name"
  local code=$((cur_code + 1))
  local min_sdk
  min_sdk=$(sed -nE 's/^[[:space:]]*minSdk = ([0-9]+)$/\1/p' "$gradle_file")
  [ -n "$min_sdk" ] || die "minSdk not found"

  gate

  bumped=$(mktemp -d)
  cp "$gradle_file" "$bumped/build.gradle.kts"
  cp "$util_js" "$bumped/util.js"
  cp "$pkg" "$bumped/package.json"
  cp "$lock" "$bumped/package-lock.json"
  sed -i -E "s/^([[:space:]]*versionCode = )[0-9]+$/\1$code/" "$gradle_file"
  sed -i -E "s/^([[:space:]]*versionName = )\"[0-9.]+\"$/\1\"$new\"/" "$gradle_file"
  sed -i -E "s/^export const APP_VERSION = '[0-9.]+';$/export const APP_VERSION = '$new';/" "$util_js"
  # The source says the same version (its package.json, which the phone's install script compares
  # too), and the worklet's bundle is made again: it must be newer than package.json.
  (cd "$repo" && npm version "$new" --no-git-tag-version --allow-same-version >/dev/null)
  (cd "$here/worklet" && npm run build >"$out/worklet-build.log" 2>&1) || die "the worklet build failed: see $out/worklet-build.log"
  echo "versionCode $cur_code -> $code, versionName $cur_name -> $new"

  local keystore="${MPFY_KEYSTORE:-$HOME/.mpfy-sign/mpfy-release.jks}"
  [ -f "$keystore" ] || die "no keystore at $keystore"
  local pass="${MPFY_KEYSTORE_PASS:-}"
  if [ -z "$pass" ]; then
    pass=$(powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$(cygpath -w "$HOME/.mpfy-sign/pass.ps1")" | tr -d '\r\n')
    [ -n "$pass" ] || die "the keystore password could not be read"
  fi

  export JAVA_HOME="/c/Program Files/Android/Android Studio/jbr"
  daemon=1
  (
    cd "$here"
    MPFY_KEYSTORE="$(cygpath -w "$keystore")" MPFY_KEYSTORE_PASS="$pass" ./gradlew assembleRelease --console=plain
  )
  pass=""
  (cd "$here" && ./gradlew --stop >/dev/null)
  daemon=0

  local apk="$out/MPfy-$new.apk"
  cp "$here/app/build/outputs/apk/release/app-release.apk" "$apk"

  local tools
  tools="$(sdk_dir)/build-tools/36.1.0"
  local certs
  certs=$("$tools/apksigner.bat" verify --print-certs "$(cygpath -w "$apk")" | tr -d '\r') || { rm -f "$apk"; die "apksigner verify failed"; }
  if ! grep -qx "Signer #1 certificate SHA-256 digest: $release_digest" <<<"$certs"; then
    rm -f "$apk"
    die "the APK is not signed with the release key"
  fi
  local badging
  badging=$("$tools/aapt2.exe" dump badging "$(cygpath -w "$apk")" | tr -d '\r') || { rm -f "$apk"; die "aapt2 dump badging failed"; }
  if ! grep -q "versionCode='$code'" <<<"$badging"; then
    rm -f "$apk"
    die "the APK does not say versionCode $code"
  fi
  # mpfy.diag left on in a gradle.properties: a debuggable build opens the page's tools and
  # takes an update address from any app.
  if grep -q "application-debuggable" <<<"$badging"; then
    rm -f "$apk"
    die "the APK is debuggable (mpfy.diag is on): never published"
  fi

  local size sha
  size=$(stat -c %s "$apk")
  sha=$(sha256_of "$apk")
  printf '{ "format": "mpfy-update", "v": 1, "versionCode": %s, "versionName": "%s",\n  "url": "https://github.com/%s/releases/download/v%s/MPfy-%s.apk",\n  "size": %s, "sha256": "%s", "signer": "%s", "minSdk": %s }\n' \
    "$code" "$new" "$gh_repo" "$new" "$new" "$size" "$sha" "$release_digest" "$min_sdk" >"$out/latest.json"

  built=1
  echo "versionCode $code"
  echo "versionName $new"
  echo "size $size"
  echo "sha256 $sha"
  echo "Now commit, push, then: bash android/release.sh --try, and bash android/release.sh --publish"
}

# The APK of the last build, or abort: the one latest.json names, unchanged since.
built_apk() {
  [ -f "$out/latest.json" ] || die "no build: run bash android/release.sh <versionName> first"
  local apk
  apk="$out/MPfy-$(json_field "$out/latest.json" versionName).apk"
  [ -f "$apk" ] || die "missing $apk"
  [ "$(sha256_of "$apk")" = "$(json_field "$out/latest.json" sha256)" ] || die "the APK changed since the build"
  echo "$apk"
}

# The last build on a real phone: installed over the app that is there (same key, its data stays),
# started, and it must say one of its sources is connected. Then release/tried holds the APK's hash.
try_phone() {
  local apk adb serial n
  apk=$(built_apk)
  adb="$(sdk_dir)/platform-tools/adb.exe"
  [ -x "$adb" ] || die "no adb at $adb"
  serial=${MPFY_PHONE:-}
  if [ -z "$serial" ]; then
    n=$("$adb" devices | tr -d '\r' | grep -cE '[[:space:]]device$' || true)
    [ "$n" = 1 ] || die "expected one phone on USB, found $n (several: MPFY_PHONE=<serial from adb devices>)"
    serial=$("$adb" devices | tr -d '\r' | sed -nE 's/^([^[:space:]]+)[[:space:]]+device$/\1/p')
  fi
  export MSYS_NO_PATHCONV=1
  local since
  since=$("$adb" -s "$serial" shell "date '+%m-%d %H:%M:%S.000'" | tr -d '\r')
  echo "release.sh: installing $(basename "$apk") on $serial"
  "$adb" -s "$serial" install -r "$(cygpath -w "$apk")" >/dev/null || die "the install failed (another key on the phone? the screen asked something?)"
  "$adb" -s "$serial" shell am start -n "$app_id/.MainActivity" >/dev/null
  # The core tells its sources at every change: "sources (2): 1a2b connected principal; 0000 ...".
  # The phone's own music (0000) is no source to reach.
  local line="" i
  for i in $(seq 1 45); do
    sleep 2
    line=$("$adb" -s "$serial" logcat -d -s MPfyCore:I -T "$since" | tr -d '\r' | grep -E 'sources \([0-9]+\): ' | tail -n 1 || true)
    if grep -qE '(: |; )[0-9a-f]*[1-9a-f][0-9a-f]* connected' <<<"$line"; then
      sha256_of "$apk" >"$out/tried"
      echo "release.sh: the phone reached a source: ${line#*MPfyCore: }"
      return 0
    fi
  done
  die "after 90 s the app reached no source: ${line:-it said nothing about its sources}"
}

publish() {
  [ -t 0 ] || die "only by hand"
  command -v gh >/dev/null || die "gh is not installed"
  clean_tree || die "Commit or stash first"
  [ -z "$(git -C "$repo" status --porcelain --untracked-files=no)" ] || die "Commit or stash first"
  local head upstream
  head=$(git -C "$repo" rev-parse HEAD)
  upstream=$(git -C "$repo" rev-parse '@{u}' 2>/dev/null) || die "the branch has no upstream"
  [ "$head" = "$upstream" ] || die "push first: HEAD is not its upstream"
  [ -f "$out/latest.json" ] || die "no build: run bash android/release.sh <versionName> first"

  local v name_line apk
  v=$(json_field "$out/latest.json" versionName)
  name_line=$(one_line '^[[:space:]]*versionName = "[0-9]+\.[0-9]+\.[0-9]+"$' "$gradle_file")
  [ "$(sed -E 's/.*"([^"]*)"$/\1/' <<<"$name_line")" = "$v" ] || die "build.gradle.kts and latest.json name different versions"
  apk=$(built_apk)
  if [ "${MPFY_NO_PHONE:-}" != 1 ]; then
    [ "$(cat "$out/tried" 2>/dev/null)" = "$(sha256_of "$apk")" ] || die "this build was not tried on a phone: bash android/release.sh --try (no phone around: MPFY_NO_PHONE=1)"
  fi

  local answer
  read -r -p "Pubblicare MPfy $v? [s/N] " answer
  [ "$answer" = "s" ] || [ "$answer" = "S" ] || die "nothing published"
  gh release create "v$v" "$apk" "$out/latest.json" --repo "$gh_repo" --title "MPfy $v" --notes "MPfy $v" --target "$head"
}

case "${1:-}" in
  --publish) publish ;;
  --try) try_phone ;;
  "") die "usage: bash android/release.sh <versionName> | --try | --publish" ;;
  *) build "$1" ;;
esac
