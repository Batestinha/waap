/*
 * wabp-viewport.so: a Weston module that makes the primary device's headless display a remote viewport.
 *
 * - A seat, "wabp-viewport", with a touchscreen and a keyboard. Waydroid turns its touches into Android
 *   touches and its keys into Android keys. The bridge feeds it through a private Unix socket that only
 *   Weston's own user can open.
 * - A screenshot authority. Without it (and without --debug) Weston refuses every weston_capture_v1
 *   capture; with it, clients running as Weston's own user may capture. That is the bridge, which runs
 *   as that user; Waydroid's composer does not.
 * - The clipboard. Text from the socket becomes the seat's selection, so Android can paste it. A selection
 *   that another client sets (Android copying) is read to the end and sent back.
 * - The display's size. On request it resizes the output through weston_output_mode_set_native(); the kiosk
 *   shell then reconfigures Waydroid's fullscreen window, and Waydroid resizes Android's display. Weston 14's
 *   headless backend cannot do that by itself: weston-headless/ patches it (loaded with WESTON_MODULE_MAP).
 *   Without the patch the module says so (VP_FEATURE_RESIZE unset) and the size stays as Weston started.
 *
 * It declares a few libweston 14 functions that libweston-14.so exports for its backends but whose headers
 * libweston-14-dev does not install, so it is built for libweston 14 only and refuses to start on another
 * major version. It never stops Weston from starting: on any failure it logs and leaves the display as it was.
 *
 * Weston does not ignore SIGPIPE, and a reader that closes a pipe early kills the writer. So this module
 * writes pipes with SIGPIPE blocked, and always reads a selection to its end, never closing it early
 * (Waydroid's composer writes with SIGPIPE at its default too).
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include <wayland-server.h>
#include <libweston/libweston.h>
#include <libweston/version.h>

#include "viewport-protocol.h"

#if WESTON_VERSION_MAJOR != 14
#error "wabp-viewport declares libweston 14's private input functions; check them against this version first."
#endif

/* libweston 14 (libweston-internal.h, backend.h): exported for backends, headers not installed. */
void weston_seat_init(struct weston_seat *seat, struct weston_compositor *ec, const char *seat_name);
void weston_seat_release(struct weston_seat *seat);
int weston_seat_init_keyboard(struct weston_seat *seat, struct xkb_keymap *keymap);
int weston_seat_init_touch(struct weston_seat *seat);
struct weston_touch_device *weston_touch_create_touch_device(struct weston_touch *touch, const char *syspath,
							     void *backend_data,
							     const struct weston_touch_device_ops *ops);
void weston_touch_device_destroy(struct weston_touch_device *device);
void notify_key(struct weston_seat *seat, const struct timespec *time, uint32_t key,
		enum wl_keyboard_key_state state, enum weston_key_state_update update_state);
void notify_touch_normalized(struct weston_touch_device *device, const struct timespec *time, int touch_id,
			     const struct weston_coord_global *pos,
			     const struct weston_point2d_device_normalized *norm, int touch_type);
void notify_touch_frame(struct weston_touch_device *device);
void notify_touch_cancel(struct weston_touch_device *device);

#define LOG_PREFIX "wabp-viewport: "
#define IN_BUFFER (VP_RECORD_HEADER + VP_MAX_TEXT)

static const char *const text_types[] = {
	"text/plain;charset=utf-8", "UTF8_STRING", "text/plain", "TEXT", "STRING"
};

struct viewport;

/* Our selection: text the bridge sent. Freed once Weston replaced it and every reader got its copy. */
struct vp_source {
	struct weston_data_source base;
	struct viewport *vp;
	char *text;
	size_t len;
	int refs;
};

/* Copies a vp_source to one reader. */
struct vp_writer {
	struct vp_source *source;
	int fd;
	size_t offset;
	struct wl_event_source *event;
};

/* Reads another client's selection to its end. */
struct vp_reader {
	struct wl_list link;
	struct viewport *vp;
	int fd;
	char *text;
	size_t len;
	bool overflow;
	struct wl_event_source *event;
};

