// SPDX-License-Identifier: GPL-3.0-or-later
// Stand-in for KiCad's core/type_helpers.h.
#pragma once
#include <type_traits>
template <typename T>
struct always_false : std::false_type
{
};
