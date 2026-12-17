/* Compile with the same protocol code and libraries as the bridge. No compositor is needed. */
#define main run_viewport_bridge
#include "wabp-viewport-bridge.c"
#undef main
#include <assert.h>

int
main(void)
{
	struct bridge bridge = { .watching = true, .buffer_width = 2, .buffer_height = 2,
				 .buffer_format = DRM_XRGB8888, .pixels_len = 16 };
	int fds[2], buffer_fd = -1;
	uint8_t pixels[16] = { 1, 2, 3, 0 };
	const char token[] = "85ca7035-711d-4000-989b-9a2c6e1d0700";
	bridge.pixels = pixels;
	for (int i = 0; i < MAX_VIDEO_CLIENTS; i++)
		bridge.video[i].fd = -1;
	assert(handle_client_message(&bridge, VP_MSG_VIDEO, (const uint8_t *)token, VIDEO_TOKEN_SIZE));
	bridge.capture_generation = bridge.video_generation;

	assert(socketpair(AF_UNIX, SOCK_SEQPACKET, 0, fds) == 0);
	bridge.video[0].fd = fds[0];
	assert(send(fds[1], "unauthorized", 12, 0) == 12);
	read_video_client(&bridge, &bridge.video[0]);
	assert(bridge.video[0].fd < 0);
	close(fds[1]);

	assert(socketpair(AF_UNIX, SOCK_SEQPACKET, 0, fds) == 0);
	bridge.video[0].fd = fds[0];
	assert(send(fds[1], token, VIDEO_TOKEN_SIZE, 0) == VIDEO_TOKEN_SIZE);
	read_video_client(&bridge, &bridge.video[0]);
	assert(bridge.video[0].authorized);

	publish_video(&bridge);
	uint8_t header[12];
	struct iovec iov = { .iov_base = header, .iov_len = sizeof header };
	union { struct cmsghdr align; char bytes[CMSG_SPACE(sizeof buffer_fd)]; } ancillary;
	struct msghdr message = { .msg_iov = &iov, .msg_iovlen = 1,
				  .msg_control = ancillary.bytes, .msg_controllen = sizeof ancillary.bytes };
	assert(recvmsg(fds[1], &message, MSG_DONTWAIT) == (ssize_t)sizeof header);
	struct cmsghdr *cmsg = CMSG_FIRSTHDR(&message);
	assert(cmsg && cmsg->cmsg_type == SCM_RIGHTS);
	memcpy(&buffer_fd, CMSG_DATA(cmsg), sizeof buffer_fd);
	assert(fcntl(buffer_fd, F_GET_SEALS) & F_SEAL_WRITE);
	assert(get_u16(header) == 2 && get_u16(header + 2) == 2);
	uint8_t copied[sizeof pixels];
	assert(pread(buffer_fd, copied, sizeof copied, 0) == (ssize_t)sizeof copied);
	assert(memcmp(copied, pixels, sizeof copied) == 0);
	close(buffer_fd);
	assert(bridge.video[0].awaiting_ack);
	publish_video(&bridge);
	assert(recv(fds[1], header, sizeof header, MSG_DONTWAIT) == -1 && errno == EAGAIN);
	assert(send(fds[1], "A", 1, 0) == 1);
	read_video_client(&bridge, &bridge.video[0]);
	assert(!bridge.video[0].awaiting_ack);

	assert(handle_client_message(&bridge, VP_MSG_VIDEO, NULL, 0));
	assert(recv(fds[1], header, sizeof header, 0) == 0);
	assert(!video_active(&bridge));
	close(fds[1]);
	return 0;
}