struct viewport {
	struct weston_compositor *compositor;
	struct weston_seat *seat;
	struct weston_touch_device *touch;
	struct wl_listener destroy_listener;
	struct wl_listener selection_listener;
	struct wl_listener capture_authority;
	char socket_path[sizeof(((struct sockaddr_un *)0)->sun_path)];
	int listen_fd;
	struct wl_event_source *listen_event;
	int client_fd;
	struct wl_event_source *client_event;
	uint8_t in[IN_BUFFER];
	size_t in_len;
	bool down[VP_TOUCH_SLOTS];
	uint32_t held[VP_HELD_KEYS];
	int held_count;
	struct wl_list readers;
	/* The mode last asked for: Weston keeps a pointer to it as the output's native mode. */
	struct weston_mode mode;
};

/* --- small helpers ------------------------------------------------------------------------------------ */

static uint16_t
get_u16(const uint8_t *p)
{
	return (uint16_t)(p[0] | (p[1] << 8));
}

static uint32_t
get_u32(const uint8_t *p)
{
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static void
put_u16(uint8_t *p, uint16_t v)
{
	p[0] = v & 0xff;
	p[1] = v >> 8;
}

static void
put_u32(uint8_t *p, uint32_t v)
{
	put_u16(p, v & 0xffff);
	put_u16(p + 2, v >> 16);
}

static float
get_f32(const uint8_t *p)
{
	uint32_t bits = get_u32(p);
	float value;

	memcpy(&value, &bits, sizeof value);
	return value;
}

/* write() that returns EPIPE instead of raising SIGPIPE, which would end Weston. */
static ssize_t
write_without_sigpipe(int fd, const void *buffer, size_t len)
{
	sigset_t pipe_set, previous;
	struct timespec no_wait = { 0, 0 };
	ssize_t written;
	int saved;

	sigemptyset(&pipe_set);
	sigaddset(&pipe_set, SIGPIPE);
	pthread_sigmask(SIG_BLOCK, &pipe_set, &previous);
	written = write(fd, buffer, len);
	saved = errno;
	if (written < 0 && saved == EPIPE)
		sigtimedwait(&pipe_set, NULL, &no_wait);
	pthread_sigmask(SIG_SETMASK, &previous, NULL);
	errno = saved;
	return written;
}

static struct weston_output *
first_output(struct weston_compositor *compositor)
{
	struct weston_output *output;

	wl_list_for_each(output, &compositor->output_list, link)
		return output;
	return NULL;
}

/* --- input -------------------------------------------------------------------------------------------- */

static void
release_all(struct viewport *vp)
{
	struct timespec now;
	bool any_down = false;
	int slot;

	weston_compositor_get_time(&now);
	for (slot = 0; slot < VP_TOUCH_SLOTS; slot++)
		any_down = any_down || vp->down[slot];
	if (any_down) {
		/* Android sees a cancel, not a tap; the ups keep Weston's touch-point count right. */
		notify_touch_cancel(vp->touch);
		for (slot = 0; slot < VP_TOUCH_SLOTS; slot++) {
			if (!vp->down[slot])
				continue;
			vp->down[slot] = false;
			notify_touch_normalized(vp->touch, &now, slot, NULL, NULL, WL_TOUCH_UP);
		}
		notify_touch_frame(vp->touch);
	}
	while (vp->held_count > 0) {
		vp->held_count--;
		notify_key(vp->seat, &now, vp->held[vp->held_count], WL_KEYBOARD_KEY_STATE_RELEASED,
			   STATE_UPDATE_AUTOMATIC);
	}
}

static bool
handle_touch(struct viewport *vp, const uint8_t *p, uint16_t len)
{
	struct weston_output *output = first_output(vp->compositor);
	struct weston_coord_global pos;
	struct timespec now;
	unsigned action, slot;
	float x, y;

	if (len != VP_TOUCH_PAYLOAD)
		return false;
	action = p[0];
	slot = p[1];
	x = get_f32(p + 4);
	y = get_f32(p + 8);
	if (action > VP_TOUCH_UP || slot >= VP_TOUCH_SLOTS || !isfinite(x) || !isfinite(y))
		return false;
	if (!output)
		return true;
	x = x < 0 ? 0 : x > 1 ? 1 : x;
	y = y < 0 ? 0 : y > 1 ? 1 : y;
	weston_compositor_get_time(&now);
	if (action == VP_TOUCH_UP) {
		if (!vp->down[slot])
			return true;
		vp->down[slot] = false;
		notify_touch_normalized(vp->touch, &now, (int)slot, NULL, NULL, WL_TOUCH_UP);
		return true;
	}
	if ((action == VP_TOUCH_DOWN) == vp->down[slot])
		return true;
	/* The last pixel is width - 1: a touch at 1.0 must land on the output. */
	pos.c.x = output->pos.c.x + x * (output->width - 1);
	pos.c.y = output->pos.c.y + y * (output->height - 1);
	vp->down[slot] = true;
	notify_touch_normalized(vp->touch, &now, (int)slot, &pos, NULL,
				action == VP_TOUCH_DOWN ? WL_TOUCH_DOWN : WL_TOUCH_MOTION);
	return true;
}

static bool
handle_key(struct viewport *vp, const uint8_t *p, uint16_t len)
{
	struct timespec now;
	uint32_t code, pressed;
	int i;

	if (len != VP_KEY_PAYLOAD)
		return false;
	code = get_u32(p);
	pressed = get_u32(p + 4);
	if (code < VP_KEY_MIN || code > VP_KEY_MAX || pressed > 1)
		return false;
	for (i = 0; i < vp->held_count && vp->held[i] != code; i++)
		;
	if (pressed) {
		if (i < vp->held_count || vp->held_count == VP_HELD_KEYS)
			return true;
		vp->held[vp->held_count++] = code;
	} else {
		if (i == vp->held_count)
			return true;
		vp->held[i] = vp->held[--vp->held_count];
	}
	weston_compositor_get_time(&now);
	notify_key(vp->seat, &now, code, pressed ? WL_KEYBOARD_KEY_STATE_PRESSED : WL_KEYBOARD_KEY_STATE_RELEASED,
		   STATE_UPDATE_AUTOMATIC);
	return true;
}

/* --- the display's size ------------------------------------------------------------------------------- */

static void send_record(struct viewport *vp, uint16_t type, const void *payload, size_t len);

static bool
can_resize(struct weston_output *output)
{
	return output && output->switch_mode && output->current_mode;
}

static uint32_t
features(struct viewport *vp)
{
	return can_resize(first_output(vp->compositor)) ? VP_FEATURE_RESIZE : 0;
}

static bool
handle_resize(struct viewport *vp, const uint8_t *p, uint16_t len)
{
	struct weston_output *output = first_output(vp->compositor);
	uint32_t status = VP_RESIZE_DONE;
	uint8_t reply[VP_RESIZED_PAYLOAD];
	uint16_t width, height;

	if (len != VP_RESIZE_PAYLOAD)
		return false;
	width = get_u16(p);
	height = get_u16(p + 2);
	if (width < VP_RESIZE_MIN || height < VP_RESIZE_MIN || width > VP_RESIZE_MAX || height > VP_RESIZE_MAX ||
	    (uint32_t)width * height > VP_RESIZE_MAX_AREA)
		return false;
	if (!can_resize(output)) {
		status = VP_RESIZE_UNSUPPORTED;
	} else if (output->current_mode->width != width || output->current_mode->height != height) {
		/* A touch held across the change would land elsewhere: lift everything first. */
		release_all(vp);
		vp->mode = (struct weston_mode){
			.flags = WL_OUTPUT_MODE_CURRENT | WL_OUTPUT_MODE_PREFERRED,
			.width = width,
			.height = height,
			.refresh = output->current_mode->refresh,
		};
		if (weston_output_mode_set_native(output, &vp->mode, output->current_scale) < 0 ||
		    output->current_mode->width != width || output->current_mode->height != height)
			status = VP_RESIZE_FAILED;
		if (status == VP_RESIZE_DONE)
			weston_log(LOG_PREFIX "output resized to %ux%u\n", width, height);
		else
			weston_log(LOG_PREFIX "output kept at %dx%d (asked for %ux%u)\n", output->current_mode->width,
				   output->current_mode->height, width, height);
	}
	put_u16(reply, output && output->current_mode ? (uint16_t)output->current_mode->width : 0);
	put_u16(reply + 2, output && output->current_mode ? (uint16_t)output->current_mode->height : 0);
	put_u32(reply + 4, status);
	send_record(vp, VP_REC_RESIZED, reply, sizeof reply);
	return true;
}

/* --- our selection ------------------------------------------------------------------------------------ */

static void
source_unref(struct vp_source *source)
{
	char **type;

	if (--source->refs > 0)
		return;
	/* Data offers made from this source drop their reference on this signal. */
	wl_signal_emit(&source->base.destroy_signal, &source->base);
	wl_array_for_each(type, &source->base.mime_types)
		free(*type);
	wl_array_release(&source->base.mime_types);
	free(source->text);
	free(source);
}

static void
source_cancelled_later(void *data)
{
	source_unref(data);
}

static void
writer_done(struct vp_writer *writer)
{
	wl_event_source_remove(writer->event);
	close(writer->fd);
	source_unref(writer->source);
	free(writer);
}

static int
writer_ready(int fd, uint32_t mask, void *data)
{
	struct vp_writer *writer = data;
	struct vp_source *source = writer->source;
	ssize_t written;

	written = write_without_sigpipe(fd, source->text + writer->offset, source->len - writer->offset);
	if (written > 0)
		writer->offset += (size_t)written;
	if (writer->offset == source->len || (written < 0 && errno != EAGAIN && errno != EINTR) ||
	    (mask & (WL_EVENT_HANGUP | WL_EVENT_ERROR)))
		writer_done(writer);
	return 0;
}

static void
source_accept(struct weston_data_source *base, uint32_t serial, const char *mime_type)
{
}

static void
source_send(struct weston_data_source *base, const char *mime_type, int32_t fd)
{
	struct vp_source *source = wl_container_of(base, source, base);
	struct wl_event_loop *loop = wl_display_get_event_loop(source->vp->compositor->wl_display);
	struct vp_writer *writer;
	size_t i;

	for (i = 0; i < sizeof text_types / sizeof text_types[0]; i++)
		if (strcmp(mime_type, text_types[i]) == 0)
			break;
	writer = i < sizeof text_types / sizeof text_types[0] ? calloc(1, sizeof *writer) : NULL;
	if (!writer || fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK) < 0) {
		free(writer);
		close(fd);
		return;
	}
	writer->source = source;
	writer->fd = fd;
	writer->event = wl_event_loop_add_fd(loop, fd, WL_EVENT_WRITABLE, writer_ready, writer);
	if (!writer->event) {
		free(writer);
		close(fd);
		return;
	}
	source->refs++;
}

