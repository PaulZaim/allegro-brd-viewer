// SPDX-License-Identifier: GPL-3.0-or-later
// Minimal stand-in for <wx/log.h>. Tracing and asserts compile away.
#pragma once

#include <wx/string.h>

struct wxLog
{
    static bool IsAllowedTraceMask( const char* ) { return false; }
};

// Arguments are still evaluated (like a function call) but nothing is
// formatted or printed. Real wx skips formatting when the mask is off, too.
template <typename... Args>
inline void wxLogTrace( Args&&... ) {}

template <typename... Args>
inline void wxLogWarning( Args&&... ) {}

template <typename... Args>
inline void wxLogError( Args&&... ) {}

template <typename... Args>
inline void wxLogMessage( Args&&... ) {}

template <typename... Args>
inline void wxLogDebug( Args&&... ) {}

#define wxASSERT( cond ) ( (void) 0 )
#define wxASSERT_MSG( cond, msg ) ( (void) 0 )
#define wxFAIL_MSG( msg ) ( (void) 0 )
#define wxFAIL ( (void) 0 )
#define wxCHECK( cond, rv ) \
    do                      \
    {                       \
        if( !( cond ) )     \
            return rv;      \
    } while( 0 )
#define wxCHECK_MSG( cond, rv, msg ) wxCHECK( cond, rv )
#define wxCHECK_RET( cond, msg ) \
    do                           \
    {                            \
        if( !( cond ) )          \
            return;              \
    } while( 0 )
