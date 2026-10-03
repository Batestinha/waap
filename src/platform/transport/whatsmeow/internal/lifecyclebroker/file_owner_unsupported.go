//go:build !linux

package lifecyclebroker

import "os"

// The lifecycle broker binary is Linux-only. This stub keeps the protocol and
// command-construction package unit-testable on developer hosts.
func requireFileOwner(_ os.FileInfo, _ uint32) error {
	return nil
}
