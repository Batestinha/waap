/*
 * wabp-viewport-bridge: the primary device's Wayland viewport, served to the primary-device sidecar.
 *
 * It runs as Weston's user next to the compositor, as a Wayland client of the primary device's display.
 * - While its client watches, it captures the output with weston_capture_v1 (which wabp-viewport.so
 *   authorizes for this user only), drops frames that did not change, and sends the rest as JPEG. When
 *   nothing changes for a while it captures less often, until something changes or input arrives.
 * - It forwards the client's input records to wabp-viewport.so after checking their framing.
 * - It passes back the clipboard text the module reports.
 * - It asks the module to resize the output, when the module says it can, and answers with the size that
 *   resulted. Frames then come at the new size (the capture reports it before the next one).
 *
 * One client at a time, on a socket only the uids in WABP_VIEWPORT_CLIENT_UIDS may use. A crash here
 * never touches Weston or Android: systemd restarts the bridge.
 *
 * Environment: WAYLAND_DISPLAY and XDG_RUNTIME_DIR (the display); WABP_VIEWPORT_SOCKET (default
 * /run/wabp-primary-viewport/viewport.sock); WABP_VIEWPORT_SOCKET_GROUP (numeric gid that may connect);
 * WABP_VIEWPORT_CLIENT_UIDS (default 62003); WABP_VIEWPORT_INPUT_SOCKET (the module's socket, default
 * $XDG_RUNTIME_DIR/wabp-viewport-input.sock).
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include <jpeglib.h>
#include <wayland-client.h>

#include "viewport-protocol.h"
#include "weston-output-capture-client-protocol.h"

#define DRM_XRGB8888 0x34325258u
#define DRM_ARGB8888 0x34325241u
#define DRM_XBGR8888 0x34324258u
#define DRM_ABGR8888 0x34324241u
#define IDLE_INTERVAL_MS 500
#define UNCHANGED_BEFORE_IDLE 6
#define RETRY_MS 2000
#define MAX_QUEUE (24u * 1024u * 1024u)
#define MAX_CLIENT_UIDS 8
#define MAX_VIDEO_CLIENTS 4
#define VIDEO_TOKEN_SIZE 36
#define VIDEO_FPS 30
#define VIDEO_MAX_PIXELS (2304u * 1000u)

struct video_client {
	int fd;
	bool authorized;
	bool awaiting_ack;
	bool audio_only;
	long long deadline;
};

struct bridge {
	struct wl_display *display;
	struct wl_shm *shm;
	struct wl_output *output;
	struct weston_capture_v1 *capture;
	struct weston_capture_source_v1 *source;
	uint32_t format;
	int32_t width, height;
	bool have_format, have_size;

	struct wl_buffer *buffer;
	uint8_t *pixels;
	size_t pixels_len;
	int32_t buffer_width, buffer_height;
	uint32_t buffer_format;
	bool pending;
	uint8_t *previous;
	bool have_previous;
	long long next_capture_ms;
	long long capture_started_ms;
	int unchanged;
	uint32_t seq;
	long long next_jpeg_ms;
	unsigned video_generation, capture_generation;
	uint8_t video_token[VIDEO_TOKEN_SIZE];
	int video_listener;
	struct video_client video[MAX_VIDEO_CLIENTS];

	int listen_fd;
	int client_fd;
	uid_t client_uids[MAX_CLIENT_UIDS];
	int client_uid_count;
	uint8_t client_in[5 + VP_RECORD_HEADER + VP_MAX_TEXT];
	size_t client_in_len;
	uint8_t *out;
	size_t out_len, out_sent, out_cap;
	bool watching, keyframe;
	int fps, quality;

	char module_path[sizeof(((struct sockaddr_un *)0)->sun_path)];
	int module_fd;
	long long module_retry_ms;
	uint8_t module_in[VP_RECORD_HEADER + VP_MAX_TEXT];
	size_t module_in_len;
	uint32_t module_features;
};

static void
log_line(const char *format, ...)
{
	va_list args;

	va_start(args, format);
	vfprintf(stderr, format, args);
	va_end(args);
	fputc('\n', stderr);
}

static long long
now_ms(void)
{
	struct timespec ts;

	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void
put_u32(uint8_t *p, uint32_t v)
{
	p[0] = v & 0xff;
	p[1] = (v >> 8) & 0xff;
	p[2] = (v >> 16) & 0xff;
	p[3] = (v >> 24) & 0xff;
}

static uint32_t
get_u32(const uint8_t *p)
{
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint16_t
get_u16(const uint8_t *p)
{
	return (uint16_t)(p[0] | (p[1] << 8));
}

static void
put_u16(uint8_t *p, uint16_t v)
{
	p[0] = v & 0xff;
	p[1] = v >> 8;
}

static void
close_video_client(struct video_client *client)
{
	if (client->fd >= 0)
		close(client->fd);
	*client = (struct video_client){ .fd = -1 };
}

static void
reset_video(struct bridge *b)
{
	for (int i = 0; i < MAX_VIDEO_CLIENTS; i++)
		close_video_client(&b->video[i]);
	memset(b->video_token, 0, sizeof b->video_token);
	b->video_generation++;
}

static bool
video_active(struct bridge *b)
{
	for (int i = 0; i < MAX_VIDEO_CLIENTS; i++)
		if (b->video[i].authorized && !b->video[i].audio_only)
			return true;
	return false;
}

static void
read_video_client(struct bridge *b, struct video_client *client)
{
	uint8_t message[VIDEO_TOKEN_SIZE + 1];
	ssize_t n = recv(client->fd, message, sizeof message, MSG_DONTWAIT);
	if (n < 0 && (errno == EAGAIN || errno == EINTR))
		return;

	if (!client->authorized && (n == VIDEO_TOKEN_SIZE || (n == VIDEO_TOKEN_SIZE + 1 && message[VIDEO_TOKEN_SIZE] == 'A')) &&
	    b->watching && b->video_token[0] &&
	    memcmp(message, b->video_token, VIDEO_TOKEN_SIZE) == 0) {
		client->authorized = true;
		client->audio_only = n == VIDEO_TOKEN_SIZE + 1;
		if (client->audio_only && send(client->fd, "A", 1, MSG_NOSIGNAL | MSG_DONTWAIT) != 1) {
			close_video_client(client);
			return;
		}
		b->next_capture_ms = now_ms();
		return;
	}
	if (client->authorized && client->awaiting_ack && n == 1 && message[0] == 'A') {
		client->awaiting_ack = false;
		return;
	}
	close_video_client(client);
}

static bool
video_client_ready(const struct video_client *client)
{
	return client->authorized && !client->audio_only && !client->awaiting_ack;
}

/* One sealed memory buffer for all peers ready for this frame. Each peer must acknowledge it
 * before it can receive another, so a stopped encoder cannot accumulate raw frames. */
