//go:build !linux

package lifecyclebroker

import "context"

// Production is Linux-only. Developer-host tests use the in-process mutex.
func acquireLifecycleLock(_ context.Context) (func(), error) {
	return func() {}, nil
}
