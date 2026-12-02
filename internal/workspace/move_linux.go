//go:build linux

package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

// dirOpenFlags open a directory component without following a symlink: a symlink fails with ELOOP, any
// other non-directory with ENOTDIR.
const dirOpenFlags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC

// entryState is what lstat finds at a name: nothing, a real directory, or anything else.
type entryState int

const (
	entryAbsent entryState = iota
	entryDir
	entryOther
)

func moveFolder(ctx context.Context, volumeDir string, mo MoveOptions) (*MoveResult, error) {
	vol, err := openDirAt(unix.AT_FDCWD, volumeDir)
	if err != nil {
		return nil, internalError(err, "open the workspaces volume")
	}
	defer closeFD(vol)

	src, err := openSpaceDir(vol, mo.From, "source")
	if err != nil {
		return nil, err
	}
	if src >= 0 {
		defer closeFD(src)
	}
	dst, err := openSpaceDir(vol, mo.To, "target")
	if err != nil {
		return nil, err
	}
	if dst < 0 {
		return nil, newError(CodeInternal, "the target workspace does not exist")
	}
	defer closeFD(dst)

	f := mo.Folder
	srcParent, srcState := -1, entryAbsent
	if src >= 0 {
		if srcParent, err = openFolderParent(src, f, false); err != nil {
			return nil, err
		}
		if srcParent >= 0 {
			if srcParent != src {
				defer closeFD(srcParent)
			}
			if srcState, err = lstatEntry(srcParent, f.Name); err != nil {
				return nil, err
			}
		}
	}
	dstParent, err := openFolderParent(dst, f, false)
	if err != nil {
		return nil, err
	}
	dstState := entryAbsent
	if dstParent >= 0 {
		if dstParent != dst {
			defer closeFD(dstParent)
		}
		if dstState, err = lstatEntry(dstParent, f.Name); err != nil {
			return nil, err
		}
	}

	switch {
	case dstState == entryOther:
		return nil, pathError(f.Rel(), "the %s in the target workspace is not a directory", f.describe())
	case srcState == entryOther:
		return nil, pathError(f.Rel(), "the %s is not a directory; move never follows symlinks", f.describe())
	case srcState == entryAbsent && dstState == entryDir:
		// Moved before: a retry after a crash between the rename and the orchestrator's bookkeeping.
		return &MoveResult{Moved: false}, nil
	case srcState == entryAbsent:
		return nil, notFound("", "the %s does not exist", f.describe())
	case dstState == entryDir:
		return nil, newError(CodeExists, "a %s already exists in the target workspace", f.describe())
	}

	if dstParent < 0 {
		if dstParent, err = openFolderParent(dst, f, true); err != nil {
			return nil, err
		}
		if dstParent != dst {
			defer closeFD(dstParent)
		}
	}
	if err := checkMoveCap(ctx, srcParent, dst, f, mo.MaxWorkspaceBytes); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	switch err := renameNoReplace(srcParent, f.Name, dstParent, f.Name); {
	case err == nil:
		return &MoveResult{Moved: true}, nil
	case errors.Is(err, unix.EEXIST) || errors.Is(err, unix.ENOTEMPTY):
		return nil, newError(CodeExists, "a %s already exists in the target workspace", f.describe())
	case errors.Is(err, unix.ENOENT):
		return nil, notFound("", "the %s disappeared during the move", f.describe())
	default:
		return nil, internalError(err, "move the %s", f.describe())
	}
}

// openSpaceDir opens a space's workspace directory (<userId> or groups/<groupId>) component by component
// without following symlinks. It returns -1 when the directory does not exist. role names the space in
// messages ("source", "target"); ids never appear in them.
func openSpaceDir(vol int, s Space, role string) (int, error) {
	fd := vol
	for _, name := range strings.Split(s.Subpath(), "/") {
		next, err := openDirAt(fd, name)
		if fd != vol {
			closeFD(fd)
		}
		switch {
		case errors.Is(err, unix.ENOENT):
			return -1, nil
		case err != nil:
			return -1, internalError(err, "open the %s workspace", role)
		}
		fd = next
	}
	return fd, nil
}

