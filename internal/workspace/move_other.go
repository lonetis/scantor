//go:build !linux

package workspace

import "context"

// moveFolder needs renameat2 and directory descriptors; helpers only run in Linux containers.
func moveFolder(context.Context, string, MoveOptions) (*MoveResult, error) {
	return nil, newError(CodeInternal, "move is supported on Linux only")
}
