/*
 * A Wayland client that holds its window the way Waydroid's composer does in full-UI mode
 * (lineage-20 hwcomposer/wayland-hwc.cpp, window::create and xdg_toplevel_handle_configure):
 *  - the toplevel's own surface is a 1x1 black buffer stretched by wp_viewport to the size of the
 *    first configure, and never resized again;
 *  - the content is one subsurface layer at (0,0), drawn at the display's size;
 *  - a configure with a new size sets the window geometry to it at once; the layer follows a little
 *    later (Android's hotplug and relayout), committed with the parent like every frame.
 * The layer shows where it lands: a green 16 px border, red top-left and blue bottom-right squares.
 *
 * Set WABP_MIMIC_EARLY_FRAME=1 to commit the changed geometry before the xdg_surface
 * ack, as can happen with Waydroid's independent drawing thread. A grow from 840x862
 * to 1316x1268 used to cause a fatal fullscreen protocol error in this order.
 *
 * A check of kiosk-shell-waydroid-resize.patch (or of a new Weston) without Android: run it as the only
 * client of a throwaway headless Weston that loads the viewport module, resize through the bridge, and
 * look at the frames. With Weston's own kiosk-shell the pattern lands offset after a resize and a resize
 * back to the first size never reaches the client (no "configured" line on stderr); with the patched one
 * every frame shows the whole pattern from (0,0).
 *   wayland-scanner client-header xdg-shell.xml xdg-shell-client-protocol.h (and private-code to
 *   xdg-shell-protocol.c; the same for viewporter.xml), then
 *   gcc -O2 -Wall -I. -o waydroid-mimic waydroid-mimic.c xdg-shell-protocol.c viewporter-protocol.c -lwayland-client
 */
#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"
#include "viewporter-client-protocol.h"

struct state {
	struct wl_compositor *compositor;
	struct wl_subcompositor *subcompositor;
	struct wl_shm *shm;
	struct xdg_wm_base *wm_base;
	struct wp_viewporter *viewporter;
	struct wl_surface *main;
	struct xdg_surface *xdg_surface;
	struct xdg_toplevel *toplevel;
	struct wp_viewport *main_viewport;
	struct wl_surface *layer;
	struct wl_subsurface *layer_sub;
	int width, height;        /* the display's size (last configure) */
	int pending_width, pending_height;
	int configured;
	int layer_width, layer_height;
	long long relayout_at;
};

static long long now_ms(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec * 1000LL + ts.tv_nsec / 1000000;
}

static struct wl_buffer *make_buffer(struct state *s, int width, int height, int pattern)
{
	size_t size = (size_t)width * height * 4;
	int fd = memfd_create("mimic", MFD_CLOEXEC);
	if (fd < 0 || ftruncate(fd, size) < 0) { perror("memfd"); exit(1); }
	uint32_t *px = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (px == MAP_FAILED) { perror("mmap"); exit(1); }
	for (int y = 0; y < height; y++)
		for (int x = 0; x < width; x++) {
			uint32_t c = 0xff000000;
			if (pattern) {
				c = 0xff303030;
				if (x < 16 || y < 16 || x >= width - 16 || y >= height - 16) c = 0xff00ff00;
				if (x >= 16 && x < 136 && y >= 16 && y < 136) c = 0xffff0000;
				if (x >= width - 136 && x < width - 16 && y >= height - 136 && y < height - 16) c = 0xff0000ff;
			}
			px[y * width + x] = c;
		}
	munmap(px, size);
	struct wl_shm_pool *pool = wl_shm_create_pool(s->shm, fd, size);
	struct wl_buffer *buffer = wl_shm_pool_create_buffer(pool, 0, width, height, width * 4, WL_SHM_FORMAT_ARGB8888);
	wl_shm_pool_destroy(pool);
	close(fd);
	return buffer;
}

static void buffer_release(void *data, struct wl_buffer *buffer) { wl_buffer_destroy(buffer); }
static const struct wl_buffer_listener buffer_listener = { buffer_release };

static void draw_layer(struct state *s)
{
	struct wl_buffer *buffer = make_buffer(s, s->width, s->height, 1);
	wl_buffer_add_listener(buffer, &buffer_listener, NULL);
	wl_surface_attach(s->layer, buffer, 0, 0);
	wl_surface_damage(s->layer, 0, 0, INT32_MAX, INT32_MAX);
	wl_surface_commit(s->layer);
	s->layer_width = s->width;
	s->layer_height = s->height;
	fprintf(stderr, "mimic: layer drawn at %dx%d\n", s->width, s->height);
}

static void wm_ping(void *data, struct xdg_wm_base *wm, uint32_t serial) { xdg_wm_base_pong(wm, serial); }
static const struct xdg_wm_base_listener wm_listener = { wm_ping };

static void toplevel_configure(void *data, struct xdg_toplevel *t, int32_t width, int32_t height, struct wl_array *states)
{
	struct state *s = data;
	if (width > 1 && height > 1) {
		s->pending_width = width;
		s->pending_height = height;
		if (s->layer && getenv("WABP_MIMIC_EARLY_FRAME") &&
		    (s->width != width || s->height != height)) {
			s->width = width;
			s->height = height;
			xdg_surface_set_window_geometry(s->xdg_surface, 0, 0, width, height);
			draw_layer(s);
			wl_surface_commit(s->main);
			fprintf(stderr, "mimic: early frame %dx%d\n", width, height);
		}
	}
}
static void toplevel_close(void *data, struct xdg_toplevel *t) { exit(0); }
static const struct xdg_toplevel_listener toplevel_listener = { toplevel_configure, toplevel_close };

