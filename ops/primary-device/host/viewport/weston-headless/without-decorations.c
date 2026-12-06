/*
 * The headless backend draws window decorations (--decorate) with Weston's cairo helpers, which a
 * meson build links in statically. The primary device's display never has decorations, so this build
 * leaves them out: theme_create() fails, and the backend then refuses --decorate at startup. The other
 * functions are reached only through a frame or theme, which never exists here.
 */
#include "config.h"

#include <stdlib.h>

#include "shared/cairo-util.h"
#include "gl-borders.h"

struct theme *
theme_create(void)
{
	return NULL;
}

void
theme_destroy(struct theme *t)
{
	abort();
}

struct frame *
frame_create(struct theme *t, int32_t width, int32_t height, uint32_t buttons, const char *title,
	     cairo_surface_t *icon)
{
	return NULL;
}

void
frame_destroy(struct frame *frame)
{
	abort();
}

void
frame_resize_inside(struct frame *frame, int32_t width, int32_t height)
{
	abort();
}

int32_t
frame_width(struct frame *frame)
{
	abort();
}

int32_t
frame_height(struct frame *frame)
{
	abort();
}

void
frame_interior(struct frame *frame, int32_t *x, int32_t *y, int32_t *width, int32_t *height)
{
	abort();
}

uint32_t
frame_status(struct frame *frame)
{
	abort();
}

void
weston_gl_borders_update(struct weston_gl_borders *borders, struct frame *frame, struct weston_output *output)
{
	abort();
}

/* Called on every output's teardown; with no frame no border was ever set, so there is nothing to undo. */
void
weston_gl_borders_fini(struct weston_gl_borders *borders, struct weston_output *output)
{
}
