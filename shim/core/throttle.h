// SPDX-License-Identifier: GPL-3.0-or-later
// Stand-in for KiCad's core/throttle.h. Never ready: progress is reported
// by the PROGRESS_REPORTER shim instead.
#pragma once
#include <chrono>
struct THROTTLE
{
    explicit THROTTLE( std::chrono::milliseconds ) {}
    bool Ready() { return false; }
};
