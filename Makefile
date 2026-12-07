# SPDX-License-Identifier: GPL-3.0-or-later
#
#   make wasm     build/web/brdparse.{mjs,wasm}   (needs emsdk's em++ on PATH)
#   make site     dist/  = web/ + wasm, ready for GitHub Pages or any static server
#                 (SITE_URL=https://… sets the address used in sitemap.xml / robots.txt)
#   make native   build/native/brd2json            (plain g++/clang, no wxWidgets)
#   make test BRD=path/to/board.brd                 run test/sanity.mjs against the wasm
#   make serve    serve dist/ on http://localhost:8000

KICAD    := third_party/kicad/pcbnew/pcb_io/allegro
INCLUDES := -Ishim -I$(KICAD) -Isrc
PARSER   := $(KICAD)/convert/allegro_parser.cpp $(KICAD)/convert/allegro_db.cpp $(KICAD)/allegro_db_utils.cpp
EXPORT   := src/brd_export.cpp
HEADERS  := $(wildcard shim/*.h shim/*/*.h src/*.h $(KICAD)/*.h $(KICAD)/convert/*.h)

CXX      ?= g++
EMXX     ?= em++
# emsdk_env.sh puts the emsdk folder, which holds a "node" directory, on PATH.
# GNU make 4.3 then fails with "node: Permission denied", so resolve node
# through the shell (which skips directories) or use emsdk's own node.
NODE     ?= $(or $(EMSDK_NODE),$(shell command -v node))

WASM_FLAGS := -std=c++20 -O3 -fwasm-exceptions $(INCLUDES)
WASM_LINK  := -fwasm-exceptions \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createBrdParser \
  -sENVIRONMENT=web,worker \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=4GB \
  -sSTACK_SIZE=4MB -sFILESYSTEM=0 -sINVOKE_RUN=0 \
  -sEXPORTED_RUNTIME_METHODS=UTF8ToString

.PHONY: all wasm site native test serve clean
all: site

build/web/brdparse.mjs: $(PARSER) $(EXPORT) src/wasm_api.cpp $(HEADERS) Makefile
	@mkdir -p build/web
	$(EMXX) $(WASM_FLAGS) $(PARSER) $(EXPORT) src/wasm_api.cpp $(WASM_LINK) -o $@

wasm: build/web/brdparse.mjs

site: wasm
	rm -rf dist && mkdir -p dist
	cp -r web/. dist/
	cp build/web/brdparse.mjs build/web/brdparse.wasm dist/
	$(NODE) scripts/seo.mjs dist $(SITE_URL)
	$(NODE) scripts/stamp-sw.mjs dist

build/native/brd2json: $(PARSER) $(EXPORT) src/brd_cli.cpp $(HEADERS) Makefile
	@mkdir -p build/native
	$(CXX) -std=c++20 -O2 $(INCLUDES) $(PARSER) $(EXPORT) src/brd_cli.cpp -o $@

native: build/native/brd2json

test: wasm
	$(NODE) test/sanity.mjs $(BRD)

serve: site
	cd dist && python3 -m http.server 8000

clean:
	rm -rf build dist
