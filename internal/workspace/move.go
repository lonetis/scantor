package workspace

import (
	"context"
	"path/filepath"
)

// Moving a task or script folder between two spaces (docs/editor.md §9.4 move): the orchestrator rebinds a
// task or script to another space and the folder follows. Helpers of every other operation mount one
// space's subpath, and rename(2) across two subpath mounts of one volume fails with EXDEV, so move mounts
// the WHOLE scantor-workspaces volume. That makes every space reachable, which the implementation answers
// with directory file descriptors: every component of both paths is opened with O_NOFOLLOW|O_DIRECTORY
// relative to its checked parent, and the rename itself is renameat2(RENAME_NOREPLACE) between the two
// parent descriptors. A symlink a user planted in their workspace (`.scripts` → `../groups/<other>/…`)
// therefore never redirects the move into a third space. The move never reads file content; it measures
// the folder and the target workspace with lstat only for the workspace cap.

// MoveResult is the output of move: Moved is false when the folder had already been moved (the source is
// gone and the target exists), so a retried move after a crash succeeds.
type MoveResult struct {
	Moved bool `json:"moved"`
}

// MoveOptions name the folder and the two spaces of a move.
type MoveOptions struct {
	From   Space
	To     Space
	Folder Folder
	// MaxWorkspaceBytes caps the target workspace after the move (SCANTOR_WORKSPACE_MAX_BYTES; 0 = no cap).
	MaxWorkspaceBytes int64
}

// MoveFolder moves the task or script folder from one space's workspace into another's (docs/editor.md
// §9.4 move). Errors: invalidArgument for an invalid space, folder or the same space twice; notFound when
// neither the source nor the target folder exists; exists when both exist (also an untracked folder a
// member created in the target); invalidPath when a component of the source or target path is a symlink
// or not a directory; workspaceFull when the target workspace would exceed MaxWorkspaceBytes. Messages
// never contain space ids.
func MoveFolder(ctx context.Context, opts VolumeOptions, mo MoveOptions) (*MoveResult, error) {
	if err := mo.From.Validate(); err != nil {
		return nil, err
	}
	if err := mo.To.Validate(); err != nil {
		return nil, err
	}
	if mo.From == mo.To {
		return nil, invalidArgument("the source and the target space are the same")
	}
	if err := mo.Folder.Validate(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	root := opts.Root
	if root == "" {
		root = DefaultVolumesRoot
	}
	return moveFolder(ctx, filepath.Join(root, volumeWorkspaces), mo)
}
