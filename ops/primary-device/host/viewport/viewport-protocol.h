/*
 * The two private protocols of the primary device's Wayland viewport.
 *
 * Module socket (wabp-viewport.so inside Weston <-> wabp-viewport-bridge, same user):
 *   records, little-endian: u16 type, u16 payload length, payload.
 *
 * Bridge socket (wabp-viewport-bridge <-> the primary-device sidecar):
 *   messages, little-endian: u32 length of what follows, u8 type, payload.
 *   The bridge forwards an INPUT message's payload, which is exactly one module record,
 *   to the module after checking it.
 *
 * packages/primary-device/src/viewport.ts mirrors these numbers; keep them in step.
 */
#ifndef WABP_VIEWPORT_PROTOCOL_H
#define WABP_VIEWPORT_PROTOCOL_H

#define VP_PROTOCOL 1

/* Module records. */
enum vp_record_type {
	/* u8 action (VP_TOUCH_*), u8 slot (0..9), u16 zero, f32 x, f32 y: fractions of the output, 0..1. */
	VP_REC_TOUCH = 1,
	/* Empty: ends a group of touch records, as a touchscreen's SYN_REPORT. */
	VP_REC_TOUCH_FRAME = 2,
	/* u32 evdev key code, u32 1 pressed or 0 released. */
	VP_REC_KEY = 3,
	/* UTF-8 text, 1..VP_MAX_TEXT bytes: becomes the seat's clipboard selection. */
	VP_REC_SELECTION = 4,
	/* Empty: lift every touch and release every held key, as when control changes. */
	VP_REC_RELEASE = 5,
	/* Module to bridge: UTF-8 text that another client (Android) set as the selection. */
	VP_REC_CLIPBOARD = 0x81
};

enum vp_touch_action {
	VP_TOUCH_DOWN = 0,
	VP_TOUCH_MOTION = 1,
	VP_TOUCH_UP = 2
};

#define VP_TOUCH_SLOTS 10
#define VP_HELD_KEYS 16
#define VP_MAX_TEXT 65000
#define VP_RECORD_HEADER 4
#define VP_TOUCH_PAYLOAD 12
#define VP_KEY_PAYLOAD 8
/* Evdev codes the module accepts: KEY_ESC (1) .. KEY_MICMUTE (248). */
#define VP_KEY_MIN 1
#define VP_KEY_MAX 248

/* Bridge messages. */
enum vp_message_type {
	/* Client to bridge. */
	VP_MSG_WATCH = 'W',   /* u8 frames per second (1..15), u8 JPEG quality (30..90) */
	VP_MSG_UNWATCH = 'X', /* empty: stop capturing */
	VP_MSG_KEYFRAME = 'K',/* empty: send the next frame even if nothing changed */
	VP_MSG_INPUT = 'I',   /* one module record */
	/* Bridge to client. */
	VP_MSG_HELLO = 'H',   /* JSON: protocol, display size, whether input reaches Weston */
	VP_MSG_FRAME = 'F',   /* u32 sequence, u16 width, u16 height, JPEG bytes */
	VP_MSG_CLIPBOARD = 'C', /* UTF-8 text */
	VP_MSG_ERROR = 'E'    /* UTF-8 text, for the journal */
};

#define VP_MAX_MESSAGE (8u * 1024u * 1024u)

#endif