static void
source_cancel(struct weston_data_source *base)
{
	struct vp_source *source = wl_container_of(base, source, base);
	struct wl_event_loop *loop = wl_display_get_event_loop(source->vp->compositor->wl_display);

	/* Weston still holds a listener on the source while it calls cancel: let go after it returns. */
	if (!wl_event_loop_add_idle(loop, source_cancelled_later, source))
		weston_log(LOG_PREFIX "could not release a replaced selection\n");
}

static bool
handle_selection(struct viewport *vp, const uint8_t *p, uint16_t len)
{
	struct vp_source *source;
	char **type;
	size_t i;

	if (len == 0 || len > VP_MAX_TEXT || memchr(p, 0, len))
		return false;
	source = calloc(1, sizeof *source);
	if (!source)
		return true;
	source->text = malloc(len);
	if (!source->text) {
		free(source);
		return true;
	}
	memcpy(source->text, p, len);
	source->len = len;
	source->vp = vp;
	source->refs = 1;
	source->base.resource = NULL;
	source->base.accept = source_accept;
	source->base.send = source_send;
	source->base.cancel = source_cancel;
	wl_signal_init(&source->base.destroy_signal);
	wl_array_init(&source->base.mime_types);
	for (i = 0; i < sizeof text_types / sizeof text_types[0]; i++) {
		type = wl_array_add(&source->base.mime_types, sizeof *type);
		if (type)
			*type = strdup(text_types[i]);
		if (!type || !*type) {
			if (type)
				source->base.mime_types.size -= sizeof *type;
			source->refs = 1;
			source_unref(source);
			return true;
		}
	}
	weston_seat_set_selection(vp->seat, &source->base, wl_display_next_serial(vp->compositor->wl_display));
	return true;
}