static void
publish_video(struct bridge *b)
{
	uint8_t header[12];
	int fd;
	bool ready = false;
	if (b->capture_generation != b->video_generation || b->pixels_len > 4u * VIDEO_MAX_PIXELS)
		return;
	for (int i = 0; i < MAX_VIDEO_CLIENTS; i++)
		ready |= video_client_ready(&b->video[i]);
	if (!ready)
		return;

	fd = memfd_create("wabp-viewport-video", MFD_CLOEXEC | MFD_ALLOW_SEALING);
	if (fd < 0)
		return;
	if (write(fd, b->pixels, b->pixels_len) != (ssize_t)b->pixels_len ||
	    fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_SEAL) < 0) {
		close(fd);
		return;
	}
	put_u16(header, b->buffer_width);
	put_u16(header + 2, b->buffer_height);
	put_u32(header + 4, b->buffer_format);
	put_u32(header + 8, (uint32_t)b->pixels_len);
	struct iovec iov = { .iov_base = header, .iov_len = sizeof header };
	union { struct cmsghdr align; char bytes[CMSG_SPACE(sizeof fd)]; } ancillary;
	struct msghdr message = { .msg_iov = &iov, .msg_iovlen = 1,
				  .msg_control = ancillary.bytes, .msg_controllen = sizeof ancillary.bytes };
	memset(&ancillary, 0, sizeof ancillary);
	struct cmsghdr *cmsg = CMSG_FIRSTHDR(&message);
	cmsg->cmsg_level = SOL_SOCKET;
	cmsg->cmsg_type = SCM_RIGHTS;
	cmsg->cmsg_len = CMSG_LEN(sizeof fd);
	memcpy(CMSG_DATA(cmsg), &fd, sizeof fd);
	for (int i = 0; i < MAX_VIDEO_CLIENTS; i++) {
		struct video_client *client = &b->video[i];
		if (!video_client_ready(client))
			continue;
		if (sendmsg(client->fd, &message, MSG_NOSIGNAL | MSG_DONTWAIT) == (ssize_t)sizeof header) {
			client->awaiting_ack = true;
			client->deadline = now_ms() + 3000;
		} else if (errno != EAGAIN && errno != EINTR) {
			close_video_client(client);
		}
	}
	close(fd);
}

/* --- the client --------------------------------------------------------------------------------------- */

static void
close_client(struct bridge *b)
{
	if (b->client_fd < 0)
		return;
	close(b->client_fd);
	b->client_fd = -1;
	b->client_in_len = 0;
	b->out_len = b->out_sent = 0;
	b->watching = false;
	reset_video(b);
	/* Whoever had control is gone: nothing may stay pressed on the device. */
	if (b->module_fd >= 0) {
		uint8_t release[VP_RECORD_HEADER] = { VP_REC_RELEASE, 0, 0, 0 };
		if (send(b->module_fd, release, sizeof release, MSG_NOSIGNAL | MSG_DONTWAIT) < 0)
			log_line("could not release input: %s", strerror(errno));
	}
}

