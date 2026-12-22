#!/usr/bin/env bash
# Build and publish a Nexus release from one Linux machine (or WSL), without GitHub Actions.
#
#   tools/release.sh             build every installer into dist/, scan, write SHA256SUMS.txt
#   tools/release.sh --publish   the same, then create the GitHub release v<version> and upload everything
#   tools/release.sh --publish --no-build     publish what a previous run left in dist/ (after trying it by hand)
#   RELEASE_NOTES=notes.md tools/release.sh --publish     adds that text to the release notes
#
# Builds: Windows installer (x64), macOS zips (arm64, x64), Linux .deb (x86_64, arm64). The version is the one in
# package.json; installed copies of Nexus find the release through the latest*.yml files uploaded with it.
#
# Needs: Node 22, npm, and
#   - wine with 32-bit support (Windows installer: NSIS runs a 32-bit stub)      apt install wine wine32:i386
#   - g++-aarch64-linux-gnu (Linux arm64: the terminal module is compiled)        apt install g++-aarch64-linux-gnu
#   - rcodesign (macOS ad-hoc signature, see tools/after-pack.js)                 cargo install apple-codesign
#   - clamscan (optional scan)                                                    apt install clamav
#   - gh, signed in with push access (only for --publish)
# A target whose tool is missing is skipped with a warning, unless --strict is given.
#
# Code signing is not done here. On Windows, `npm run dist` on a machine holding the certificate builds a signed
# installer instead.
set -euo pipefail
cd "$(dirname "$0")/.."

PUBLISH=0; STRICT=0; TESTS=1; BUILD=1
for a in "$@"; do case "$a" in
  --publish) PUBLISH=1 ;; --strict) STRICT=1 ;; --skip-tests) TESTS=0 ;; --no-build) BUILD=0 ;;
  *) echo "unknown option: $a" >&2; exit 2 ;;
esac; done

VERSION=$(node -p 'require("./package.json").version')
TAG="v$VERSION"
REPO=$(node -p 'const p=require("./package.json").build.publish[0]; p.owner+"/"+p.repo')
say()  { printf '\n== %s\n' "$*"; }
miss() { if [ "$STRICT" = 1 ]; then echo "missing: $*" >&2; exit 1; else echo "  ! skipped: $*"; fi; }

# electron-builder runs Wine, which aborts when the environment holds very long variables: give it a small one.
eb() {
  local keep=("HOME=$HOME" "PATH=$PATH" "WINEDEBUG=-all" "WINEPREFIX=${WINEPREFIX:-$HOME/.wine-nexus-build}" "CSC_IDENTITY_AUTO_DISCOVERY=false")
  local v; for v in HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy NODE_EXTRA_CA_CERTS SSL_CERT_FILE ELECTRON_CACHE ELECTRON_BUILDER_CACHE; do
    [ -n "${!v+x}" ] && keep+=("$v=${!v}")
  done
  env -i "${keep[@]}" npx electron-builder "$@" --publish never
}

if [ "$PUBLISH" = 1 ]; then
  [ -z "$(git status --porcelain)" ] || { echo "The working tree has changes: commit them first." >&2; exit 1; }
  if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then echo "$TAG is already released." >&2; exit 1; fi
fi

if [ "$BUILD" = 1 ]; then
say "Nexus $VERSION: install and test"
npm ci
if [ "$TESTS" = 1 ]; then
  if [ -z "${DISPLAY:-}" ] && command -v xvfb-run >/dev/null; then xvfb-run -a npm test; else npm test; fi
fi

# Native modules. npm ci compiled them for this machine (Linux x86_64); the other targets must not ship those files:
#   - node-pty has prebuilt binaries for Windows and macOS, and is compiled here for Linux arm64;
#   - ssh2's optional crypto add-on and cpu-features are left out elsewhere (ssh2 then uses Node's own crypto).
STASH=$(mktemp -d)
PTY=node_modules/node-pty/build; SSHC=node_modules/ssh2/lib/protocol/crypto/build; CPUF=node_modules/cpu-features/build
natives_out()  { local d; for d in "$PTY" "$SSHC" "$CPUF"; do [ -d "$d" ] && { mkdir -p "$STASH/$d"; rmdir "$STASH/$d"; mv "$d" "$STASH/$d"; }; done; true; }
natives_back() { local d; for d in "$PTY" "$SSHC" "$CPUF"; do [ -d "$STASH/$d" ] && { rm -rf "$d"; mv "$STASH/$d" "$d"; }; done; true; }
trap 'natives_back; rm -rf "$STASH"' EXIT

rm -rf dist
say "Linux x86_64 (.deb)"
eb --linux deb --x64