/* --- other clients' selections ---------------------------------------------------------------------- */

static void
reader_done(struct vp_reader *reader)
{
	if (!reader->overflow && reader->len > 0)
		send_record(reader->vp, VP_REC_CLIPBOARD, reader->text, reader->len);
	wl_event_source_remove(reader->event);
	close(reader->fd);
	wl_list_remove(&reader->link);
	free(reader->text);
	free(reader);
}

static int
reader_ready(int fd, uint32_t mask, void *data)
{
	struct vp_reader *reader = data;
	char chunk[4096];
	ssize_t got;

	for (;;) {
		got = read(fd, chunk, sizeof chunk);
		if (got > 0) {
			/* Past the limit, keep draining: closing early would SIGPIPE the writer. */
			if (!reader->overflow && reader->len + (size_t)got <= VP_MAX_TEXT) {
				memcpy(reader->text + reader->len, chunk, (size_t)got);
				reader->len += (size_t)got;
			} else {
				reader->overflow = true;
			}
			continue;
		}
		if (got < 0 && errno == EINTR)
			continue;
		if (got < 0 && errno == EAGAIN)
			return 0;
		reader_done(reader);
		return 0;
	}
}

static void
selection_changed(struct wl_listener *listener, void *data)
{
	struct viewport *vp = wl_container_of(listener, vp, selection_listener);
	struct weston_data_source *source = vp->seat->selection_data_source;
	struct wl_event_loop *loop = wl_display_get_event_loop(vp->compositor->wl_display);
	struct vp_reader *reader;
	const char *chosen = NULL;
	char **type;
	size_t i;
	int pipe_fds[2];

	/* Only a client's own selection: ours, and Weston's clipboard keeping a copy, have no resource. */
	if (!source || !source->resource || vp->client_fd < 0)
		return;
	for (i = 0; i < sizeof text_types / sizeof text_types[0] && !chosen; i++)
		wl_array_for_each(type, &source->mime_types)
			if (strcmp(*type, text_types[i]) == 0)
				chosen = text_types[i];
	if (!chosen)
		return;
	reader = calloc(1, sizeof *reader);
	if (reader)
		reader->text = malloc(VP_MAX_TEXT);
	if (!reader || !reader->text || pipe2(pipe_fds, O_CLOEXEC | O_NONBLOCK) < 0) {
		if (reader)
			free(reader->text);
		free(reader);
		return;
	}
	reader->vp = vp;
	reader->fd = pipe_fds[0];
	reader->event = wl_event_loop_add_fd(loop, pipe_fds[0], WL_EVENT_READABLE, reader_ready, reader);
	if (!reader->event) {
		close(pipe_fds[0]);
		close(pipe_fds[1]);
		free(reader->text);
		free(reader);
		return;
	}
	wl_list_insert(&vp->readers, &reader->link);
	/* The source owns the write end from here: it sends it to its client and closes it. */
	source->send(source, chosen, pipe_fds[1]);
}