/* Queues one message; parts are concatenated after the type byte. */
static bool
queue_message(struct bridge *b, uint8_t type, const void *a, size_t a_len, const void *c, size_t c_len)
{
	size_t need = 5 + a_len + c_len;
	uint8_t *at;

	if (b->client_fd < 0)
		return false;
	if (b->out_sent > 0 && b->out_sent == b->out_len)
		b->out_len = b->out_sent = 0;
	if (b->out_len + need > MAX_QUEUE) {
		log_line("client reads too slowly; disconnecting it");
		close_client(b);
		return false;
	}
	if (b->out_len + need > b->out_cap) {
		size_t cap = b->out_cap ? b->out_cap : 1u << 20;
		uint8_t *grown;

		while (cap < b->out_len + need)
			cap *= 2;
		grown = realloc(b->out, cap);
		if (!grown)
			return false;
		b->out = grown;
		b->out_cap = cap;
	}
	at = b->out + b->out_len;
	put_u32(at, (uint32_t)(1 + a_len + c_len));
	at[4] = type;
	if (a_len)
		memcpy(at + 5, a, a_len);
	if (c_len)
		memcpy(at + 5 + a_len, c, c_len);
	b->out_len += need;
	return true;
}

static void
send_hello(struct bridge *b)
{
	char json[192];
	int len = snprintf(json, sizeof json,
			   "{\"protocol\":%d,\"width\":%d,\"height\":%d,\"input\":%s,\"resize\":%s,\"video\":%s}",
			   VP_PROTOCOL, b->have_size ? b->width : 0, b->have_size ? b->height : 0,
			   b->module_fd >= 0 ? "true" : "false",
			   b->module_fd >= 0 && (b->module_features & VP_FEATURE_RESIZE) ? "true" : "false",
			   b->video_listener >= 0 ? "true" : "false");

	queue_message(b, VP_MSG_HELLO, json, (size_t)len, NULL, 0);
}

static void
send_error(struct bridge *b, const char *text)
{
	log_line("%s", text);
	queue_message(b, VP_MSG_ERROR, text, strlen(text), NULL, 0);
}

static void
flush_client(struct bridge *b)
{
	ssize_t sent;

	while (b->client_fd >= 0 && b->out_sent < b->out_len) {
		sent = send(b->client_fd, b->out + b->out_sent, b->out_len - b->out_sent, MSG_NOSIGNAL | MSG_DONTWAIT);
		if (sent < 0) {
			if (errno == EAGAIN || errno == EINTR)
				return;
			close_client(b);
			return;
		}
		b->out_sent += (size_t)sent;
	}
	if (b->out_sent == b->out_len)
		b->out_len = b->out_sent = 0;
}

/* --- capture ------------------------------------------------------------------------------------------ */

static void
destroy_buffer(struct bridge *b)
{
	if (b->buffer)
		wl_buffer_destroy(b->buffer);
	if (b->pixels)
		munmap(b->pixels, b->pixels_len);
	free(b->previous);
	b->buffer = NULL;
	b->pixels = NULL;
	b->previous = NULL;
	b->have_previous = false;
}

static bool
create_buffer(struct bridge *b)
{
	struct wl_shm_pool *pool;
	int32_t stride = b->width * 4;
	size_t len = (size_t)stride * (size_t)b->height;
	uint32_t shm_format;
	int fd;

	destroy_buffer(b);
	if (b->width <= 0 || b->height <= 0 || b->width > 8192 || b->height > 8192)
		return false;
	fd = memfd_create("wabp-viewport", MFD_CLOEXEC);
	if (fd < 0)
		return false;
	if (ftruncate(fd, (off_t)len) < 0) {
		close(fd);
		return false;
	}
	b->pixels = mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (b->pixels == MAP_FAILED) {
		b->pixels = NULL;
		close(fd);
		return false;
	}
	b->pixels_len = len;
	b->previous = malloc(len);
	if (!b->previous) {
		munmap(b->pixels, len);
		b->pixels = NULL;
		close(fd);
		return false;
	}
	shm_format = b->format == DRM_XRGB8888 ? WL_SHM_FORMAT_XRGB8888 :
		     b->format == DRM_ARGB8888 ? WL_SHM_FORMAT_ARGB8888 : b->format;
	pool = wl_shm_create_pool(b->shm, fd, (int32_t)len);
	b->buffer = wl_shm_pool_create_buffer(pool, 0, b->width, b->height, stride, shm_format);
	wl_shm_pool_destroy(pool);
	close(fd);
	b->buffer_width = b->width;
	b->buffer_height = b->height;
	b->buffer_format = b->format;
	return true;
}

