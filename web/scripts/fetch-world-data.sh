#!/usr/bin/env bash
# Worldwide fire record: the output of pipeline/g06_export_global.py (one folder per country,
# index.json, world.json), too large for git, published as a GitHub Release asset of this repo.
# Amplify runs this before the build; run it in a Codespace to work on the worldwide app.
# The release tag lives in web/data-release.txt, so a data update is a one-line change.
set -euo pipefail
cd "$(dirname "$0")/.."
TAG="$(tr -d '[:space:]' < data-release.txt)"
URL="https://github.com/KHDEVAM/FireLedger/releases/download/${TAG}/fireledger-world-data.tar.gz"
echo "fetching ${URL}"
curl -fsSL --retry 3 --retry-delay 5 "$URL" | tar -xz -C public/data
echo "world data ${TAG}: $(ls public/data | wc -l) entries in public/data"
