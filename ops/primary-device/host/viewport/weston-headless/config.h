/*
 * The few build settings headless.c and the headers it includes read, for building the headless backend
 * on its own (build.sh) instead of through Weston's meson. ENABLE_EGL stays unset: gl-renderer.h then
 * declares the EGL types with the same sizes, so the GL renderer's interface keeps its layout.
 */
#ifndef WABP_WESTON_HEADLESS_CONFIG_H
#define WABP_WESTON_HEADLESS_CONFIG_H

#define _GNU_SOURCE 1
#define BUILD_HEADLESS_COMPOSITOR 1
#define HAVE_STRCHRNUL 1
#define HAVE_UNREACHABLE 1
#define HAVE_BUILTIN_POPCOUNT 1
#define HAVE_BUILTIN_BSWAP32 1
#define HAVE_BUILTIN_CLZ 1

#endif
