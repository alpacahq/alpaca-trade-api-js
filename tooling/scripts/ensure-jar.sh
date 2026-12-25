#!/usr/bin/env bash
# Ensure the pinned openapi-generator jar is present locally and matches its
# pinned SHA-256 digest before any Java invocation.
#
# curl honours the system trust store (including corporate TLS proxies) and
# writes to a temporary file that is promoted only after SHA-256 verification.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="$(node -e "const fs = require('node:fs'); const c = JSON.parse(fs.readFileSync('./openapitools.json', 'utf8'))['generator-cli']; console.log(c.version || '');")"
STORAGE="$(node -e "const fs = require('node:fs'); const c = JSON.parse(fs.readFileSync('./openapitools.json', 'utf8'))['generator-cli']; console.log(c.storageDir || '.cache/openapi-generator');")"
EXPECTED_SHA256="$(node -e "const fs = require('node:fs'); const c = JSON.parse(fs.readFileSync('./openapitools.json', 'utf8'))['generator-cli']; console.log(c.sha256 || '');")"

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Invalid generator version in openapitools.json: $VERSION" >&2
  exit 1
fi
if [[ ! "$EXPECTED_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Missing or invalid generator sha256 in openapitools.json: $EXPECTED_SHA256" >&2
  exit 1
fi

STORAGE="${STORAGE/#\~/$HOME}"
JAR="$STORAGE/$VERSION.jar"

verify_sha256() {
  local file="$1"
  local expected="$2"
  node -e "
    const crypto = require('node:crypto');
    const fs = require('node:fs');
    const actual = crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex');
    if (actual !== process.argv[2]) {
      console.error('SHA-256 mismatch for ' + process.argv[1] + ': expected ' + process.argv[2] + ', got ' + actual);
      process.exit(1);
    }
  " "$file" "$expected"
}

if [ -f "$JAR" ]; then
  if verify_sha256 "$JAR" "$EXPECTED_SHA256"; then
    echo "Generator jar verified: $JAR"
    exit 0
  fi
  echo "Removing cached jar with invalid SHA-256: $JAR" >&2
  rm -f "$JAR"
  exit 1
fi

mkdir -p "$STORAGE"
URL="https://repo1.maven.org/maven2/org/openapitools/openapi-generator-cli/${VERSION}/openapi-generator-cli-${VERSION}.jar"
echo "Downloading openapi-generator ${VERSION} ..."
echo "  $URL"
rm -f "$JAR.tmp"
curl --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 120 --max-filesize 62914560 --retry 3 --retry-delay 2 --retry-connrefused -fsSL "$URL" -o "$JAR.tmp"
if ! verify_sha256 "$JAR.tmp" "$EXPECTED_SHA256"; then
  rm -f "$JAR.tmp"
  exit 1
fi
mv "$JAR.tmp" "$JAR"
echo "Generator jar verified and written to $JAR"
