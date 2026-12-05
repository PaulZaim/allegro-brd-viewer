#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Re-vendor KiCad's Allegro parser at a given commit or branch (default: master).
#   scripts/update-kicad.sh [ref]
set -euo pipefail
ref="${1:-master}"
root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/third_party/kicad/pcbnew/pcb_io/allegro"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git clone --quiet --filter=blob:none --no-checkout https://github.com/KiCad/kicad-source-mirror.git "$tmp/kicad"
git -C "$tmp/kicad" sparse-checkout set --no-cone /pcbnew/pcb_io/allegro/convert/ /pcbnew/pcb_io/allegro/allegro_db_utils.h /pcbnew/pcb_io/allegro/allegro_db_utils.cpp /AUTHORS.txt
git -C "$tmp/kicad" checkout --quiet "$ref"
commit="$(git -C "$tmp/kicad" rev-parse HEAD)"
date="$(git -C "$tmp/kicad" log -1 --format=%cs)"

rm -rf "$dest/convert"
mkdir -p "$dest"
cp -r "$tmp/kicad/pcbnew/pcb_io/allegro/convert" "$dest/"
cp "$tmp/kicad/pcbnew/pcb_io/allegro/allegro_db_utils.h" "$tmp/kicad/pcbnew/pcb_io/allegro/allegro_db_utils.cpp" "$dest/"
cp "$tmp/kicad/AUTHORS.txt" "$root/third_party/kicad/AUTHORS.txt"

sed -i -E "s/^\| Commit \|.*$/| Commit | \`$commit\` ($date) |/" "$root/third_party/kicad/UPSTREAM.md"
echo "Vendored KiCad $commit ($date). Now run: make native && make test BRD=your.brd"
