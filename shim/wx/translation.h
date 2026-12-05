// SPDX-License-Identifier: GPL-3.0-or-later
// Minimal stand-in for <wx/translation.h>: _() is the identity.
#pragma once
#include <wx/string.h>
#ifndef _
#define _( s ) s
#endif
