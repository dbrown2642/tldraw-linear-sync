#!/bin/sh
# Download the pinned tldraw office server (office-server.lock.json) and check its checksum.
set -eu
cd "$(dirname "$0")/.." || exit 1
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
url=$(node -p "require('./office-server.lock.json').url")
want=$(node -p "require('./office-server.lock.json').sha256")
mkdir -p vendor
if [ -f vendor/office-server.js ] && [ "$(sha256 vendor/office-server.js)" = "$want" ]; then
	echo "vendor/office-server.js is already the pinned build"; exit 0
fi
curl -fsSL -o vendor/office-server.js.tmp "$url"
got=$(sha256 vendor/office-server.js.tmp)
if [ "$got" != "$want" ]; then
	rm -f vendor/office-server.js.tmp
	echo "Checksum mismatch for $url (got $got, expected $want). Not using it." >&2; exit 1
fi
mv vendor/office-server.js.tmp vendor/office-server.js
echo "fetched tldraw office $(node -p "require('./office-server.lock.json').version")"
