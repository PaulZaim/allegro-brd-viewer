// SPDX-License-Identifier: GPL-3.0-or-later
//
// Native command-line build of the same parser + exporter that runs in the
// browser. Handy for debugging without a browser:
//
//   brd2json board.brd                 print stats
//   brd2json board.brd out.json        also write the metadata JSON
//
// It never writes geometry buffers; the web app is the real consumer.
#include "brd_export.h"

#include <chrono>
#include <cstdio>
#include <fstream>
#include <iterator>
#include <stdexcept>
#include <vector>

int main( int argc, char** argv )
{
    if( argc < 2 )
    {
        std::fprintf( stderr, "usage: %s file.brd [meta.json]\n", argv[0] );
        return 2;
    }

    std::ifstream f( argv[1], std::ios::binary );
    if( !f )
    {
        std::fprintf( stderr, "cannot open %s\n", argv[1] );
        return 1;
    }

    std::vector<uint8_t> data( ( std::istreambuf_iterator<char>( f ) ), {} );

    BRD_EXPORT   out;
    BRD_PROGRESS prog;
    prog.fn = []( int phase, int done, int max, void* )
    {
        if( phase == 0 )
            std::fprintf( stderr, "\rparsing %d / %d", done, max );
        else if( done == 0 )
            std::fprintf( stderr, "\nextracting\n" );
    };

    auto t0 = std::chrono::steady_clock::now();

    try
    {
        BrdParseAndExport( data.data(), data.size(), out, prog );
    }
    catch( const std::exception& e )
    {
        std::fprintf( stderr, "\nerror: %s\n", e.what() );
        return 1;
    }

    double ms = std::chrono::duration<double, std::milli>( std::chrono::steady_clock::now() - t0 ).count();

    size_t bufBytes = 0;
    for( auto& b : out.bufs )
        bufBytes += b.size() * 4;

    const size_t statsAt = out.json.rfind( "\"stats\":" );
    std::printf( "%s\n", statsAt == std::string::npos ? "{}" : out.json.c_str() + statsAt + 8 );
    std::fprintf( stderr, "%.0f ms, json %zu bytes, %zu buffers %zu bytes\n", ms, out.json.size(),
                  out.bufs.size(), bufBytes );

    if( argc > 2 )
    {
        std::ofstream o( argv[2], std::ios::binary );
        o << out.json;
    }

    return 0;
}