static bool
encode_and_queue(struct bridge *b)
{
	struct jpeg_compress_struct jpeg;
	struct jpeg_error_mgr errors;
	unsigned char *out = NULL;
	unsigned long out_len = 0;
	JSAMPROW row;
	uint8_t header[8];
	bool queued;

	jpeg.err = jpeg_std_error(&errors);
	jpeg_create_compress(&jpeg);
	jpeg_mem_dest(&jpeg, &out, &out_len);
	jpeg.image_width = (JDIMENSION)b->buffer_width;
	jpeg.image_height = (JDIMENSION)b->buffer_height;
	jpeg.input_components = 4;
	/* Little-endian XRGB is B, G, R, X in memory; XBGR is R, G, B, X. */
	jpeg.in_color_space = (b->buffer_format == DRM_XBGR8888 || b->buffer_format == DRM_ABGR8888) ?
			      JCS_EXT_RGBX : JCS_EXT_BGRX;
	jpeg_set_defaults(&jpeg);
	jpeg_set_quality(&jpeg, b->quality, TRUE);
	jpeg_start_compress(&jpeg, TRUE);
	while (jpeg.next_scanline < jpeg.image_height) {
		row = b->pixels + (size_t)jpeg.next_scanline * (size_t)b->buffer_width * 4;
		jpeg_write_scanlines(&jpeg, &row, 1);
	}
	jpeg_finish_compress(&jpeg);
	jpeg_destroy_compress(&jpeg);
	put_u32(header, ++b->seq);
	header[4] = b->buffer_width & 0xff;
	header[5] = (b->buffer_width >> 8) & 0xff;
	header[6] = b->buffer_height & 0xff;
	header[7] = (b->buffer_height >> 8) & 0xff;
	queued = queue_message(b, VP_MSG_FRAME, header, sizeof header, out, out_len);
	free(out);
	return queued;
}

static void
frame_captured(struct bridge *b)
{
	bool changed = !b->have_previous || memcmp(b->pixels, b->previous, b->pixels_len) != 0;
	long long interval;
	bool video = video_active(b);
	const long long jpeg_interval = 1000 / b->fps;

	if (!b->watching || b->capture_generation != b->video_generation)
		return;
	if (video)
		publish_video(b);
	if (!changed && !b->keyframe) {
		b->unchanged++;
	} else {
		b->unchanged = 0;
		if ((b->keyframe || b->capture_started_ms >= b->next_jpeg_ms) &&
		    b->out_len == b->out_sent && encode_and_queue(b)) {
			memcpy(b->previous, b->pixels, b->pixels_len);
			b->have_previous = true;
			b->keyframe = false;
			b->next_jpeg_ms = b->capture_started_ms + jpeg_interval;
		}
	}
	interval = b->unchanged >= UNCHANGED_BEFORE_IDLE ? IDLE_INTERVAL_MS : 1000 / (video ? VIDEO_FPS : b->fps);
	b->next_capture_ms = b->capture_started_ms + interval;
}

static void
capture_format(void *data, struct weston_capture_source_v1 *source, uint32_t drm_format)
{
	struct bridge *b = data;

	b->format = drm_format;
	b->have_format = true;
}

static void
capture_size(void *data, struct weston_capture_source_v1 *source, int32_t width, int32_t height)
{
	struct bridge *b = data;
	bool changed = !b->have_size || width != b->width || height != b->height;

	b->width = width;
	b->height = height;
	b->have_size = true;
	if (changed)
		send_hello(b);
}

static void
capture_complete(void *data, struct weston_capture_source_v1 *source)
{
	struct bridge *b = data;

	b->pending = false;
	frame_captured(b);
}

static void
capture_retry(void *data, struct weston_capture_source_v1 *source)
{
	struct bridge *b = data;

	/* Size or format changed: the events before this one carry the new values. */
	b->pending = false;
	destroy_buffer(b);
	b->next_capture_ms = now_ms();
}

static void
capture_failed(void *data, struct weston_capture_source_v1 *source, const char *message)
{
	struct bridge *b = data;
	char text[256];

	b->pending = false;
	snprintf(text, sizeof text, "capture failed: %s", message ? message : "(no reason)");
	send_error(b, text);
	b->next_capture_ms = now_ms() + RETRY_MS;
}

static const struct weston_capture_source_v1_listener capture_listener = {
	.format = capture_format,
	.size = capture_size,
	.complete = capture_complete,
	.retry = capture_retry,
	.failed = capture_failed,
};

