//go:build linux

package lifecyclebroker

import (
	"errors"
	"os"
	"syscall"
)

func requireFileOwner(info os.FileInfo, expectedUID uint32) error {
	metadata, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return errors.New("file ownership metadata is unavailable")
	}
	if metadata.Uid != expectedUID {
		return errors.New("file has an unexpected owner")
	}
	if metadata.Nlink != 1 {
		return errors.New("file must have exactly one link")
	}
	return nil
}
