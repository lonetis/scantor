//go:build unix

package node

import (
	"fmt"
	"syscall"
)

// diskFree returns the bytes available to unprivileged users on the filesystem of path
// (statfs Bavail × Bsize). Inside the daemon container, "/" is an overlay whose free space is that of
// the engine's storage filesystem (docs/nodes.md §7.1).
func diskFree(path string) (int64, error) {
	u, err := diskUsage(path)
	if err != nil {
		return 0, err
	}
	return u.availBytes, nil
}

// diskUsage returns the size of the filesystem of path (Blocks × Bsize), its free bytes (Bfree × Bsize,
// root's reserve included) and the bytes available to unprivileged users (Bavail × Bsize). For "/" of
// the daemon container that is the engine's storage filesystem (docs/nodes.md §6.13).
func diskUsage(path string) (diskStats, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return diskStats{}, fmt.Errorf("statfs %s: %w", path, err)
	}
	bsize := int64(st.Bsize) //nolint:gosec // the block size of a real filesystem fits in int64
	return diskStats{
		totalBytes: int64(st.Blocks) * bsize, //nolint:gosec // block counts of a real filesystem fit in int64
		freeBytes:  int64(st.Bfree) * bsize,  //nolint:gosec // block counts of a real filesystem fit in int64
		availBytes: int64(st.Bavail) * bsize, //nolint:gosec // block counts of a real filesystem fit in int64
	}, nil
}
