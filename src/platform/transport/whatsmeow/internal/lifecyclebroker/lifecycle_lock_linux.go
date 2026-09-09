//go:build linux

package lifecyclebroker

import (
	"context"
	"errors"
	"fmt"
	"time"

	"golang.org/x/sys/unix"
)

const lifecycleLockPath = "/run/topomare/wabp/lifecycle.lock"

func acquireLifecycleLock(ctx context.Context) (func(), error) {
	descriptor, err := unix.Open(
		lifecycleLockPath,
		unix.O_CLOEXEC|unix.O_CREAT|unix.O_NOFOLLOW|unix.O_RDWR,
		0o600,
	)
	if err != nil {
		return nil, fmt.Errorf("open lifecycle lock: %w", err)
	}
	closeOnError := func(err error) (func(), error) {
		_ = unix.Close(descriptor)
		return nil, err
	}
	var metadata unix.Stat_t
	if err := unix.Fstat(descriptor, &metadata); err != nil {
		return closeOnError(fmt.Errorf("inspect lifecycle lock: %w", err))
	}
	if metadata.Mode&unix.S_IFMT != unix.S_IFREG || metadata.Uid != 0 || metadata.Nlink != 1 || metadata.Mode&0o777 != 0o600 {
		return closeOnError(errors.New("lifecycle lock must be a private root-owned regular file"))
	}
	for {
		if err := unix.Flock(descriptor, unix.LOCK_EX|unix.LOCK_NB); err == nil {
			return func() {
				_ = unix.Flock(descriptor, unix.LOCK_UN)
				_ = unix.Close(descriptor)
			}, nil
		} else if !errors.Is(err, unix.EWOULDBLOCK) {
			return closeOnError(fmt.Errorf("lock lifecycle boundary: %w", err))
		}
		select {
		case <-ctx.Done():
			return closeOnError(fmt.Errorf("wait for lifecycle lock: %w", ctx.Err()))
		case <-time.After(100 * time.Millisecond):
		}
	}
}
