#!/bin/sh
# Start the pinned office server with the dev sign-in module and bridge hooks.
cd "$(dirname "$0")/.." && cp dev/auth.mjs src/bridge-hooks.mjs office-data/
set -a; . ./.env; set +a
OFFICE_DATA_DIR="$PWD/office-data" HOST=127.0.0.1 ORIGIN=http://localhost:3333 LOG_FORMAT=json exec mise exec -- node vendor/office-server.js serve ./office-data