static void
maybe_capture(struct bridge *b)
{
	if (!b->watching || b->pending || !b->source || !b->have_format || !b->have_size || b->client_fd < 0 ||
	    now_ms() < b->next_capture_ms)
		return;
	if ((!b->buffer || b->buffer_width != b->width || b->buffer_height != b->height ||
	     b->buffer_format != b->format) && !create_buffer(b)) {
		send_error(b, "capture buffer unavailable");
		b->next_capture_ms = now_ms() + RETRY_MS;
		return;
	}
	weston_capture_source_v1_capture(b->source, b->buffer);
	b->capture_started_ms = now_ms();
	b->capture_generation = b->video_generation;
	b->pending = true;
}

static void
registry_global(void *data, struct wl_registry *registry, uint32_t name, const char *interface, uint32_t version)
{
	struct bridge *b = data;

	if (strcmp(interface, wl_shm_interface.name) == 0 && !b->shm)
		b->shm = wl_registry_bind(registry, name, &wl_shm_interface, 1);
	else if (strcmp(interface, wl_output_interface.name) == 0 && !b->output)
		b->output = wl_registry_bind(registry, name, &wl_output_interface, 1);
	else if (strcmp(interface, weston_capture_v1_interface.name) == 0 && !b->capture)
		b->capture = wl_registry_bind(registry, name, &weston_capture_v1_interface, 1);
}

static void
registry_global_remove(void *data, struct wl_registry *registry, uint32_t name)
{
}

static const struct wl_registry_listener registry_listener = {
	.global = registry_global,
	.global_remove = registry_global_remove,
};

/* --- the module --------------------------------------------------------------------------------------- */

static void
connect_module(struct bridge *b)
{
	struct sockaddr_un address = { .sun_family = AF_UNIX };
	int fd;

	if (b->module_fd >= 0 || now_ms() < b->module_retry_ms)
		return;
	b->module_retry_ms = now_ms() + RETRY_MS;
	memcpy(address.sun_path, b->module_path, sizeof b->module_path);
	fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
	if (fd < 0)
		return;
	if (connect(fd, (struct sockaddr *)&address, sizeof address) < 0) {
		close(fd);
		return;
	}
	b->module_fd = fd;
	b->module_in_len = 0;
	/* Until the module's first record says otherwise. */
	b->module_features = 0;
	log_line("input reaches Weston");
	send_hello(b);
}

static void
lose_module(struct bridge *b)
{
	close(b->module_fd);
	b->module_fd = -1;
	b->module_features = 0;
	b->module_retry_ms = now_ms() + RETRY_MS;
	log_line("lost the input socket");
	send_hello(b);
}

static void
read_module(struct bridge *b)
{
	size_t offset = 0;
	ssize_t got;
	uint16_t type, len;

	got = recv(b->module_fd, b->module_in + b->module_in_len, sizeof b->module_in - b->module_in_len, 0);
	if (got < 0 && (errno == EAGAIN || errno == EINTR))
		return;
	if (got <= 0) {
		lose_module(b);
		return;
	}
	b->module_in_len += (size_t)got;
	while (b->module_in_len - offset >= VP_RECORD_HEADER) {
		type = get_u16(b->module_in + offset);
		len = get_u16(b->module_in + offset + 2);
		if (len > VP_MAX_TEXT) {
			lose_module(b);
			return;
		}
		if (b->module_in_len - offset - VP_RECORD_HEADER < len)
			break;
		if (type == VP_REC_CLIPBOARD) {
			queue_message(b, VP_MSG_CLIPBOARD, b->module_in + offset + VP_RECORD_HEADER, len, NULL, 0);
		} else if (type == VP_REC_FEATURES && len == 4) {
			b->module_features = get_u32(b->module_in + offset + VP_RECORD_HEADER);
			log_line("the output %s", b->module_features & VP_FEATURE_RESIZE ? "can be resized" : "has a fixed size");
			send_hello(b);
		} else if (type == VP_REC_RESIZED && len == VP_RESIZED_PAYLOAD) {
			queue_message(b, VP_MSG_RESIZED, b->module_in + offset + VP_RECORD_HEADER, len, NULL, 0);
			/* The next capture is at the new size: send it even if Android has not redrawn yet. */
			b->keyframe = true;
			b->unchanged = 0;
			b->next_capture_ms = now_ms();
		}
		offset += VP_RECORD_HEADER + len;
	}
	memmove(b->module_in, b->module_in + offset, b->module_in_len - offset);
	b->module_in_len -= offset;
}

/* --- client messages ---------------------------------------------------------------------------------- */

static bool
valid_record(const uint8_t *record, size_t len)
{
	uint16_t type, payload;

	if (len < VP_RECORD_HEADER)
		return false;
	type = get_u16(record);
	payload = get_u16(record + 2);
	if ((size_t)payload + VP_RECORD_HEADER != len)
		return false;
	switch (type) {
	case VP_REC_TOUCH:
		return payload == VP_TOUCH_PAYLOAD;
	case VP_REC_KEY:
		return payload == VP_KEY_PAYLOAD;
	case VP_REC_SELECTION:
		return payload > 0 && payload <= VP_MAX_TEXT;
	case VP_REC_TOUCH_FRAME:
	case VP_REC_RELEASE:
		return payload == 0;
	default:
		/* Resizing has its own message, answered once. */
		return false;
	}
}

