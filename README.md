# allegro-brd-viewer

A boardview for motherboard repair that opens **Cadence Allegro `.brd` files directly in your browser**. Pick or drop a file and it is parsed on your machine with WebAssembly. Then click a pin to light up its net, search parts and nets, flip to the bottom side, measure distances, and keep diode-mode notes per net.

**Your board and schematic files never leave your computer.** There is no server and no upload, and the page loads nothing from other sites: no CDNs, fonts or analytics. A Content-Security-Policy enforces this, so the page cannot send data to any other host. After the first visit the app also works offline.

The parser is [KiCad](https://www.kicad.org/)'s Allegro importer, compiled to WebAssembly.

## Using it

1. Open the site (for example `https://paulzaim.github.io/allegro-brd-viewer/`).
2. Click **Open…** or drop a file anywhere on the page (several at once for an ASC set or a board + schematic pair). An 80 MB, 1.8 M-object board opens in about a second.
3. Navigate:

| | |
|---|---|
| Pan / zoom | drag · mouse wheel · pinch · the + / − / fit buttons at the bottom right |
| Select | click a pin, via or trace for its net (all layers); click a part body or its name label for its pin/net table (the name always selects the part, even over a big ground pad). Click the part or net name at the top of the right panel to jump to it on the board, switching sides if needed |
| Back | the ‹ button left of the search box, `Backspace`, `Alt`+`←` or the mouse's back button returns to the previously selected part or net (and the one before that, …) |
| Open… / `O` | the file menu: switch between the boards and schematics already open in this tab (instantly, keeping each board's side and zoom; a board's schematic comes along), choose new files, or recent files. `Esc` goes back to the board |
| Keys | `B` flip side · `F` fit · `+`/`−` zoom · `/` search · `M` measure · `O` file menu · `S` board/split/schematic · `PgUp`/`PgDn` schematic page · `Esc` clear · `Backspace` back |
| Theme | ☀/☾ button at the top right; follows the system setting until you pick one |
| Layers menu | pours, traces, vias, ghost of the other side, per copper layer |

The bottom side is shown mirrored, as if you had flipped the board over.

**Schematic.** Open the board's schematic PDF too: pick both files at once, drop them together, or add the PDF later. A **Board / Split / Schematic** switch appears; `S` cycles through them.
- Selecting a part or net on the board jumps the schematic to the sheet where it appears and highlights it (pink for parts, cyan for nets). The right panel lists every page it is on; click a page chip to go there. Multi-section symbols such as `UH2A`, `UH2B` count as `UH2`.
- In the schematic, part and net names that exist on the board are clickable: hovering shows what it is, clicking selects it on the board and jumps there.
- Scroll the schematic like a document (mouse wheel or two fingers; Shift+wheel scrolls sideways); keep scrolling past the end of a page to turn to the next one. Ctrl/Cmd + wheel, pinch or the +/− buttons zoom. Find in schematic searches all text (Enter / Shift+Enter or the ‹ › buttons for next / previous). Selecting a part or net on the board puts it in the find box with its exact occurrences (including symbol sections such as `UH2A`), so ‹ › steps through every place it appears. `PgUp`/`PgDn` change page. The schematic always stays black-on-white, also in dark mode.
- **Same value:** a part's panel shows its value and how many parts on the board share it ("Same value: 84 on this board"). Click that to outline them all in amber (dimmer on the other side) and list them; `Backspace` returns to the part. The value comes from the board file when it has one (Dell/Compal files such as `0.22U_0201_6.3V6M`); otherwise it is read off the schematic next to the part's name, for two-pin parts only, and marked "(from schematic)". Checked against Dell boards that carry real values, about 98% of schematic readings were right, so confirm a donor part on the schematic before you lift it. With no value anywhere, parts are grouped by footprint.
- Copy text from the schematic (part numbers, values, net names): double-click a word, long-press it on a touch screen, or Shift+drag a box around several. The selection turns blue and is copied to the clipboard straight away; `Ctrl`/`Cmd`+`C` copies it again. Board view PDFs work the same way.
- The board summary says how many of the board's parts were found in the schematic, so a mismatched PDF is easy to spot.

This needs a schematic with real text (most vendor PDFs); a scanned image has nothing to link.

**Net notes.** Select a net and type a diode-mode reading, a voltage, or anything else. Notes are saved in this browser (localStorage) and keyed to the board's content, so a renamed copy of the file keeps its notes. **Export notes** and **Import notes** move them between machines as JSON.

**Recent files** are off by default. Tick *Keep recent files on this device* to keep the last six boards in this browser's IndexedDB. A board opened with its schematic (together, or by adding the PDF while the board is shown) is kept as a pair: one entry that reopens both. Unticking it deletes them all.

Opening a board on its own shows just that board; the previous board's schematic stays available in the Open… menu but is not shown next to it.

### Supported files

* Cadence Allegro **binary** `.brd` files, version 16.0 and later, as far as KiCad's importer supports them. Tested with Allegro 17.2 (Dell LA-H811P) and 16.5 (LA-C361P).
* **Test-Link / BRDOUT `.brd`** (`web/testlink.mjs`), plain or in the encoded form many Apple boardviews use (each byte rotated and inverted; the file starts with `23 E2 63 28`): outline, parts with sides, pins and nets, and test-fixture nails as test points (a pin with no net takes the net of its nail). The format has no pin names or pad sizes, so pins are numbered in order and sized from their spacing. Allegro binaries and Test-Link text files are told apart by their first bytes.
* **GenCAD 1.4** `.cad` files (`web/gencad.mjs`): board outline, pads and padstacks, shapes, component placement (side, rotation, mirroring), part values, nets, and traces/vias when the file has `$ROUTES`. Many boardview `.cad` files carry only parts, pins and nets; pins without a pad size get one from their spacing. Files that come out mirrored (some converters keep a y-down source's coordinates) are detected from the pin-numbering direction of the ICs and flipped back. Tested with LA-K411P Rev 1.0 (pins and nets only) and LA-J143P Rev 1.0 (a CAMCAD export with rotated and mirrored parts and vias). `make test` checks placement on any board with vias: pins must sit near vias of their own net.
* **Tebo-ICT and VayoPro-Test Expert ASC** sets (`web/asc.mjs`; VayoPro writes no section titles, so its files are recognised by their column headers): pick or drop the `.asc` files together (`Pins.asc` is required; `Parts.asc`, `Format.asc` and `Nails.asc` add rotation and footprint names, the board outline and test points). They are joined into one board, so the file menu, recent files and pairs treat the set as one file. ASC has no pad sizes or copper; pins are sized from their spacing.
* **XZZ `.pcb`** (`web/xzz.mjs`, layout as in OpenBoardView's XZZPCBFile): outline, nets, copper and test pads are read directly. The part and pin records are DES-encrypted; the key is not included in this app. On first open the app asks for it (the same "XZZ PCB Key" OpenBoardView uses) and keeps it in this browser only; without it the board opens with its outline and test pads. XZZ files draw the board twice (the top, and the bottom as seen from below next to it); the bottom copy is folded back onto the top using each part's side, so Top/Bottom work as for other formats. `XZZ_KEY=… node test/sanity.mjs board.pcb` checks a file without storing the key.
* **OpenBoardView `.bvr`**, `BVRAW_FORMAT_1` (inches, one line per pin; pads sized from their spacing) and `BVRAW_FORMAT_3` (`web/bvr.mjs`). Format 3: parts, pins with sides, nets, pad sizes and the board outline. Pinless `...-n` parts (how OpenBoardView writes XZZ test pads) become test points. The `_bvr.sqlite3` file OpenBoardView keeps next to it holds its own notes and is not needed.
* **Board view PDFs**: a PDF that is a drawing of the board (a few pages made mostly of part names) opens in the board pane in its own PDF viewer. It has no pins or nets, so it is linked to the schematic by part name: click a part in either PDF to find it in the other, and search finds parts on it. The app tells board view PDFs from schematics by their content (or a name containing "boardview").


OpenBoardView's `*.sqlite3` annotation files are not read; this app keeps its own per-net notes.

## How it works

```
 File ──► worker.js ──► brdparse.wasm ─────────────────────► app.js (canvas)
          (Web Worker)   KiCad Allegro parser + exporter      JSON + Int32Arrays,
                         → JSON (parts, pins, nets, layers)   transferred, not copied
                         → Int32Arrays (vias, traces, pours)
```

* `third_party/kicad/`: KiCad's binary Allegro parser, vendored unmodified (see below).
* `shim/`: small stand-ins for the wxWidgets and KiCad headers the parser includes, so no wx library is needed, natively or in wasm. `wxString` is a `std::string`. `wxString::Format` is a variadic template that turns string arguments into `const char*` before calling `snprintf`. `wxLogTrace` and the `wxASSERT` family compile to nothing.
* `src/brd_export.cpp`: walks the parsed database and extracts parts, values, pins with nets and pad shapes, part and board outlines, traces, vias and copper pours with their holes. Coordinates are 0.01 mil, Y up. Boards in other units are rescaled.
* `src/wasm_api.cpp`: a plain C ABI (`brd_alloc`, `brd_run`, `brd_json`, `brd_buf_*`, `brd_free`), with progress reported once every 16k objects.
* `web/schematic.js`: the schematic pane. [pdf.js](https://mozilla.github.io/pdf.js/) renders the PDF and extracts every word with its position; `app.js` decides which words are parts or nets. pdf.js is vendored in `web/vendor/pdfjs/` (see `VENDOR.md`; refresh with `scripts/vendor-pdfjs.sh`) and loaded only when a PDF is opened.
* `web/`: the viewer (`index.html`, `app.js`), the worker, and a service worker that caches the app's own files for offline use. It never sees board data, because files are read from disk with no `fetch()`.

Drawing stays responsive on large boards in three ways. While you zoom or pan, the last frame is moved and scaled as a picture, and a sharp redraw follows about 120 ms after you stop. When zoomed out, the static board (pours, traces, vias, both sides' parts) is drawn from a cached bitmap, with half-size copies for further zoom-out, instead of redrawing every object. Part and pin shapes are built once per board.

Each file gets a fresh worker, which is terminated once the result arrives, so the parser's memory (about 360 MB of wasm heap for an 80 MB board) is released right away.

## Building locally

You need [emsdk](https://emscripten.org/docs/getting_started/downloads.html), Node.js 18+, Python 3 and make.

```sh
git clone https://github.com/emscripten-core/emsdk.git ~/emsdk
~/emsdk/emsdk install 3.1.52 && ~/emsdk/emsdk activate 3.1.52
source ~/emsdk/emsdk_env.sh

make site        # build/web/brdparse.{mjs,wasm} and dist/
make serve       # http://localhost:8000
```

Emscripten **3.1.52** is the tested version, and CI pins the same one. Other targets:

```sh
make native                          # build/native/brd2json, plain g++/clang, no wxWidgets
./build/native/brd2json board.brd    # print stats; add meta.json to also write the JSON

make test BRD=path/to/board.brd      # run the browser build (wasm, or the GenCAD reader for .cad) in Node and check it
python3 test/e2e.py path/to/board.brd [--pdf schematic.pdf]   # headless Chromium: open, search, schematic links, offline reload, no outside requests
```

`make test` cross-checks the geometry buffers against the stats. It also applies any `test/expect-*.json` that matches the board, for example `expect-la-h811p.json`, which checks part, pin, net and via counts and four known pin-to-net pairs. The board itself is never in the repo, so CI only builds. Run the checks locally with your own file.

## Deploying (GitHub Pages)

`make site` also writes `robots.txt` and `sitemap.xml` (`scripts/seo.mjs`) for `SITE_URL` (default `https://paulzaim.github.io/allegro-brd-viewer/`; `make site SITE_URL=…` for another address). Note that crawlers only read `robots.txt` at the root of a host, so on a GitHub *project* site it takes effect only if the same rules (and the `Sitemap:` line) are also in the user site repository (`<user>.github.io`). The sitemap works from its project path when submitted in Google Search Console / Bing Webmaster Tools.

`.github/workflows/pages.yml` installs emsdk, builds the native CLI as a compile check, builds the site, and deploys `dist/` to Pages on every push to `main`. Pull requests are built but not deployed. To enable it, go to *Settings → Pages → Build and deployment → Source* and choose **GitHub Actions**.

The workflow also fails if any `.brd`, `.cad`, `.pdf`, `.sqlite3`, `board.json` or `fills.json` is tracked.

## Never commit board data

Boards and schematics are often vendor-confidential. `.gitignore` excludes `*.brd`, `*.cad` and `*.pdf` (any case), OpenBoardView `*.sqlite3` notes, `board.json`, `fills.json` and exported notes. Keep your boards outside the repo, or rely on these ignores, and check `git status` before committing.

## KiCad sources

KiCad's Allegro parser is **vendored** in `third_party/kicad/`. The files are unmodified, KiCad's copyright headers are kept, and the commit is pinned in [`third_party/kicad/UPSTREAM.md`](third_party/kicad/UPSTREAM.md). Why vendor rather than fetch in CI:

* **Reproducible builds.** The importer is under active development upstream, and files are still being split and moved, so a CI build against KiCad master could break on any given day.
* **License.** The GPL sources that make up the wasm binary sit next to the site code, with their headers.

To update: `scripts/update-kicad.sh <commit-or-branch>`, then `make native && make test BRD=...`. If upstream starts using more of wx or KiCad core, the shims in `shim/` may need a few more members.

## License and credits

**GPL-3.0-or-later** (see [`LICENSE`](LICENSE)). The parser is KiCad code, so the whole app, including the compiled `.wasm` served from Pages, is covered by the GPL.

* Allegro `.brd` parsing: **KiCad's Allegro importer** (`pcbnew/pcb_io/allegro`), Copyright Quilter and The KiCad Developers (see `third_party/kicad/AUTHORS.txt`), GPL-3.0-or-later.
* Schematic rendering: **Mozilla pdf.js**, Apache-2.0 (`web/vendor/pdfjs/LICENSE`), with its bundled fonts and image decoders under their own licenses. Apache-2.0 code may be combined into a GPL-3.0 work.
* IBM Plex Sans and IBM Plex Mono fonts: Copyright IBM Corp., SIL Open Font License 1.1 (`web/fonts/OFL.txt`), taken from the `@fontsource` packages.
* Not affiliated with Cadence, KiCad or any board vendor. "Allegro" is a trademark of Cadence Design Systems.
