// SPDX-License-Identifier: GPL-3.0-or-later
// Stand-in for KiCad's core/profile.h.
#pragma once
#include <chrono>
struct PROF_TIMER
{
    std::chrono::steady_clock::time_point s = std::chrono::steady_clock::now();
    PROF_TIMER() = default;
    explicit PROF_TIMER( const char* ) {}
    double msecs( bool reset = false )
    {
        auto   n = std::chrono::steady_clock::now();
        double d = std::chrono::duration<double, std::milli>( n - s ).count();
        if( reset )
            s = n;
        return d;
    }
};