static bool
valid_size(unsigned width, unsigned height)
{
	return width >= VP_RESIZE_MIN && height >= VP_RESIZE_MIN && width <= VP_RESIZE_MAX && height <= VP_RESIZE_MAX &&
	       width * height <= VP_RESIZE_MAX_AREA;
}

/* Answers a resize the module will not see, with the size the output has. */
static void
refuse_resize(struct bridge *b, uint32_t status)
{
	uint8_t reply[VP_RESIZED_PAYLOAD];

	put_u16(reply, b->have_size ? (uint16_t)b->width : 0);
	put_u16(reply + 2, b->have_size ? (uint16_t)b->height : 0);
	put_u32(reply + 4, status);
	queue_message(b, VP_MSG_RESIZED, reply, sizeof reply, NULL, 0);
}

static bool
handle_client_message(struct bridge *b, uint8_t type, const uint8_t *payload, size_t len)
{
	ssize_t sent;

	switch (type) {
	case VP_MSG_WATCH:
		if (len != 2 || payload[0] < 1 || payload[0] > 15 || payload[1] < 30 || payload[1] > 90)
			return false;
		b->fps = payload[0];
		b->quality = payload[1];
		b->watching = true;
		b->keyframe = true;
		b->unchanged = 0;
		b->next_capture_ms = now_ms();
		return true;
	case VP_MSG_VIDEO:
		if (len != 0 && len != VIDEO_TOKEN_SIZE)
			return false;
		if (len && memcmp(b->video_token, payload, len) == 0)
			return true;
		reset_video(b);
		if (len)
			memcpy(b->video_token, payload, len);
		return true;
	case VP_MSG_UNWATCH:
		b->watching = false;
		reset_video(b);
		return len == 0;
	case VP_MSG_KEYFRAME:
		b->keyframe = true;
		b->unchanged = 0;
		b->next_capture_ms = now_ms();
		return len == 0;
	case VP_MSG_RESIZE: {
		uint8_t record[VP_RECORD_HEADER + VP_RESIZE_PAYLOAD] = { VP_REC_RESIZE, 0, VP_RESIZE_PAYLOAD, 0 };

		if (len != VP_RESIZE_PAYLOAD || !valid_size(get_u16(payload), get_u16(payload + 2)))
			return false;
		if (b->module_fd < 0 || !(b->module_features & VP_FEATURE_RESIZE)) {
			refuse_resize(b, VP_RESIZE_UNSUPPORTED);
			return true;
		}
		memcpy(record + VP_RECORD_HEADER, payload, VP_RESIZE_PAYLOAD);
		sent = send(b->module_fd, record, sizeof record, MSG_NOSIGNAL | MSG_DONTWAIT);
		if (sent < 0 && errno != EAGAIN)
			lose_module(b);
		if (sent < (ssize_t)sizeof record)
			refuse_resize(b, VP_RESIZE_FAILED);
		return true;
	}
	case VP_MSG_INPUT:
		if (!valid_record(payload, len))
			return false;
		/* Input usually changes the screen: capture at full rate again. */
		b->unchanged = 0;
		if (b->next_capture_ms > now_ms() + 1000 / (video_active(b) ? VIDEO_FPS : b->fps))
			b->next_capture_ms = now_ms();
		if (b->module_fd < 0) {
			send_error(b, "input does not reach Weston (wabp-viewport.so not loaded?)");
			return true;
		}
		sent = send(b->module_fd, payload, len, MSG_NOSIGNAL | MSG_DONTWAIT);
		if (sent < 0 && errno != EAGAIN)
			lose_module(b);
		else if (sent < (ssize_t)len)
			send_error(b, "input dropped: Weston is not reading");
		return true;
	default:
		return false;
	}
}

static void
read_client(struct bridge *b)
{
	size_t offset = 0;
	ssize_t got;
	uint32_t len;

	got = recv(b->client_fd, b->client_in + b->client_in_len, sizeof b->client_in - b->client_in_len, 0);
	if (got < 0 && (errno == EAGAIN || errno == EINTR))
		return;
	if (got <= 0) {
		log_line("client left");
		close_client(b);
		return;
	}
	b->client_in_len += (size_t)got;
	while (b->client_fd >= 0 && b->client_in_len - offset >= 5) {
		len = get_u32(b->client_in + offset);
		if (len < 1 || len > sizeof b->client_in - 4) {
			log_line("client sent an oversized message; disconnecting it");
			close_client(b);
			return;
		}
		if (b->client_in_len - offset - 4 < len)
			break;
		if (!handle_client_message(b, b->client_in[offset + 4], b->client_in + offset + 5, len - 1)) {
			log_line("client sent an invalid message (type %u); disconnecting it", b->client_in[offset + 4]);
			close_client(b);
			return;
		}
		offset += 4 + len;
	}
	if (b->client_fd < 0)
		return;
	memmove(b->client_in, b->client_in + offset, b->client_in_len - offset);
	b->client_in_len -= offset;
}

