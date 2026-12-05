// SPDX-License-Identifier: GPL-3.0-or-later
//
// C ABI exported to JavaScript (see web/worker.js):
//
//   ptr = brd_alloc(n)        get a buffer in wasm memory, copy the file in
//   ok  = brd_run(ptr, n)     parse + export; frees the input buffer
//   brd_error()               message if brd_run returned 0
//   brd_json(), brd_json_len()
//   brd_buf_count(), brd_buf_ptr(i), brd_buf_len(i)   (int32 elements)
//   brd_free()                release all results
//
// Progress is reported through Module.onProgress(phase, done, max).
#include "brd_export.h"

#include <cstdlib>
#include <emscripten/emscripten.h>
#include <new>
#include <stdexcept>
#include <string>

EM_JS( void, js_progress, ( int phase, int done, int max ), {
    if( Module[ "onProgress" ] )
        Module[ "onProgress" ]( phase, done, max );
} );

namespace
{
BRD_EXPORT* g_out = nullptr;
std::string g_error;
} // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE uint8_t* brd_alloc( size_t n )
{
    return static_cast<uint8_t*>( std::malloc( n ? n : 1 ) );
}

EMSCRIPTEN_KEEPALIVE void brd_free()
{
    delete g_out;
    g_out = nullptr;
}

EMSCRIPTEN_KEEPALIVE int brd_run( uint8_t* data, size_t n )
{
    brd_free();
    g_error.clear();
    g_out = new( std::nothrow ) BRD_EXPORT();

    BRD_PROGRESS prog;
    prog.fn = []( int phase, int done, int max, void* ) { js_progress( phase, done, max ); };

    int ok = 0;

    try
    {
        if( !g_out )
            throw std::bad_alloc();
        BrdParseAndExport( data, n, *g_out, prog );
        ok = 1;
    }
    catch( const std::bad_alloc& )
    {
        g_error = "Ran out of memory while reading the board.";
    }
    catch( const std::exception& e )
    {
        g_error = e.what();
    }
    catch( ... )
    {
        g_error = "Unknown error while reading the board.";
    }

    std::free( data );

    if( !ok )
        brd_free();

    return ok;
}

EMSCRIPTEN_KEEPALIVE const char* brd_error()
{
    return g_error.c_str();
}

EMSCRIPTEN_KEEPALIVE const char* brd_json()
{
    return g_out ? g_out->json.c_str() : "";
}

EMSCRIPTEN_KEEPALIVE size_t brd_json_len()
{
    return g_out ? g_out->json.size() : 0;
}

EMSCRIPTEN_KEEPALIVE int brd_buf_count()
{
    return g_out ? int( g_out->bufs.size() ) : 0;
}

EMSCRIPTEN_KEEPALIVE const int32_t* brd_buf_ptr( int i )
{
    return g_out && i >= 0 && size_t( i ) < g_out->bufs.size() ? g_out->bufs[i].data() : nullptr;
}

EMSCRIPTEN_KEEPALIVE size_t brd_buf_len( int i )
{
    return g_out && i >= 0 && size_t( i ) < g_out->bufs.size() ? g_out->bufs[i].size() : 0;
}

} // extern "C"