/* --- the socket --------------------------------------------------------------------------------------- */

static void
close_client(struct viewport *vp)
{
	if (vp->client_fd < 0)
		return;
	release_all(vp);
	wl_event_source_remove(vp->client_event);
	close(vp->client_fd);
	vp->client_fd = -1;
	vp->client_event = NULL;
	vp->in_len = 0;
}

static void
send_record(struct viewport *vp, uint16_t type, const void *payload, size_t len)
{
	uint8_t header[VP_RECORD_HEADER] = { type & 0xff, type >> 8, len & 0xff, (len >> 8) & 0xff };
	struct iovec parts[2] = { { header, sizeof header }, { (void *)payload, len } };
	struct msghdr message = { .msg_iov = parts, .msg_iovlen = 2 };
	ssize_t sent;

	if (vp->client_fd < 0 || len > 0xffff)
		return;
	/* Best effort: a bridge that does not read loses clipboard updates, never Weston's time. */
	sent = sendmsg(vp->client_fd, &message, MSG_NOSIGNAL | MSG_DONTWAIT);
	if (sent >= 0 && (size_t)sent < sizeof header + len) {
		weston_log(LOG_PREFIX "bridge reads too slowly; disconnecting it\n");
		close_client(vp);
	}
}

static bool
handle_record(struct viewport *vp, uint16_t type, const uint8_t *payload, uint16_t len)
{
	switch (type) {
	case VP_REC_TOUCH:
		return handle_touch(vp, payload, len);
	case VP_REC_TOUCH_FRAME:
		if (len != 0)
			return false;
		notify_touch_frame(vp->touch);
		return true;
	case VP_REC_KEY:
		return handle_key(vp, payload, len);
	case VP_REC_SELECTION:
		return handle_selection(vp, payload, len);
	case VP_REC_RELEASE:
		if (len != 0)
			return false;
		release_all(vp);
		return true;
	case VP_REC_RESIZE:
		return handle_resize(vp, payload, len);
	default:
		return false;
	}
}

