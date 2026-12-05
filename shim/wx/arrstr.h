// SPDX-License-Identifier: GPL-3.0-or-later
// Minimal stand-in for <wx/arrstr.h>: wxArrayString, wxSplit, wxJoin.
#pragma once

#include <wx/string.h>
#include <vector>

class wxArrayString : public std::vector<wxString>
{
public:
    using std::vector<wxString>::vector;
    void   Add( const wxString& s ) { push_back( s ); }
    size_t GetCount() const { return size(); }
    bool   IsEmpty() const { return empty(); }
};

// Same semantics as wx: split on sep; if escape is non-zero, an escaped
// separator is kept literally (and the escape char is dropped).
inline wxArrayString wxSplit( const wxString& str, char sep, char escape = '\\' )
{
    wxArrayString out;
    wxString      cur;

    for( size_t i = 0; i < str.size(); ++i )
    {
        char c = str[i];

        if( escape && c == escape && i + 1 < str.size() && str[i + 1] == sep )
        {
            cur.push_back( sep );
            ++i;
        }
        else if( c == sep )
        {
            out.push_back( cur );
            cur.clear();
        }
        else
        {
            cur.push_back( c );
        }
    }

    // wx returns an empty array for an empty string, otherwise always adds
    // the last token (even if empty).
    if( !str.empty() )
        out.push_back( cur );

    return out;
}

inline wxString wxJoin( const wxArrayString& arr, char sep, char escape = '\\' )
{
    wxString out;

    for( size_t i = 0; i < arr.size(); ++i )
    {
        if( i )
            out.push_back( sep );

        for( char c : arr[i] )
        {
            if( escape && c == sep )
                out.push_back( escape );
            out.push_back( c );
        }
    }

    return out;
}