// openFolderParent returns the directory that holds the folder: the space directory itself for a task,
// its .scripts directory for a script (opened without following a symlink; created when create is set).
// It returns -1 when .scripts does not exist and create is not set. The caller closes a returned
// descriptor other than space.
func openFolderParent(space int, f Folder, create bool) (int, error) {
	if f.Kind != KindScript {
		return space, nil
	}
	fd, err := openDirAt(space, ScriptsDir)
	if errors.Is(err, unix.ENOENT) && create {
		if err := unix.Mkdirat(space, ScriptsDir, uint32(dirMode)); err != nil && !errors.Is(err, unix.EEXIST) {
			return -1, internalError(err, "create %s", ScriptsDir)
		}
		fd, err = openDirAt(space, ScriptsDir)
	}
	switch {
	case err == nil:
		return fd, nil
	case errors.Is(err, unix.ENOENT):
		return -1, nil
	case errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR):
		return -1, pathError(ScriptsDir, "%q is a symlink or not a directory; move never follows symlinks", ScriptsDir)
	default:
		return -1, internalError(err, "open %s", ScriptsDir)
	}
}

// lstatEntry reports what is at name below the directory parent, without following a symlink.
func lstatEntry(parent int, name string) (entryState, error) {
	var st unix.Stat_t
	err := unix.Fstatat(parent, name, &st, unix.AT_SYMLINK_NOFOLLOW)
	switch {
	case errors.Is(err, unix.ENOENT):
		return entryAbsent, nil
	case err != nil:
		return entryAbsent, internalError(err, "stat %s", name)
	case st.Mode&unix.S_IFMT == unix.S_IFDIR:
		return entryDir, nil
	}
	return entryOther, nil
}

// checkMoveCap fails with workspaceFull when the target workspace (without its staging area) plus the
// folder would exceed limit. Both trees are opened through their checked descriptors (/proc/self/fd), so
// the measurement never resolves a path again, and walked with lstat only.
func checkMoveCap(ctx context.Context, srcParent, dst int, f Folder, limit int64) error {
	if limit <= 0 {
		return nil
	}
	folder, err := openDirAt(srcParent, f.Name)
	if err != nil {
		return internalError(err, "open the %s", f.describe())
	}
	defer closeFD(folder)
	folderBytes, err := measureFD(ctx, folder, nil)
	if err != nil {
		return err
	}
	targetBytes, err := measureFD(ctx, dst, isStaging)
	if err != nil {
		return err
	}
	if after := targetBytes + folderBytes; after > limit {
		return limitError(CodeWorkspaceFull, limit, after, "the target workspace would grow to %d bytes; the limit is %d", after, limit)
	}
	return nil
}

// measureFD measures the bytes of the regular files below the open directory fd (see measure).
func measureFD(ctx context.Context, fd int, skip func(p string) bool) (int64, error) {
	root, err := os.OpenRoot(fmt.Sprintf("/proc/self/fd/%d", fd))
	if err != nil {
		return 0, internalError(err, "open a directory to measure it")
	}
	defer root.Close()
	u, err := measure(ctx, root, skip)
	return u.Bytes, err
}

// renameNoReplace renames without ever replacing an existing target. Filesystems without
// RENAME_NOREPLACE (some network filesystems answer EINVAL) get a check followed by a plain rename.
func renameNoReplace(oldDir int, oldName string, newDir int, newName string) error {
	err := unix.Renameat2(oldDir, oldName, newDir, newName, unix.RENAME_NOREPLACE)
	if !errors.Is(err, unix.EINVAL) && !errors.Is(err, unix.ENOSYS) {
		return err
	}
	switch state, err := lstatEntry(newDir, newName); {
	case err != nil:
		return err
	case state != entryAbsent:
		return unix.EEXIST
	}
	return unix.Renameat(oldDir, oldName, newDir, newName)
}

func openDirAt(parent int, name string) (int, error) {
	for {
		fd, err := unix.Openat(parent, name, dirOpenFlags, 0)
		if !errors.Is(err, unix.EINTR) {
			return fd, err
		}
	}
}

func closeFD(fd int) {
	// Read-only directory descriptors: a failed close loses nothing.
	_ = unix.Close(fd)
}
