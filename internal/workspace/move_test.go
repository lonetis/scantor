//go:build linux

package workspace

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The move helper (docs/editor.md §9.4 move): it renames a task or script folder from one space's
// workspace into another's on the whole workspaces volume, refuses an existing target, checks the target
// cap, is idempotent, never follows symlinks and never reads content.

// moveVolume is a workspaces volume with an initialised user and group workspace.
func moveVolume(t *testing.T) (VolumeOptions, string, string) {
	t.Helper()
	opts := newWorkspacesVolume(t)
	if err := os.Mkdir(filepath.Join(opts.Root, volumeWorkspaces, testUserID), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := InitGroup(bg, opts, testGroupID); err != nil {
		t.Fatal(err)
	}
	vol := filepath.Join(opts.Root, volumeWorkspaces)
	return opts, filepath.Join(vol, testUserID), filepath.Join(vol, GroupsDir, testGroupID)
}

func move(opts VolumeOptions, from, to Space, f Folder, maxBytes int64) (*MoveResult, error) {
	return MoveFolder(bg, opts, MoveOptions{From: from, To: to, Folder: f, MaxWorkspaceBytes: maxBytes})
}

func TestMoveTaskBetweenSpaces(t *testing.T) {
	opts, user, group := moveVolume(t)
	writeTree(t, user, map[string]node{
		"echo/scantor.yaml": file(testManifest),
		"echo/src/main.py":  execFile("print(1)"),
		"echo/link":         symlink("../../elsewhere"),
	})
	before := listTestTree(t, filepath.Join(user, "echo"))

	res, err := move(opts, UserSpace(testUserID), GroupSpace(testGroupID), TaskFolder("echo"), 0)
	if err != nil || !res.Moved {
		t.Fatalf("move: %+v, %v", res, err)
	}
	mustNotExist(t, filepath.Join(user, "echo"))
	if got := listTestTree(t, filepath.Join(group, "echo")); !equalTrees(got, before) {
		t.Fatalf("moved tree %v, want %v", got, before)
	}

	// A retry after the folder moved (a crash before the bookkeeping) is a no-op.
	res, err = move(opts, UserSpace(testUserID), GroupSpace(testGroupID), TaskFolder("echo"), 0)
	if err != nil || res.Moved {
		t.Fatalf("second move: %+v, %v", res, err)
	}

	// And back into the personal space.
	res, err = move(opts, GroupSpace(testGroupID), UserSpace(testUserID), TaskFolder("echo"), 0)
	if err != nil || !res.Moved {
		t.Fatalf("move back: %+v, %v", res, err)
	}
	if got := listTestTree(t, filepath.Join(user, "echo")); !equalTrees(got, before) {
		t.Fatalf("moved-back tree %v, want %v", got, before)
	}
}

func TestMoveScriptCreatesTheScriptsDirectory(t *testing.T) {
	opts, user, group := moveVolume(t)
	writeTree(t, user, map[string]node{".scripts/report/main.py": file("x"), ".scripts/other/main.py": file("y")})
	res, err := move(opts, UserSpace(testUserID), GroupSpace(testGroupID), ScriptFolder("report"), 0)
	if err != nil || !res.Moved {
		t.Fatalf("move: %+v, %v", res, err)
	}
	if got := readTestFile(t, filepath.Join(group, ScriptsDir, "report", "main.py")); got != "x" {
		t.Fatalf("moved script %q", got)
	}
	mustNotExist(t, filepath.Join(user, ScriptsDir, "report"))
	// Only that script: a task of the same name and the other script stay.
	if got := readTestFile(t, filepath.Join(user, ScriptsDir, "other", "main.py")); got != "y" {
		t.Fatal("another script moved")
	}
	if info, err := os.Lstat(filepath.Join(group, ScriptsDir)); err != nil || !info.IsDir() || info.Mode().Perm() != dirMode {
		t.Fatalf("target .scripts: %v %v", info, err)
	}
}

func TestMoveRefusesAnExistingTarget(t *testing.T) {
	opts, user, group := moveVolume(t)
	writeTree(t, user, map[string]node{"echo/scantor.yaml": file(testManifest)})
	// An untracked folder another member created in the group workspace.
	writeTree(t, group, map[string]node{"echo/notes.txt": file("theirs")})
	_, err := move(opts, UserSpace(testUserID), GroupSpace(testGroupID), TaskFolder("echo"), 0)
	werr := codeOf(t, err, CodeExists)
	if strings.Contains(werr.Message, testGroupID) || strings.Contains(werr.Message, testUserID) {
		t.Fatalf("the message names a space id: %q", werr.Message)
	}
	if got := readTestFile(t, filepath.Join(group, "echo", "notes.txt")); got != "theirs" {
		t.Fatal("the target was replaced")
	}
	if got := readTestFile(t, filepath.Join(user, "echo", "scantor.yaml")); got != testManifest {
		t.Fatal("the source changed")
	}
	// An empty target directory counts too (rename(2) would replace it).
	if err := os.RemoveAll(filepath.Join(group, "echo")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(group, "echo"), 0o755); err != nil {
		t.Fatal(err)
	}
	_, err = move(opts, UserSpace(testUserID), GroupSpace(testGroupID), TaskFolder("echo"), 0)
	wantCode(t, err, CodeExists)
}

func TestMoveMissingFolder(t *testing.T) {
	opts, _, _ := moveVolume(t)
	_, err := move(opts, UserSpace(testUserID), GroupSpace(testGroupID), TaskFolder("echo"), 0)
	wantCode(t, err, CodeNotFound)
	_, err = move(opts, UserSpace(testUserID), GroupSpace(testGroupID), ScriptFolder("report"), 0)
	wantCode(t, err, CodeNotFound)
	// A source space that has no directory yet holds no folder.
	_, err = move(opts, GroupSpace(otherTestGroupID), UserSpace(testUserID), TaskFolder("echo"), 0)
	wantCode(t, err, CodeNotFound)
	// The target workspace must exist (the orchestrator runs init for it first).
	_, err = move(opts, UserSpace(testUserID), GroupSpace(otherTestGroupID), TaskFolder("echo"), 0)
	wantCode(t, err, CodeInternal)
}

func TestMoveChecksTheTargetWorkspaceCap(t *testing.T) {
	opts, user, group := moveVolume(t)
	writeTree(t, user, map[string]node{"echo/data.bin": file(strings.Repeat("x", 600))})
	writeTree(t, group, map[string]node{"other/data.bin": file(strings.Repeat("y", 500))})
	// Staging does not count.
	writeTree(t, group, map[string]node{StagingDir + "/s1/tree/big.bin": file(strings.Repeat("z", 5000))})
	_, err := move(opts, UserSpace(testUserID), GroupSpace(testGroupID), TaskFolder("echo"), 1000)
	werr := codeOf(t, err, CodeWorkspaceFull)
	if werr.Details["limit"] != int64(1000) || werr.Details["actual"] != int64(1100) {
		t.Fatalf("details %v", werr.Details)
	}
	if _, err := os.Lstat(filepath.Join(user, "echo", "data.bin")); err != nil {
		t.Fatalf("the source changed: %v", err)
	}
	if res, err := move(opts, UserSpace(testUserID), GroupSpace(testGroupID), TaskFolder("echo"), 1100); err != nil || !res.Moved {
		t.Fatalf("move within the cap: %+v, %v", res, err)
	}
}

// A symlink a user planted in their own workspace never redirects the move into a third space.
func TestMoveNeverFollowsSymlinks(t *testing.T) {
	opts, user, group := moveVolume(t)
	if _, err := InitGroup(bg, opts, otherTestGroupID); err != nil {
		t.Fatal(err)
	}
	vol := filepath.Join(opts.Root, volumeWorkspaces)
	third := filepath.Join(vol, GroupsDir, otherTestGroupID)
	writeTree(t, third, map[string]node{".scripts/secret/main.py": file("theirs"), "secret/scantor.yaml": file(testManifest)})

	// .scripts of the source is a symlink into the third space.
	if err := os.Symlink(filepath.Join("..", GroupsDir, otherTestGroupID, ScriptsDir), filepath.Join(user, ScriptsDir)); err != nil {
		t.Fatal(err)
	}
	_, err := move(opts, UserSpace(testUserID), GroupSpace(testGroupID), ScriptFolder("secret"), 0)
	wantCode(t, err, CodeInvalidPath)

	// The task folder itself is a symlink into the third space.
	if err := os.Symlink(filepath.Join("..", GroupsDir, otherTestGroupID, "secret"), filepath.Join(user, "secret")); err != nil {
		t.Fatal(err)
	}
	_, err = move(opts, UserSpace(testUserID), GroupSpace(testGroupID), TaskFolder("secret"), 0)
	wantCode(t, err, CodeInvalidPath)

	// .scripts of the target is a symlink into the third space.
	if err := os.Remove(filepath.Join(user, ScriptsDir)); err != nil {
		t.Fatal(err)
	}
	writeTree(t, user, map[string]node{".scripts/mine/main.py": file("x")})
	if err := os.Symlink(filepath.Join("..", otherTestGroupID, ScriptsDir), filepath.Join(group, ScriptsDir)); err != nil {
		t.Fatal(err)
	}
	_, err = move(opts, UserSpace(testUserID), GroupSpace(testGroupID), ScriptFolder("mine"), 0)
	wantCode(t, err, CodeInvalidPath)

	if got := readTestFile(t, filepath.Join(third, ScriptsDir, "secret", "main.py")); got != "theirs" {
		t.Fatal("the third space changed")
	}
	mustNotExist(t, filepath.Join(third, ScriptsDir, "mine"))
	if got := readTestFile(t, filepath.Join(user, ScriptsDir, "mine", "main.py")); got != "x" {
		t.Fatal("the source changed")
	}
}

// A folder whose content is unreadable moves all the same: move renames, it never reads content.
func TestMoveReadsNoContent(t *testing.T) {
	opts, user, group := moveVolume(t)
	writeTree(t, user, map[string]node{"echo/secret.txt": file("x")})
	if err := os.Chmod(filepath.Join(user, "echo", "secret.txt"), 0o000); err != nil {
		t.Fatal(err)
	}
	if res, err := move(opts, UserSpace(testUserID), GroupSpace(testGroupID), TaskFolder("echo"), 1<<20); err != nil || !res.Moved {
		t.Fatalf("move: %+v, %v", res, err)
	}
	if info, err := os.Lstat(filepath.Join(group, "echo", "secret.txt")); err != nil || info.Mode().Perm() != 0 {
		t.Fatalf("moved file: %v %v", info, err)
	}
}

func TestMoveRejections(t *testing.T) {
	opts, user, _ := moveVolume(t)
	writeTree(t, user, map[string]node{"echo/scantor.yaml": file(testManifest)})
	for _, mo := range []MoveOptions{
		{From: UserSpace(testUserID), To: UserSpace(testUserID), Folder: TaskFolder("echo")},
		{From: UserSpace("../x"), To: GroupSpace(testGroupID), Folder: TaskFolder("echo")},
		{From: UserSpace(testUserID), To: GroupSpace("x"), Folder: TaskFolder("echo")},
		{From: UserSpace(testUserID), To: Space{Kind: "team", ID: testGroupID}, Folder: TaskFolder("echo")},
		{From: UserSpace(testUserID), To: GroupSpace(testGroupID), Folder: TaskFolder("../echo")},
		{From: UserSpace(testUserID), To: GroupSpace(testGroupID), Folder: ScriptFolder(StagingDir)},
	} {
		_, err := MoveFolder(bg, opts, mo)
		wantCode(t, err, CodeInvalidArgument)
	}
	if _, err := os.Lstat(filepath.Join(user, "echo", "scantor.yaml")); err != nil {
		t.Fatal(err)
	}
}

func equalTrees(a, b []treeEntry) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
