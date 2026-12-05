// SPDX-License-Identifier: GPL-3.0-or-later
// Minimal stand-in for KiCad's ki_exception.h.
#pragma once
#include <wx/string.h>
#include <wx/log.h>
#include <wx/translation.h>

struct IO_ERROR
{
    wxString msg;
    IO_ERROR() = default;
    IO_ERROR( const wxString& m ) : msg( m ) {}
    virtual ~IO_ERROR() = default;
    virtual const wxString What() const { return msg; }
    virtual const wxString Problem() const { return msg; }
};

#define THROW_IO_ERROR( x ) throw IO_ERROR( x )
#define THROW_IO_ERRORF( fmt, ... ) throw IO_ERROR( wxString::Format( fmt, ##__VA_ARGS__ ) )