static int
client_readable(int fd, uint32_t mask, void *data)
{
	struct viewport *vp = data;
	size_t offset = 0;
	ssize_t got;
	uint16_t type, len;

	got = read(fd, vp->in + vp->in_len, sizeof vp->in - vp->in_len);
	if (got < 0 && (errno == EAGAIN || errno == EINTR))
		return 0;
	if (got <= 0) {
		close_client(vp);
		return 0;
	}
	vp->in_len += (size_t)got;
	while (vp->in_len - offset >= VP_RECORD_HEADER) {
		type = get_u16(vp->in + offset);
		len = get_u16(vp->in + offset + 2);
		if (len > VP_MAX_TEXT) {
			weston_log(LOG_PREFIX "record too large; disconnecting the bridge\n");
			close_client(vp);
			return 0;
		}
		if (vp->in_len - offset - VP_RECORD_HEADER < len)
			break;
		if (!handle_record(vp, type, vp->in + offset + VP_RECORD_HEADER, len)) {
			weston_log(LOG_PREFIX "invalid record of type %u; disconnecting the bridge\n", type);
			close_client(vp);
			return 0;
		}
		offset += VP_RECORD_HEADER + len;
	}
	memmove(vp->in, vp->in + offset, vp->in_len - offset);
	vp->in_len -= offset;
	return 0;
}