static bool
allowed_client(struct bridge *b, int fd)
{
	struct ucred peer;
	socklen_t peer_len = sizeof peer;
	if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &peer_len) != 0)
		return false;
	for (int i = 0; i < b->client_uid_count; i++)
		if (peer.uid == b->client_uids[i])
			return true;
	return false;
}

static void
accept_video(struct bridge *b)
{
	int fd = accept4(b->video_listener, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
	if (fd < 0)
		return;
	if (b->watching && b->video_token[0] && allowed_client(b, fd)) {
		for (int i = 0; i < MAX_VIDEO_CLIENTS; i++)
			if (b->video[i].fd < 0) {
				b->video[i] = (struct video_client){ .fd = fd, .deadline = now_ms() + 1000 };
				return;
			}
	}
	close(fd);
}

static void
accept_client(struct bridge *b)
{
	int fd = accept4(b->listen_fd, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
	if (fd < 0)
		return;
	if (!allowed_client(b, fd)) {
		close(fd);
		return;
	}
	close_client(b);
	b->client_fd = fd;
	log_line("viewport client connected");
	send_hello(b);
}

static int
open_listener(const char *path, int kind)
{
	const char *group = getenv("WABP_VIEWPORT_SOCKET_GROUP");
	struct sockaddr_un address = { .sun_family = AF_UNIX };
	int fd;

	if (strlen(path) >= sizeof address.sun_path)
		return -1;
	strcpy(address.sun_path, path);
	fd = socket(AF_UNIX, kind | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
	if (fd < 0)
		return -1;
	unlink(path);
	if (bind(fd, (struct sockaddr *)&address, sizeof address) < 0 || listen(fd, 4) < 0) {
		close(fd);
		return -1;
	}
	if (group && *group) {
		gid_t gid = (gid_t)strtoul(group, NULL, 10);
		char dir[sizeof address.sun_path];
		char *slash;

		/* The group may enter the socket's directory (systemd creates it for this user) and connect. */
		strcpy(dir, path);
		slash = strrchr(dir, '/');
		if (slash && slash != dir) {
			*slash = '\0';
			if (chown(dir, (uid_t)-1, gid) < 0 || chmod(dir, 0710) < 0) {
				log_line("could not give group %s the socket's directory: %s", group, strerror(errno));
				close(fd);
				return -1;
			}
		}
		if (chown(path, (uid_t)-1, gid) < 0 || chmod(path, 0660) < 0) {
			log_line("could not give group %s the socket: %s", group, strerror(errno));
			close(fd);
			return -1;
		}
	} else if (chmod(path, 0600) < 0) {
		close(fd);
		return -1;
	}
	log_line("listening on %s", path);
	return fd;
}

static bool
read_client_uids(struct bridge *b)
{
	const char *list = getenv("WABP_VIEWPORT_CLIENT_UIDS");
	char *copy, *token, *saveptr = NULL, *end;
	unsigned long uid;

	copy = strdup(list && *list ? list : "62003");
	if (!copy)
		return false;
	for (token = strtok_r(copy, ",", &saveptr); token && b->client_uid_count < MAX_CLIENT_UIDS;
	     token = strtok_r(NULL, ",", &saveptr)) {
		uid = strtoul(token, &end, 10);
		if (*end || end == token) {
			free(copy);
			return false;
		}
		b->client_uids[b->client_uid_count++] = (uid_t)uid;
	}
	free(copy);
	return b->client_uid_count > 0;
}

int
main(void)
{
	struct bridge b = { .listen_fd = -1, .client_fd = -1, .module_fd = -1, .fps = 8, .quality = 70, .video_listener = -1 };
	const char *module = getenv("WABP_VIEWPORT_INPUT_SOCKET");
	const char *runtime = getenv("XDG_RUNTIME_DIR");
	struct wl_registry *registry;
	struct pollfd fds[5 + MAX_VIDEO_CLIENTS];
	const char *control_path = getenv("WABP_VIEWPORT_SOCKET");
	const char *video_path = getenv("WABP_VIEWPORT_VIDEO_SOCKET");
	long long wait_ms, now;
	int ready, written;

	signal(SIGPIPE, SIG_IGN);
	if (!read_client_uids(&b)) {
		log_line("WABP_VIEWPORT_CLIENT_UIDS must be a comma-separated list of uids");
		return 2;
	}
	if (module && *module)
		written = snprintf(b.module_path, sizeof b.module_path, "%s", module);
	else
		written = snprintf(b.module_path, sizeof b.module_path, "%s/wabp-viewport-input.sock",
				   runtime ? runtime : "/run/wabp-primary");
	if (written < 0 || (size_t)written >= sizeof b.module_path)
		return 2;

	b.display = wl_display_connect(NULL);
	if (!b.display) {
		log_line("cannot reach the display (WAYLAND_DISPLAY, XDG_RUNTIME_DIR)");
		return 1;
	}
	registry = wl_display_get_registry(b.display);
	wl_registry_add_listener(registry, &registry_listener, &b);
	wl_display_roundtrip(b.display);
	if (!b.shm || !b.output || !b.capture) {
		log_line("the display lacks wl_shm, wl_output or weston_capture_v1");
		return 1;
	}
	b.source = weston_capture_v1_create(b.capture, b.output, WESTON_CAPTURE_V1_SOURCE_FRAMEBUFFER);
	weston_capture_source_v1_add_listener(b.source, &capture_listener, &b);
	wl_display_roundtrip(b.display);

	for (int i = 0; i < MAX_VIDEO_CLIENTS; i++)
		b.video[i].fd = -1;
	if (video_path && *video_path)
		b.video_listener = open_listener(video_path, SOCK_SEQPACKET);
	b.listen_fd = open_listener(control_path && *control_path ? control_path : "/run/wabp-primary-viewport/viewport.sock", SOCK_STREAM);
	if (b.listen_fd < 0) {
		log_line("cannot open the viewport socket: %s", strerror(errno));
		return 1;
	}

	for (;;) {
		connect_module(&b);
		maybe_capture(&b);
		while (wl_display_prepare_read(b.display) != 0)
			wl_display_dispatch_pending(b.display);
		if (wl_display_flush(b.display) < 0 && errno != EAGAIN) {
			wl_display_cancel_read(b.display);
			log_line("lost the display");
			return 1;
		}
		now = now_ms();
		wait_ms = 1000;
		if (b.watching && !b.pending && b.client_fd >= 0)
			wait_ms = b.next_capture_ms > now ? b.next_capture_ms - now : 0;
		if (b.module_fd < 0 && b.module_retry_ms - now < wait_ms)
			wait_ms = b.module_retry_ms > now ? b.module_retry_ms - now : 0;
		fds[0] = (struct pollfd){ .fd = wl_display_get_fd(b.display), .events = POLLIN };
		fds[1] = (struct pollfd){ .fd = b.listen_fd, .events = POLLIN };
		fds[2] = (struct pollfd){ .fd = b.client_fd, .events = POLLIN |
					  (b.out_len > b.out_sent ? POLLOUT : 0) };
		fds[3] = (struct pollfd){ .fd = b.module_fd, .events = POLLIN };
		fds[4] = (struct pollfd){ .fd = b.video_listener, .events = POLLIN };
		for (int i = 0; i < MAX_VIDEO_CLIENTS; i++) {
			struct video_client *client = &b.video[i];
			if (client->fd >= 0 && (!client->authorized || client->awaiting_ack) && now >= client->deadline)
				close_video_client(client);
			fds[5 + i] = (struct pollfd){ .fd = client->fd, .events = POLLIN };
		}
		ready = poll(fds, 5 + MAX_VIDEO_CLIENTS, (int)wait_ms);
		if (ready < 0 && errno != EINTR) {
			wl_display_cancel_read(b.display);
			return 1;
		}
		if (ready > 0 && (fds[0].revents & POLLIN)) {
			if (wl_display_read_events(b.display) < 0) {
				log_line("lost the display");
				return 1;
			}
		} else {
			wl_display_cancel_read(b.display);
		}
		if (wl_display_dispatch_pending(b.display) < 0) {
			log_line("display error");
			return 1;
		}
		if (ready <= 0)
			continue;
		if (fds[1].revents & POLLIN)
			accept_client(&b);
		if (fds[2].fd >= 0 && fds[2].fd == b.client_fd) {
			if (fds[2].revents & (POLLIN | POLLHUP | POLLERR))
				read_client(&b);
			if (b.client_fd >= 0 && (fds[2].revents & POLLOUT))
				flush_client(&b);
		}
		if (fds[3].fd >= 0 && fds[3].fd == b.module_fd && (fds[3].revents & (POLLIN | POLLHUP | POLLERR)))
			read_module(&b);
		for (int i = 0; i < MAX_VIDEO_CLIENTS; i++)
			if (b.video[i].fd >= 0 && fds[5 + i].fd == b.video[i].fd &&
			    (fds[5 + i].revents & (POLLIN | POLLHUP | POLLERR)))
				read_video_client(&b, &b.video[i]);
		if (fds[4].revents & POLLIN)
			accept_video(&b);
		flush_client(&b);
	}
}