say "Linux arm64 (.deb)"
# node-gyp as shipped inside npm (it is not on the PATH).
NODE_GYP="$(dirname "$(readlink -f "$(command -v npm)")")/../node_modules/node-gyp/bin/node-gyp.js"
if command -v aarch64-linux-gnu-g++ >/dev/null && [ -f "$NODE_GYP" ]; then
  ARM=$(mktemp -d); cp -r node_modules/node-pty "$ARM/node-pty"; rm -rf "$ARM/node-pty/build"
  ( cd "$ARM/node-pty" && NODE_PATH="$OLDPWD/node_modules" CC=aarch64-linux-gnu-gcc CXX=aarch64-linux-gnu-g++ AR=aarch64-linux-gnu-ar LINK=aarch64-linux-gnu-g++ \
      node "$NODE_GYP" rebuild --arch=arm64 >"$ARM/build.log" 2>&1 ) || { cat "$ARM/build.log"; exit 1; }
  natives_out
  mkdir -p "$PTY/Release"; cp "$ARM/node-pty/build/Release/pty.node" "$PTY/Release/"
  eb --linux deb --arm64
  rm -rf "$PTY" "$ARM"; natives_back
else miss "Linux arm64 (no aarch64-linux-gnu-g++, or npm's node-gyp was not found)"; fi

say "Windows (installer)"
if command -v wine >/dev/null && [ -e /usr/lib/i386-linux-gnu/wine ] || [ "$(uname -o 2>/dev/null)" = Msys ]; then
  natives_out; eb --win nsis --x64; natives_back
else miss "Windows installer (needs wine and wine32:i386)"; fi

say "macOS (zip, arm64 and x64)"
if command -v rcodesign >/dev/null || [ "$(uname)" = Darwin ]; then
  natives_out; eb --mac zip --arm64 --x64; natives_back
else miss "macOS (no rcodesign for the ad-hoc signature)"; fi

fi # BUILD

say "Checks"
ls dist/latest.yml >/dev/null 2>&1 && grep -q "^version: $VERSION\$" dist/latest.yml || echo "  ! dist/ has no Windows installer for $VERSION"
cd dist
FILES=$(ls Nexus-"$VERSION"-*.deb Nexus-"$VERSION"-*.zip Nexus-Setup-"$VERSION".exe 2>/dev/null || true)
[ -n "$FILES" ] || { echo "nothing was built" >&2; exit 1; }
SCAN="ClamAV: not run (clamscan or its signatures are not installed here)"
if command -v clamscan >/dev/null && ls /var/lib/clamav/*.c[lv]d >/dev/null 2>&1; then
  # shellcheck disable=SC2086
  clamscan --no-summary $FILES | tee clamav.txt
  if grep -q 'FOUND$' clamav.txt; then echo "ClamAV flagged a file: not publishing." >&2; exit 1; fi
  SCAN="ClamAV $(clamscan --version | cut -d/ -f1-2 | sed 's/^ClamAV //'): no threats"
fi
echo "$SCAN"
# shellcheck disable=SC2086
sha256sum $FILES > SHA256SUMS.txt
cat SHA256SUMS.txt
cd ..

[ "$PUBLISH" = 1 ] || { say "Built in dist/. Run again with --publish to release $TAG."; exit 0; }

say "Publish $TAG"
NOTES=$(mktemp)
{
  echo "Nexus $VERSION. Windows: Nexus-Setup-*.exe · macOS: *-mac-arm64.zip (Apple Silicon) or *-mac-x64.zip (Intel) · Linux: .deb (x86_64 / arm64)."
  [ -n "${RELEASE_NOTES:-}" ] && [ -f "$RELEASE_NOTES" ] && { echo; cat "$RELEASE_NOTES"; }
  printf '\n### Checks\nBuilt and tested (`npm test`) on the maintainer'"'"'s build machine, not on GitHub Actions. %s. The installers are unsigned.\n' "$SCAN"
  printf '\nSHA-256 checksums (also attached as SHA256SUMS.txt):\n```\n'; cat dist/SHA256SUMS.txt; printf '```\n'
} > "$NOTES"
gh release create "$TAG" --repo "$REPO" --draft --target "$(git rev-parse HEAD)" --title "$VERSION" --notes-file "$NOTES"
# The update files (latest*.yml, blockmaps) go up with the installers; the release is only visible once all are there.
gh release upload "$TAG" --repo "$REPO" dist/Nexus-* dist/latest*.yml dist/SHA256SUMS.txt
gh release edit "$TAG" --repo "$REPO" --draft=false --latest
echo "Released: https://github.com/$REPO/releases/tag/$TAG"
