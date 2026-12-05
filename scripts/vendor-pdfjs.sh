#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Vendor Mozilla pdf.js (Apache-2.0) into web/vendor/pdfjs.
#   scripts/vendor-pdfjs.sh [version]
# Only the runtime pieces the schematic viewer needs are copied: the library,
# its worker, standard fonts, CMaps, image-decoder wasm and ICC profiles.
set -euo pipefail
ver="${1:-6.5.438}"
root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/web/vendor/pdfjs"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

(cd "$tmp" && npm pack --silent "pdfjs-dist@$ver" >/dev/null && tar xzf pdfjs-dist-*.tgz)
p="$tmp/package"
rm -rf "$dest" && mkdir -p "$dest/wasm"
cp "$p/build/pdf.min.mjs" "$p/build/pdf.worker.min.mjs" "$p/LICENSE" "$dest/"
cp -r "$p/standard_fonts" "$p/cmaps" "$p/iccs" "$dest/"
# Image decoders and colour management; the QuickJS scripting engine is not needed.
cp "$p"/wasm/{openjpeg.wasm,openjpeg_nowasm_fallback.js,jbig2.wasm,jbig2_nowasm_fallback.js,qcms_bg.wasm} "$dest/wasm/"
cp "$p"/wasm/LICENSE_{OPENJPEG,PDFJS_OPENJPEG,JBIG2,PDFJS_JBIG2,QCMS,PDFJS_QCMS} "$dest/wasm/"
cat > "$dest/VENDOR.md" <<EOT
# pdf.js

Mozilla pdf.js, from the npm package \`pdfjs-dist@$ver\`, unmodified.
License: Apache-2.0 (see LICENSE); bundled fonts and decoders carry their own
licenses (standard_fonts/LICENSE_*, wasm/LICENSE_*, iccs/LICENSE).
Refresh with \`scripts/vendor-pdfjs.sh <version>\`.
EOT
du -sh "$dest"
