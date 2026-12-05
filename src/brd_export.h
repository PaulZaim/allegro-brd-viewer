// SPDX-License-Identifier: GPL-3.0-or-later
//
// Turns a parsed Allegro .brd (KiCad's ALLEGRO::BRD_DB) into the data the
// boardview needs. The result is one compact JSON string (parts, pins,
// nets, layers, outline) plus a set of flat int32 buffers for the bulky
// geometry (vias, traces and copper pours, per copper layer).
//
// Coordinates are raw Allegro units (see "unit" in the JSON: mils per unit),
// Y pointing up.
#pragma once

#include <cstdint>
#include <string>
#include <vector>

struct BRD_EXPORT
{
    // Metadata. Layout is documented in brd_export.cpp (writeJson).
    std::string json;

    // Flat int32 buffers. The JSON's "bufs" object says which is which:
    //   vias            [x, y, diameter, drill, net] * n
    //   tracks[layer]   [x1, y1, x2, y2, width, net] * n
    //   fills[layer]    per pour: net, ringCount, then per ring:
    //                   pointCount, x0, y0, x1, y1, ...
    //                   Ring 0 is the outline, the rest are holes; draw
    //                   with the even-odd rule.
    std::vector<std::vector<int32_t>> bufs;
};

struct BRD_PROGRESS
{
    // phase 0: parsing objects (done/max = objects), 1: extracting
    void ( *fn )( int phase, int done, int max, void* user ) = nullptr;
    void* user = nullptr;
};

// Parses aData and fills aOut. Throws std::runtime_error with a readable
// message on failure. aData is only read during the call.
void BrdParseAndExport( const uint8_t* aData, size_t aSize, BRD_EXPORT& aOut,
                        const BRD_PROGRESS& aProgress = {} );
