# Vendored KiCad sources

These files are copied unmodified from KiCad's Allegro importer:

| | |
|---|---|
| Repository | https://gitlab.com/kicad/code/kicad (mirror: https://github.com/KiCad/kicad-source-mirror) |
| Commit | `27bc615206bf647520f2c16410369c0288e36000` (2026-12-04) |
| Path | `pcbnew/pcb_io/allegro/` |
| Files | `convert/*` (parser, block structs, stream, database) and `allegro_db_utils.{h,cpp}` |
| License | GPL-3.0-or-later; copyright headers are kept in each file. `AUTHORS.txt` is KiCad's contributor list, which those headers refer to. |

Only the binary parser is used, not KiCad's board builder (`allegro_builder.*`),
which needs the rest of pcbnew. The KiCad and wxWidgets headers these files
include are replaced by the small stand-ins in `../../shim/`.

To move to a newer KiCad commit, run `scripts/update-kicad.sh <commit-or-branch>`,
then `make native && make test BRD=your.brd`.
