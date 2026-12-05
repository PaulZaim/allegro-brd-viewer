// SPDX-License-Identifier: GPL-3.0-or-later
// Stand-in for KiCad's PROGRESS_REPORTER. The parser calls AdvanceProgress()
// once per object; we forward a coarse count to a callback so the web
// worker can show a progress bar.
#pragma once
#include <wx/string.h>

struct PROGRESS_REPORTER
{
    using CALLBACK = void ( * )( int aDone, int aMax, void* aUser );

    CALLBACK m_cb = nullptr;
    void*    m_user = nullptr;
    int      m_max = 0;
    int      m_done = 0;
    int      m_every = 16384;

    void AdvancePhase( const wxString& ) {}
    void AddPhases( int ) {}
    void SetMaxProgress( int aMax ) { m_max = aMax; m_done = 0; }
    void KeepRefreshing() {}

    void AdvanceProgress()
    {
        if( m_cb && ( ++m_done % m_every ) == 0 )
            m_cb( m_done, m_max, m_user );
    }
};