static int
client_arrived(int fd, uint32_t mask, void *data)
{
	struct viewport *vp = data;
	struct wl_event_loop *loop = wl_display_get_event_loop(vp->compositor->wl_display);
	struct ucred peer;
	socklen_t peer_len = sizeof peer;
	uint8_t offer[4];
	int client;

	client = accept4(fd, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
	if (client < 0)
		return 0;
	if (getsockopt(client, SOL_SOCKET, SO_PEERCRED, &peer, &peer_len) < 0 || peer.uid != getuid()) {
		weston_log(LOG_PREFIX "refused a client that does not run as Weston's user\n");
		close(client);
		return 0;
	}
	/* One bridge at a time: a restarted bridge replaces the old connection. */
	close_client(vp);
	vp->client_event = wl_event_loop_add_fd(loop, client, WL_EVENT_READABLE, client_readable, vp);
	if (!vp->client_event) {
		close(client);
		return 0;
	}
	vp->client_fd = client;
	weston_log(LOG_PREFIX "bridge connected (pid %d)\n", (int)peer.pid);
	put_u32(offer, features(vp));
	send_record(vp, VP_REC_FEATURES, offer, sizeof offer);
	return 0;
}

static bool
open_socket(struct viewport *vp)
{
	struct wl_event_loop *loop = wl_display_get_event_loop(vp->compositor->wl_display);
	const char *configured = getenv("WABP_VIEWPORT_INPUT_SOCKET");
	const char *runtime = getenv("XDG_RUNTIME_DIR");
	struct sockaddr_un address = { .sun_family = AF_UNIX };
	int written;

	if (configured && *configured)
		written = snprintf(vp->socket_path, sizeof vp->socket_path, "%s", configured);
	else if (runtime && *runtime)
		written = snprintf(vp->socket_path, sizeof vp->socket_path, "%s/wabp-viewport-input.sock", runtime);
	else
		return false;
	if (written < 0 || (size_t)written >= sizeof vp->socket_path)
		return false;
	memcpy(address.sun_path, vp->socket_path, sizeof vp->socket_path);
	vp->listen_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
	if (vp->listen_fd < 0)
		return false;
	unlink(vp->socket_path);
	if (bind(vp->listen_fd, (struct sockaddr *)&address, sizeof address) < 0 ||
	    chmod(vp->socket_path, 0600) < 0 || listen(vp->listen_fd, 4) < 0) {
		close(vp->listen_fd);
		vp->listen_fd = -1;
		return false;
	}
	vp->listen_event = wl_event_loop_add_fd(loop, vp->listen_fd, WL_EVENT_READABLE, client_arrived, vp);
	return vp->listen_event != NULL;
}

/* --- capture authority and lifetime ------------------------------------------------------------------- */

static void
authorize_capture(struct wl_listener *listener, struct weston_output_capture_attempt *attempt)
{
	pid_t pid;
	uid_t uid;
	gid_t gid;

	wl_client_get_credentials(attempt->who->client, &pid, &uid, &gid);
	if (uid == getuid())
		attempt->authorized = true;
}

static void
viewport_destroy(struct wl_listener *listener, void *data)
{
	struct viewport *vp = wl_container_of(listener, vp, destroy_listener);
	struct vp_reader *reader, *next;

	close_client(vp);
	if (vp->listen_event)
		wl_event_source_remove(vp->listen_event);
	if (vp->listen_fd >= 0) {
		close(vp->listen_fd);
		unlink(vp->socket_path);
	}
	wl_list_for_each_safe(reader, next, &vp->readers, link) {
		/* Weston is ending: its pipes close with it. */
		reader->overflow = true;
		reader_done(reader);
	}
	wl_list_remove(&vp->capture_authority.link);
	wl_list_remove(&vp->selection_listener.link);
	weston_touch_device_destroy(vp->touch);
	weston_seat_release(vp->seat);
	free(vp->seat);
	free(vp);
}

WL_EXPORT int
wet_module_init(struct weston_compositor *compositor, int *argc, char *argv[])
{
	struct viewport *vp;
	int major = 0, minor = 0, micro = 0;

	weston_version(&major, &minor, &micro);
	if (major != WESTON_VERSION_MAJOR) {
		weston_log(LOG_PREFIX "built for libweston %d, running %d.%d.%d: not loaded\n",
			   WESTON_VERSION_MAJOR, major, minor, micro);
		return 0;
	}
	vp = calloc(1, sizeof *vp);
	if (!vp)
		return 0;
	vp->compositor = compositor;
	vp->listen_fd = -1;
	vp->client_fd = -1;
	wl_list_init(&vp->readers);
	vp->seat = calloc(1, sizeof *vp->seat);
	if (!vp->seat) {
		free(vp);
		return 0;
	}
	weston_seat_init(vp->seat, compositor, "wabp-viewport");
	if (weston_seat_init_keyboard(vp->seat, NULL) < 0 || weston_seat_init_touch(vp->seat) < 0 ||
	    !(vp->touch = weston_touch_create_touch_device(vp->seat->touch_state, "wabp-viewport-touch", NULL, NULL))) {
		weston_log(LOG_PREFIX "could not create the seat: not loaded\n");
		weston_seat_release(vp->seat);
		free(vp->seat);
		free(vp);
		return 0;
	}
	vp->selection_listener.notify = selection_changed;
	wl_signal_add(&vp->seat->selection_signal, &vp->selection_listener);
	weston_compositor_add_screenshot_authority(compositor, &vp->capture_authority, authorize_capture);
	if (!open_socket(vp))
		weston_log(LOG_PREFIX "could not open the input socket; the display stays view-only\n");
	weston_compositor_add_destroy_listener_once(compositor, &vp->destroy_listener, viewport_destroy);
	weston_log(LOG_PREFIX "seat ready, input socket %s, output %s\n", vp->listen_fd >= 0 ? vp->socket_path : "(none)",
		   features(vp) & VP_FEATURE_RESIZE ? "resizable" : "of fixed size (or not created yet)");
	return 0;
}