static void surface_configure(void *data, struct xdg_surface *xs, uint32_t serial)
{
	struct state *s = data;
	xdg_surface_ack_configure(xs, serial);
	if (!s->configured) {
		s->configured = 1;
		return;
	}
	if (s->pending_width && (s->pending_width != s->width || s->pending_height != s->height)) {
		s->width = s->pending_width;
		s->height = s->pending_height;
		/* As Waydroid: the window geometry at once, the content after Android's relayout. */
		xdg_surface_set_window_geometry(s->xdg_surface, 0, 0, s->width, s->height);
		s->relayout_at = now_ms() + 300;
		fprintf(stderr, "mimic: configured %dx%d\n", s->width, s->height);
	}
}
static const struct xdg_surface_listener surface_listener = { surface_configure };

static void global(void *data, struct wl_registry *r, uint32_t name, const char *iface, uint32_t version)
{
	struct state *s = data;
	if (!strcmp(iface, wl_compositor_interface.name)) s->compositor = wl_registry_bind(r, name, &wl_compositor_interface, 4);
	else if (!strcmp(iface, wl_subcompositor_interface.name)) s->subcompositor = wl_registry_bind(r, name, &wl_subcompositor_interface, 1);
	else if (!strcmp(iface, wl_shm_interface.name)) s->shm = wl_registry_bind(r, name, &wl_shm_interface, 1);
	else if (!strcmp(iface, xdg_wm_base_interface.name)) s->wm_base = wl_registry_bind(r, name, &xdg_wm_base_interface, 1);
	else if (!strcmp(iface, wp_viewporter_interface.name)) s->viewporter = wl_registry_bind(r, name, &wp_viewporter_interface, 1);
}
static void global_remove(void *data, struct wl_registry *r, uint32_t name) {}
static const struct wl_registry_listener registry_listener = { global, global_remove };

int main(void)
{
	struct state s = { 0 };
	struct wl_display *display = wl_display_connect(NULL);
	if (!display) { fprintf(stderr, "mimic: no display\n"); return 1; }
	struct wl_registry *registry = wl_display_get_registry(display);
	wl_registry_add_listener(registry, &registry_listener, &s);
	wl_display_roundtrip(display);
	if (!s.compositor || !s.subcompositor || !s.shm || !s.wm_base || !s.viewporter) {
		fprintf(stderr, "mimic: missing globals\n");
		return 1;
	}
	xdg_wm_base_add_listener(s.wm_base, &wm_listener, &s);

	s.main = wl_compositor_create_surface(s.compositor);
	s.main_viewport = wp_viewporter_get_viewport(s.viewporter, s.main);
	s.xdg_surface = xdg_wm_base_get_xdg_surface(s.wm_base, s.main);
	xdg_surface_add_listener(s.xdg_surface, &surface_listener, &s);
	s.toplevel = xdg_surface_get_toplevel(s.xdg_surface);
	xdg_toplevel_add_listener(s.toplevel, &toplevel_listener, &s);
	xdg_toplevel_set_maximized(s.toplevel);
	xdg_toplevel_set_app_id(s.toplevel, "Waydroid");
	wl_surface_commit(s.main);
	while (!s.configured) wl_display_roundtrip(display);
	s.width = s.pending_width ? s.pending_width : 720;
	s.height = s.pending_height ? s.pending_height : 1600;
	fprintf(stderr, "mimic: first size %dx%d\n", s.width, s.height);

	/* The 1x1 background, stretched to the first size for good. */
	struct wl_buffer *bg = make_buffer(&s, 1, 1, 0);
	wl_surface_attach(s.main, bg, 0, 0);
	wp_viewport_set_source(s.main_viewport, wl_fixed_from_int(0), wl_fixed_from_int(0), wl_fixed_from_int(1), wl_fixed_from_int(1));
	wp_viewport_set_destination(s.main_viewport, s.width, s.height);
	xdg_surface_set_window_geometry(s.xdg_surface, 0, 0, s.width, s.height);

	s.layer = wl_compositor_create_surface(s.compositor);
	s.layer_sub = wl_subcompositor_get_subsurface(s.subcompositor, s.layer, s.main);
	wl_subsurface_set_position(s.layer_sub, 0, 0);
	draw_layer(&s);
	wl_surface_commit(s.main);
	wl_display_flush(display);

	long long next_frame = now_ms();
	for (;;) {
		struct pollfd pfd = { wl_display_get_fd(display), POLLIN, 0 };
		while (wl_display_prepare_read(display) != 0) {
			if (wl_display_dispatch_pending(display) < 0)
				return 1;
		}
		wl_display_flush(display);
		if (poll(&pfd, 1, 50) > 0) wl_display_read_events(display);
		else wl_display_cancel_read(display);
		if (wl_display_dispatch_pending(display) < 0)
			return 1;
		long long t = now_ms();
		if (t >= next_frame) {
			next_frame = t + 100;
			if ((s.layer_width != s.width || s.layer_height != s.height) && t >= s.relayout_at)
				draw_layer(&s);
			wl_surface_commit(s.main);
			wl_display_flush(display);
		}
	}
}
