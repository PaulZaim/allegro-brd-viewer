// SPDX-License-Identifier: GPL-3.0-or-later
//
// Minimal stand-in for <wx/string.h>, just enough for KiCad's Allegro parser
// (pcbnew/pcb_io/allegro/convert + allegro_db_utils) to build without
// linking wxWidgets. wxString is a std::string holding raw bytes (UTF-8 or
// whatever the .brd contains); no locale conversion is done.
#pragma once

#include <cstdarg>
#include <cstdio>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>

typedef char wxChar;
typedef unsigned char wxUniChar_t;

#ifndef wxT
#define wxT( x ) x
#endif
#ifndef wxS
#define wxS( x ) x
#endif

class wxString : public std::string
{
public:
    using std::string::string;
    wxString() = default;
    wxString( const std::string& s ) : std::string( s ) {}
    wxString( std::string&& s ) : std::string( std::move( s ) ) {}
    wxString( std::string_view s ) : std::string( s ) {}
    // wxString( const char*, size_t ) is inherited; it keeps embedded NULs
    // like wx does, so Trim() handles the padding of fixed-size fields.

    const std::string& ToStdString() const { return *this; }
    const char*        mb_str() const { return c_str(); }
    const char*        utf8_str() const { return c_str(); }
    const char*        wx_str() const { return c_str(); }
    std::string        ToUTF8() const { return *this; }

    bool IsEmpty() const { return empty(); }
    size_t Len() const { return size(); }

    bool StartsWith( std::string_view p ) const
    {
        return size() >= p.size() && compare( 0, p.size(), p ) == 0;
    }

    bool EndsWith( std::string_view p ) const
    {
        return size() >= p.size() && compare( size() - p.size(), p.size(), p ) == 0;
    }

    wxString Mid( size_t first, size_t count = npos ) const
    {
        if( first >= size() )
            return wxString();
        return wxString( substr( first, count ) );
    }

    wxString Left( size_t n ) const { return wxString( substr( 0, n ) ); }

    wxString Upper() const
    {
        wxString r( *this );
        for( char& c : r )
            if( c >= 'a' && c <= 'z' )
                c = char( c - 32 );
        return r;
    }

    // wx's Trim(true) strips trailing whitespace. Fixed-width .brd fields are
    // NUL padded, so treat NUL as whitespace too.
    wxString& Trim( bool fromRight = true )
    {
        auto ws = []( char c ) { return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\0'; };

        if( fromRight )
        {
            while( !empty() && ws( back() ) )
                pop_back();
        }
        else
        {
            size_t i = 0;
            while( i < size() && ws( ( *this )[i] ) )
                ++i;
            erase( 0, i );
        }
        return *this;
    }

    template <typename T>
    wxString& operator<<( const T& v )
    {
        if constexpr( std::is_convertible_v<const T&, std::string_view> )
            append( std::string_view( v ) );
        else if constexpr( std::is_same_v<T, char> )
            push_back( v );
        else if constexpr( std::is_arithmetic_v<T> )
            append( std::to_string( v ) );
        else
            static_assert( sizeof( T ) == 0, "wxString shim: unsupported operator<< type" );
        return *this;
    }

    // printf-style formatting. Arguments that are strings are turned into
    // const char* first: KiCad passes wxString to %s, which real wx handles
    // but plain C varargs would not.
    template <typename... Args>
    static wxString Format( const char* fmt, Args&&... args )
    {
        return vformat( fmt, conv( std::forward<Args>( args ) )... );
    }

    template <typename... Args>
    static wxString Format( const std::string& fmt, Args&&... args )
    {
        return Format( fmt.c_str(), std::forward<Args>( args )... );
    }

private:
    template <typename T>
    static auto conv( T&& v )
    {
        using U = std::decay_t<T>;
        if constexpr( std::is_base_of_v<std::string, U> )
            return v.c_str();
        else if constexpr( std::is_enum_v<U> )
            return static_cast<long long>( v );
        else
            return v;
    }

    static wxString vformat( const char* fmt, ... )
    {
        va_list ap;
        va_start( ap, fmt );
        va_list ap2;
        va_copy( ap2, ap );
        int n = std::vsnprintf( nullptr, 0, fmt, ap );
        va_end( ap );

        wxString out;
        if( n > 0 )
        {
            out.resize( size_t( n ) );
            std::vsnprintf( out.data(), size_t( n ) + 1, fmt, ap2 );
        }
        va_end( ap2 );
        return out;
    }
};

inline wxString operator+( const wxString& a, const wxString& b )
{
    wxString r( a );
    r.append( b );
    return r;
}

inline wxString operator+( const wxString& a, const char* b )
{
    wxString r( a );
    r.append( b );
    return r;
}

inline wxString operator+( const char* a, const wxString& b )
{
    wxString r( a );
    r.append( b );
    return r;
}

#include <wx/arrstr.h>
