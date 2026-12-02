package cli

import (
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/lonetis/scantor/internal/api"
)

// Spaces and groups across the resource commands: --group and --personal, list filters, qualified names
// <group>/<name> (escaped as %2F in one path segment), moves and the editor's group workspaces.

// groupSpace is the space fields of a resource of group team-a.
func groupSpace() map[string]any {
	return map[string]any{"groupId": groupsTestID, "group": map[string]any{"id": groupsTestID, "name": "team-a"}, "ownerId": nil}
}

// withSpace merges a space into a fixture.
func withSpace(fixture map[string]any, space map[string]any) map[string]any {
	for k, v := range space {
		fixture[k] = v
	}
	return fixture
}

func TestTasksInGroups(t *testing.T) {
	f := newAPIFake(t)
	personal := apiTaskFixture("echo")
	f.reply("GET", "/api/tasks", 200, map[string]any{"items": []any{withSpace(apiTaskFixture("echo"), groupSpace()), personal}, "nextCursor": nil})
	code, out, errOut := f.exec("tasks", "list", "--group", "team-a")
	if code != 0 || !strings.Contains(out, "team-a/echo@3") || !strings.Contains(out, "\necho ") {
		t.Fatalf("list: exit %d, out %q, err %q", code, out, errOut)
	}
	if q := f.last("GET", "/api/tasks").Query; q.Get("group") != "team-a" || q.Has("userId") || q.Has("mine") {
		t.Fatalf("query %v", q)
	}
	if code, _, _ := f.exec("tasks", "list", "--mine"); code != 0 || f.last("GET", "/api/tasks").Query.Get("mine") != "true" {
		t.Fatal("--mine")
	}
	if code, _, _ := f.exec("tasks", "list", "--user", groupsTestUserID); code != 0 || f.last("GET", "/api/tasks").Query.Get("userId") != groupsTestUserID {
		t.Fatal("--user")
	}
	n := f.count()
	for _, args := range [][]string{
		{"tasks", "list", "--group", "team-a", "--mine"},
		{"tasks", "list", "--group", "team-a", "--user", groupsTestUserID},
		{"tasks", "list", "--group", "Team A"},
		{"tasks", "create", "echo", "--language", "python", "--group", "a/b"},
	} {
		if code, _, _ := f.exec(args...); code != ExitValidation {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if f.count() != n {
		t.Fatal("an invalid space filter sent a request")
	}

	f.reply("POST", "/api/tasks", 201, withSpace(apiTaskFixture("echo"), groupSpace()))
	code, out, _ = f.exec("tasks", "create", "echo", "--language", "python", "--group", "team-a")
	if code != 0 || !strings.Contains(out, "created task team-a/echo") {
		t.Fatalf("create: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", "/api/tasks").Body, `{"name":"echo","language":"python","group":"team-a"}`)

	// A qualified name travels as one path segment.
	f.reply("GET", "/api/tasks/team-a/echo", 200, withSpace(apiTaskFixture("echo"), groupSpace()))
	code, out, _ = f.exec("tasks", "get", "team-a/echo")
	if code != 0 || !strings.Contains(out, "team-a/echo@3 (ready") || !regexp.MustCompile(`group\s+team-a \(`+groupsTestID+`\)`).MatchString(out) {
		t.Fatalf("get: exit %d, out %q", code, out)
	}
	if p := f.last("GET", "/api/tasks/team-a/echo").EscapedPath; p != "/api/tasks/team-a%2Fecho" {
		t.Fatalf("escaped path %q", p)
	}
	code, out, _ = f.exec("tasks", "get", "team-a/echo", "-o", "json")
	if task := apiDecode[api.Task](t, []byte(out)); code != 0 || task.GroupName() != "team-a" || task.GroupID == nil {
		t.Fatalf("get json: exit %d, out %q", code, out)
	}
	if !strings.Contains(out, `"ownerId": null`) {
		t.Fatalf("the space fields are always printed: %s", out)
	}

	f.reply("POST", "/api/tasks/import-git", 200, map[string]any{"imported": []any{withSpace(apiTaskFixture("echo"), groupSpace())}, "candidates": []any{}})
	code, out, _ = f.exec("tasks", "import-git", "https://example.org/r.git", "--group", "team-a", "--credential", groupsTestUserID)
	if code != 0 || !strings.Contains(out, "imported task team-a/echo") {
		t.Fatalf("import: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", "/api/tasks/import-git").Body, `{"url":"https://example.org/r.git","credentialId":"`+groupsTestUserID+`","group":"team-a"}`)
}

func TestTasksMove(t *testing.T) {
	f := newAPIFake(t)
	f.reply("POST", "/api/tasks/echo/move", 200, withSpace(apiTaskFixture("echo"), groupSpace()))
	code, out, errOut := f.exec("tasks", "move", "echo", "--group", "team-a")
	if code != 0 || !strings.Contains(out, "task team-a/echo is in group team-a") {
		t.Fatalf("move: exit %d, out %q, err %q", code, out, errOut)
	}
	apiJSONEqual(t, f.last("POST", "/api/tasks/echo/move").Body, `{"group":"team-a"}`)

	personal := apiTaskFixture("echo")
	personal["groupId"], personal["group"], personal["ownerId"] = nil, nil, "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11"
	f.reply("POST", "/api/tasks/team-a/echo/move", 200, personal)
	code, out, _ = f.exec("tasks", "move", "team-a/echo", "--personal")
	if code != 0 || !strings.Contains(out, "task echo is in your personal space") {
		t.Fatalf("move personal: exit %d, out %q", code, out)
	}
	req := f.last("POST", "/api/tasks/team-a/echo/move")
	if req.EscapedPath != "/api/tasks/team-a%2Fecho/move" {
		t.Fatalf("escaped path %q", req.EscapedPath)
	}
	apiJSONEqual(t, req.Body, `{"group":null}`)

	n := f.count()
	for _, args := range [][]string{
		{"tasks", "move", "echo"},
		{"tasks", "move", "echo", "--group", "team-a", "--personal"},
	} {
		if code, _, _ := f.exec(args...); code != ExitValidation {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if f.count() != n {
		t.Fatal("an invalid move sent a request")
	}
	f.fail("POST", "/api/tasks/echo2/move", 409, "alreadyExists", "a task named echo2 already exists in the target space", nil)
	if code, _, _ := f.exec("tasks", "move", "echo2", "--group", "team-a"); code != ExitValidation {
		t.Fatal("name taken")
	}
}

func TestRevisionsOfAGroupTask(t *testing.T) {
	f := newAPIFake(t)
	rev := apiRevisionFixture("ready", []any{})
	rev["ref"], rev["taskId"] = "team-a/echo@4", testTaskID
	f.reply("GET", "/api/tasks/team-a/echo/revisions/4", 200, rev)
	code, out, _ := f.exec("revisions", "get", "team-a/echo@4")
	if code != 0 || !strings.Contains(out, "team-a/echo@4") || f.last("GET", "/api/tasks/team-a/echo/revisions/4").EscapedPath != "/api/tasks/team-a%2Fecho/revisions/4" {
		t.Fatalf("get: exit %d, out %q", code, out)
	}
	// publish --wait polls by the task id of the response, so a personal echo never answers for team-a/echo.
	queued := apiRevisionFixture("queued", []any{})
	queued["ref"], queued["taskId"] = "team-a/echo@4", testTaskID
	f.reply("POST", "/api/tasks/team-a/echo/revisions", 201, queued)
	f.reply("GET", "/api/tasks/"+testTaskID+"/revisions/"+queued["id"].(string), 200, rev)
	if code, _, errOut := f.exec("revisions", "publish", "team-a/echo", "--wait"); code != 0 {
		t.Fatalf("publish: exit %d, err %q", code, errOut)
	}
	if len(f.calls("GET", "/api/tasks/echo/revisions/"+queued["id"].(string))) != 0 {
		t.Fatal("the wait addressed the task by name")
	}
}

func TestPushIntoAGroup(t *testing.T) {
	f := newAPIFake(t)
	task := withSpace(testTaskJSON("echo"), groupSpace())
	rev := testRevisionJSON("queued")
	rev["ref"] = "team-a/echo@3"
	f.reply("POST", "/api/tasks/upload", http.StatusCreated, map[string]any{"task": task, "revision": rev, "created": true})
	ready := testRevisionJSON("ready")
	ready["ref"] = "team-a/echo@3"
	f.reply("GET", "/api/tasks/"+testTaskID+"/revisions/c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f", 200, ready)
	code, out, errOut := f.exec("push", writeTaskDir(t, nil), "--group", "team-a", "--wait")
	if code != 0 || !strings.Contains(out, "Created task team-a/echo") || !strings.Contains(out, "team-a/echo@3") {
		t.Fatalf("exit %d, out %q, err %q", code, out, errOut)
	}
	if q := f.last("POST", "/api/tasks/upload").Query; q.Get("group") != "team-a" {
		t.Fatalf("upload query %v", q)
	}
	if code, _, _ := f.exec("push", writeTaskDir(t, nil), "--group", "Team"); code != ExitValidation {
		t.Fatal("invalid --group")
	}
}

// groupEditor creates an editor home with a personal workspace and the group workspaces below groups/,
// with the given folders (slash-separated, relative to the home).
func groupEditor(t *testing.T, folders ...string) (home string, env map[string]string) {
	t.Helper()
	home = t.TempDir()
	for _, p := range append([]string{"workspace", "groups"}, folders...) {
		if err := os.MkdirAll(filepath.Join(home, filepath.FromSlash(p)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return home, map[string]string{"SCANTOR_WORKSPACE": filepath.Join(home, "workspace"), "SCANTOR_GROUP_WORKSPACES": filepath.Join(home, "groups")}
}

func TestPushInsideAGroupWorkspace(t *testing.T) {
	f := newAPIFake(t)
	rev := testRevisionJSON("queued")
	rev["ref"] = "team-a/echo@3"
	f.reply("POST", "/api/tasks/team-a/echo/revisions", http.StatusCreated, rev)
	home, env := groupEditor(t, "groups/team-a/echo/src")
	code, out, errOut := f.execEnv(env, "push", filepath.Join(home, "groups", "team-a", "echo", "src"))
	if code != 0 || !strings.Contains(out, "Revision team-a/echo@3 is queued") {
		t.Fatalf("exit %d, out %q, err %q", code, out, errOut)
	}
	if p := f.last("POST", "/api/tasks/team-a/echo/revisions").EscapedPath; p != "/api/tasks/team-a%2Fecho/revisions" {
		t.Fatalf("escaped path %q", p)
	}
	if len(f.calls("POST", "/api/tasks/upload")) != 0 {
		t.Fatal("inside a group workspace push never uploads")
	}
	// The folder decides the space: --group must name the folder's own group.
	dir := filepath.Join(home, "groups", "team-a", "echo")
	if code, _, _ := f.execEnv(env, "push", dir, "--group", "team-a"); code != 0 {
		t.Fatal("--group of the folder's own group")
	}
	if code, _, errOut := f.execEnv(env, "push", dir, "--group", "team-b"); code != ExitValidation || !strings.Contains(errOut, "drop --group") {
		t.Fatalf("other group: exit %d, err %q", code, errOut)
	}
	// A group id names the folder's group when getGroup says so; another or an invisible group is refused.
	f.reply("GET", "/api/groups/"+groupsTestID, http.StatusOK, groupFixture(1, nil))
	if code, _, errOut := f.execEnv(env, "push", dir, "--group", groupsTestID); code != 0 {
		t.Fatalf("--group with the id of the folder's own group: exit %d, err %q", code, errOut)
	}
	const otherID = "0d1c2b3a-4f5e-4d6c-8b7a-9f8e7d6c5b4a"
	teamB := groupFixture(1, nil)
	teamB["id"], teamB["name"] = otherID, "team-b"
	f.reply("GET", "/api/groups/"+otherID, http.StatusOK, teamB)
	if code, _, errOut := f.execEnv(env, "push", dir, "--group", otherID); code != ExitValidation || !strings.Contains(errOut, "drop --group") {
		t.Fatalf("id of another group: exit %d, err %q", code, errOut)
	}
	const unknownID = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d"
	if code, _, errOut := f.execEnv(env, "push", dir, "--group", unknownID); code != ExitValidation || !strings.Contains(errOut, "drop --group") {
		t.Fatalf("id of an invisible group: exit %d, err %q", code, errOut)
	}
	// A personal folder never lies in a group: no lookup.
	personal := filepath.Join(home, "workspace", "echo")
	if err := os.MkdirAll(personal, 0o755); err != nil {
		t.Fatal(err)
	}
	lookups := len(f.calls("GET", "/api/groups/"+groupsTestID))
	if code, _, errOut := f.execEnv(env, "push", personal, "--group", groupsTestID); code != ExitValidation || !strings.Contains(errOut, "your personal workspace") {
		t.Fatalf("group id in a personal folder: exit %d, err %q", code, errOut)
	}
	if n := len(f.calls("GET", "/api/groups/"+groupsTestID)); n != lookups {
		t.Fatalf("a personal folder looked the group up (%d lookups, want %d)", n, lookups)
	}
	for _, d := range []string{filepath.Join(home, "groups"), filepath.Join(home, "groups", "team-a")} {
		if code, _, _ := f.execEnv(env, "push", d); code != ExitValidation {
			t.Errorf("%s is no task folder", d)
		}
	}
}

func TestEditorFolderWithGroups(t *testing.T) {
	home, env := groupEditor(t, "workspace/echo/lib", "groups/team-a/echo/lib", "groups/team-a/.scripts/csp/lib", "groups/Bad/echo")
	roots := editorRoots{workspace: env["SCANTOR_WORKSPACE"], groups: env["SCANTOR_GROUP_WORKSPACES"]}
	g := filepath.Join(home, "groups")
	tests := []struct {
		dir               string
		kind, name, group string
		in, err           bool
	}{
		{filepath.Join(home, "workspace", "echo", "lib"), editorKindTask, "echo", "", true, false},
		{filepath.Join(g, "team-a", "echo", "lib"), editorKindTask, "echo", "team-a", true, false},
		{filepath.Join(g, "team-a", ".scripts", "csp"), editorKindScript, "csp", "team-a", true, false},
		{filepath.Join(g, "team-a", ".scripts", "csp", "lib"), editorKindScript, "csp", "team-a", true, false},
		{filepath.Join(g, "team-a", ".scripts"), "", "", "", false, true},
		{filepath.Join(g, "team-a"), "", "", "", false, true},
		{g, "", "", "", false, true},
		{filepath.Join(g, "Bad", "echo"), "", "", "", false, true},
		{t.TempDir(), "", "", "", false, false},
	}
	for _, tt := range tests {
		folder, in, err := editorFolder(roots, tt.dir)
		if folder.kind != tt.kind || folder.name != tt.name || folder.group != tt.group || in != tt.in || (err != nil) != tt.err {
			t.Errorf("editorFolder(%s) = %+v, %v, %v", tt.dir, folder, in, err)
		}
	}
	if task, in, err := editorTask(roots, filepath.Join(g, "team-a", "echo")); task != "team-a/echo" || !in || err != nil {
		t.Fatalf("editorTask = %q %v %v", task, in, err)
	}
	if _, _, err := editorTask(roots, filepath.Join(g, "team-a", ".scripts", "csp")); err == nil || !strings.Contains(err.Error(), "team-a/csp") {
		t.Fatalf("editorTask on a group script folder: %v", err)
	}
	// A missing folder of group workspaces (a user without groups) holds nothing.
	missing := editorRoots{workspace: roots.workspace, groups: filepath.Join(home, "nope")}
	if folder, in, err := editorFolder(missing, filepath.Join(home, "workspace", "echo")); !in || err != nil || folder.ref() != "echo" {
		t.Fatalf("missing groups root: %+v %v %v", folder, in, err)
	}
}

func TestLoadConfigGroupWorkspaces(t *testing.T) {
	env := map[string]string{"SCANTOR_GROUP_WORKSPACES": " /home/coder/groups "}
	cfg, err := LoadConfig(func(k string) string { return env[k] })
	if err != nil || cfg.GroupWorkspaces != "/home/coder/groups" || editorRootsOf(cfg).groups != "/home/coder/groups" {
		t.Fatalf("config %+v, %v", cfg, err)
	}
}

func TestDevRunRemoteIntoAGroup(t *testing.T) {
	f := remoteFake(t, testRunJSON("completed", [3]int{1, 1, 0}, nil))
	code, out, errOut := f.exec("dev", "run", writeTaskDir(t, nil), "--remote", "--group", "team-a")
	if code != 0 {
		t.Fatalf("exit %d\n%s\n%s", code, out, errOut)
	}
	if q := f.last("POST", "/api/tasks/upload").Query; q.Get("group") != "team-a" || q.Get("publish") != "false" {
		t.Fatalf("upload query %v", q)
	}
	if len(f.calls("POST", "/api/tasks/"+testTaskID+"/test-runs")) != 1 || len(f.calls("POST", "/api/tasks/echo/test-runs")) != 0 {
		t.Fatal("the test run must start by the uploaded task's id")
	}
	if code, _, errOut := f.exec("dev", "run", writeTaskDir(t, nil), "--group", "team-a"); code != ExitValidation || !strings.Contains(errOut, "--remote") {
		t.Fatalf("--group of a local run: exit %d, err %q", code, errOut)
	}

	// Inside a group workspace the folder names the task.
	home, env := groupEditor(t, "groups/team-a/echo")
	env["SCANTOR_DEV_MODE"] = "remote"
	f.reply("POST", "/api/tasks/team-a/echo/test-runs", http.StatusCreated, testRunJSON("queued", [3]int{}, nil))
	code, _, errOut = f.execEnv(env, "dev", "run", filepath.Join(home, "groups", "team-a", "echo"))
	if code != 0 || len(f.calls("POST", "/api/tasks/team-a/echo/test-runs")) != 1 {
		t.Fatalf("inside the group workspace: exit %d, err %q", code, errOut)
	}
}

func TestScriptsInGroups(t *testing.T) {
	f := newAPIFake(t)
	group := withSpace(scriptsScriptFixture("csp-report"), groupSpace())
	f.reply("GET", "/api/scripts", 200, map[string]any{"items": []any{group}, "nextCursor": nil})
	code, out, _ := f.exec("scripts", "list", "--group", "team-a")
	if code != 0 || !strings.Contains(out, "team-a/csp-report") || f.last("GET", "/api/scripts").Query.Get("group") != "team-a" {
		t.Fatalf("list: exit %d, out %q", code, out)
	}
	f.reply("POST", "/api/scripts", 201, group)
	if code, out, _ := f.exec("scripts", "create", "csp-report", "--group", "team-a"); code != 0 || !strings.Contains(out, "created script team-a/csp-report") {
		t.Fatalf("create: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", "/api/scripts").Body, `{"name":"csp-report","group":"team-a"}`)

	f.reply("POST", "/api/scripts/upload", 201, map[string]any{"script": group, "created": false})
	code, out, _ = f.exec("scripts", "push", writeScriptsFolder(t, nil), "--group", "team-a")
	if code != 0 || !strings.Contains(out, "scantor scripts run team-a/csp-report") || f.last("POST", "/api/scripts/upload").Query.Get("group") != "team-a" {
		t.Fatalf("push: exit %d, out %q", code, out)
	}

	f.reply("POST", "/api/scripts/csp-report/move", 200, group)
	if code, out, _ := f.exec("scripts", "move", "csp-report", "--group", "team-a"); code != 0 || !strings.Contains(out, "script team-a/csp-report is in group team-a") {
		t.Fatalf("move: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", "/api/scripts/csp-report/move").Body, `{"group":"team-a"}`)
}

func TestScriptsRunGroupRefsAndFolders(t *testing.T) {
	f := newAPIFake(t)
	run := withSpace(scriptsRunFixture("queued", nil), groupSpace())
	f.reply("POST", "/api/scripts/team-a/csp-report/runs", 201, run)
	t.Chdir(t.TempDir())
	// No such directory: team-a/csp-report is the group's script.
	code, out, errOut := f.exec("scripts", "run", "team-a/csp-report", "--scan", apiScanID)
	if code != 0 || !strings.Contains(out, "(team-a/csp-report, queued)") {
		t.Fatalf("ref: exit %d, out %q, err %q", code, out, errOut)
	}
	if p := f.last("POST", "/api/scripts/team-a/csp-report/runs").EscapedPath; p != "/api/scripts/team-a%2Fcsp-report/runs" {
		t.Fatalf("escaped path %q", p)
	}
	if code, _, errOut := f.exec("scripts", "run", "team-a/csp-report", "--scan", apiScanID, "--group", "team-a"); code != ExitValidation || !strings.Contains(errOut, "<group>/<name>") {
		t.Fatalf("--group with a ref: exit %d, err %q", code, errOut)
	}
	if code, _, _ := f.exec("scripts", "run", "a/b/c", "--scan", apiScanID); code != ExitValidation {
		t.Fatal("a path that is neither a directory nor a ref")
	}

	// An existing directory wins: without a manifest it is an error that names the shadowed script.
	if err := os.MkdirAll(filepath.Join("team-a", "csp-report"), 0o755); err != nil {
		t.Fatal(err)
	}
	if code, _, errOut := f.exec("scripts", "run", "team-a/csp-report", "--scan", apiScanID); code != ExitValidation || !strings.Contains(errOut, "shadows the script team-a/csp-report") {
		t.Fatalf("shadowing directory: exit %d, err %q", code, errOut)
	}
	// With a manifest the folder is uploaded (into --group's space) and the run starts by the script's id.
	dir := writeScriptsFolder(t, nil)
	f.reply("POST", "/api/scripts/upload", 201, map[string]any{"script": withSpace(scriptsScriptFixture("csp-report"), groupSpace()), "created": true})
	f.reply("POST", "/api/scripts/"+scriptsTestID+"/runs", 201, run)
	code, _, errOut = f.exec("scripts", "run", dir, "--scan", apiScanID, "--group", "team-a")
	if code != 0 || f.last("POST", "/api/scripts/upload").Query.Get("group") != "team-a" || !strings.Contains(errOut, "created script team-a/csp-report") {
		t.Fatalf("folder: exit %d, err %q", code, errOut)
	}
	if len(f.calls("POST", "/api/scripts/csp-report/runs")) != 0 {
		t.Fatal("the run after an upload must start by id")
	}

	// Inside a group workspace the folder names the group's script.
	home, env := groupEditor(t, "groups/team-a/.scripts/csp-report")
	code, _, errOut = f.execEnv(env, "scripts", "run", filepath.Join(home, "groups", "team-a", ".scripts", "csp-report"), "--scan", apiScanID)
	if code != 0 || len(f.calls("POST", "/api/scripts/team-a/csp-report/runs")) != 2 || len(f.calls("POST", "/api/scripts/upload")) != 1 {
		t.Fatalf("inside the group workspace: exit %d, err %q", code, errOut)
	}
}

func TestScriptsRunsRestartWithSecrets(t *testing.T) {
	f := newAPIFake(t)
	f.reply("POST", "/api/script-runs/"+scriptsTestRunID+"/restart", 201, scriptsRunFixture("queued", nil))
	code, _, errOut := f.exec("scripts", "runs", "restart", scriptsTestRunID, "--secret", "API_TOKEN=s3cr3t")
	if code != 0 {
		t.Fatalf("exit %d, err %q", code, errOut)
	}
	apiJSONEqual(t, f.last("POST", "/api/script-runs/"+scriptsTestRunID+"/restart").Body, `{"secrets":{"API_TOKEN":"s3cr3t"}}`)
}

func TestScansInGroups(t *testing.T) {
	f := newAPIFake(t)
	f.reply("POST", "/api/scans", 201, withSpace(apiScanFixture("creating", 0, 0, nil), groupSpace()))
	for _, tc := range []struct {
		args []string
		body string
	}{
		{[]string{"scans", "start", "team-a/echo@latest"}, `{"revision":"team-a/echo@latest"}`},
		{[]string{"scans", "start", "echo@3", "--group", "team-a"}, `{"revision":"echo@3","group":"team-a"}`},
		{[]string{"scans", "start", "team-a/echo@3", "--personal"}, `{"revision":"team-a/echo@3","group":null}`},
	} {
		if code, _, errOut := f.exec(tc.args...); code != 0 {
			t.Fatalf("%v: exit %d, err %q", tc.args, code, errOut)
		}
		apiJSONEqual(t, f.last("POST", "/api/scans").Body, tc.body)
	}
	n := len(f.calls("POST", "/api/scans"))
	if code, _, _ := f.exec("scans", "start", "echo@3", "--group", "team-a", "--personal"); code != ExitValidation || len(f.calls("POST", "/api/scans")) != n {
		t.Fatal("--group and --personal exclude each other")
	}

	summary := withSpace(map[string]any{
		"id": apiScanID, "userId": "u", "name": "nightly", "task": map[string]any{"id": "t", "name": "echo"},
		"revision": map[string]any{"id": "r", "number": 3, "ref": "team-a/echo@3"}, "state": "running", "stateReason": nil,
		"settings": map[string]any{"workers": 1, "processes": 1}, "progress": map[string]any{"scheduled": 1, "terminal": 0},
		"stats": map[string]any{}, "conditionsCount": 0, "createdAt": "2026-12-01T09:00:00.000Z", "completedAt": nil,
	}, groupSpace())
	f.reply("GET", "/api/scans", 200, map[string]any{"items": []any{summary}, "nextCursor": nil})
	code, out, _ := f.exec("scans", "list", "--group", "team-a", "--task", "team-a/echo")
	if code != 0 || !strings.Contains(out, "GROUP") || !strings.Contains(out, "team-a/echo@3") {
		t.Fatalf("list: exit %d, out %q", code, out)
	}
	if q := f.last("GET", "/api/scans").Query; q.Get("group") != "team-a" || q.Get("task") != "team-a/echo" {
		t.Fatalf("query %v", q)
	}

	f.reply("GET", "/api/scans/"+apiScanID, 200, withSpace(apiScanFixture("running", 1, 0, nil), groupSpace()))
	if code, out, _ := f.exec("scans", "get", apiScanID); code != 0 || !strings.Contains(out, "group  ") || !strings.Contains(out, "team-a") {
		t.Fatalf("get: exit %d, out %q", code, out)
	}

	f.reply("POST", "/api/scans/"+apiScanID+"/move", 200, withSpace(apiScanFixture("running", 1, 0, nil), groupSpace()))
	if code, out, _ := f.exec("scans", "move", apiScanID, "--group", "team-a"); code != 0 || !strings.Contains(out, "is in group team-a") {
		t.Fatalf("move: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", "/api/scans/"+apiScanID+"/move").Body, `{"group":"team-a"}`)
	f.fail("POST", "/api/scans/"+apiScanID+"/move", 409, "invalidState", "a script run reads the scan", nil)
	if code, _, _ := f.exec("scans", "move", apiScanID, "--personal"); code != ExitValidation {
		t.Fatal("refused move")
	}
}

func TestUploadsAndCredentialsInGroups(t *testing.T) {
	f := newAPIFake(t)
	upload := withSpace(map[string]any{"id": "up1", "kind": "list", "name": "d.txt", "contentType": "text/plain", "bytes": 4, "sha256": "ab", "lines": 2, "lastUsedAt": nil, "createdAt": "2026-12-01T09:00:00.000Z"}, groupSpace())
	f.reply("POST", "/api/uploads", 201, upload)
	if code, _, errOut := f.execIn("a\nb\n", "uploads", "create", "-", "--group", "team-a"); code != 0 {
		t.Fatalf("create: exit %d, err %q", code, errOut)
	}
	if q := f.last("POST", "/api/uploads").Query; q.Get("group") != "team-a" || q.Get("kind") != "list" {
		t.Fatalf("query %v", q)
	}
	f.reply("GET", "/api/uploads", 200, map[string]any{"items": []any{upload}, "nextCursor": nil})
	if code, _, _ := f.exec("uploads", "list", "--group", "team-a"); code != 0 || f.last("GET", "/api/uploads").Query.Get("group") != "team-a" {
		t.Fatal("list")
	}
	f.reply("POST", "/api/uploads/up1/move", 200, upload)
	if code, out, _ := f.exec("uploads", "move", "up1", "--group", "team-a"); code != 0 || !strings.Contains(out, "upload up1 is in group team-a") {
		t.Fatalf("move: exit %d, out %q", code, out)
	}
	f.fail("POST", "/api/uploads/up2/move", 409, "uploadInUse", "the upload is in use", map[string]any{"scans": 1})
	if code, _, errOut := f.exec("uploads", "move", "up2", "--personal"); code != ExitValidation || !strings.Contains(errOut, "outside the target space") {
		t.Fatalf("in use: exit %d, err %q", code, errOut)
	}

	credential := withSpace(map[string]any{"id": "c1", "kind": "gitToken", "name": "gh", "host": "github.com", "username": "x-access-token", "last4": "oken",
		"lastUsedAt": nil, "createdAt": "2026-12-01T09:00:00.000Z", "updatedAt": "2026-12-01T09:00:00.000Z"}, groupSpace())
	f.reply("GET", "/api/credentials", 200, map[string]any{"items": []any{credential}})
	code, out, _ := f.exec("credentials", "list", "--group", "team-a")
	if code != 0 || !strings.Contains(out, "github.com") || !strings.Contains(out, "…oken") || f.last("GET", "/api/credentials").Query.Get("group") != "team-a" {
		t.Fatalf("list: exit %d, out %q", code, out)
	}
	f.reply("POST", "/api/credentials", 201, credential)
	code, out, errOut := f.execIn("my-token\n", "credentials", "create", "gh", "--host", "github.com", "--token-file", "-", "--group", "team-a")
	if code != 0 || !strings.Contains(out, "stored credential gh for github.com (id c1) in group team-a") {
		t.Fatalf("create: exit %d, out %q, err %q", code, out, errOut)
	}
	apiJSONEqual(t, f.last("POST", "/api/credentials").Body, `{"kind":"gitToken","name":"gh","host":"github.com","token":"my-token","group":"team-a"}`)
	n := len(f.calls("POST", "/api/credentials"))
	for _, tc := range []struct {
		stdin string
		args  []string
	}{
		{"", []string{"credentials", "create", "gh", "--host", "github.com"}},
		{"", []string{"credentials", "create", "gh", "--token-file", "-"}},
		{"a\nb\n", []string{"credentials", "create", "gh", "--host", "github.com", "--token-file", "-"}},
		{"\n", []string{"credentials", "create", "gh", "--host", "github.com", "--token-file", "-"}},
	} {
		code, _, errOut := f.execIn(tc.stdin, tc.args...)
		if code != ExitValidation || strings.Contains(errOut, tc.stdin+"x") {
			t.Errorf("%v: exit %d", tc.args, code)
		}
	}
	if len(f.calls("POST", "/api/credentials")) != n {
		t.Fatal("an invalid create sent a request")
	}
	f.reply("POST", "/api/credentials/c1/move", 200, credential)
	if code, out, _ := f.exec("credentials", "move", "c1", "--group", "team-a"); code != 0 || !strings.Contains(out, "credential gh is in group team-a") {
		t.Fatalf("move: exit %d, out %q", code, out)
	}
	f.on("DELETE", "/api/credentials/c1", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	if code, out, _ := f.exec("credentials", "delete", "c1"); code != 0 || !strings.Contains(out, "deleted credential c1") {
		t.Fatalf("delete: exit %d, out %q", code, out)
	}
}

func TestJobsListByGroup(t *testing.T) {
	f := newAPIFake(t)
	job := withSpace(map[string]any{"id": "job-1", "kind": "taskDelete", "subject": map[string]any{"kind": "task", "id": "t1"}, "state": "running",
		"progress": map[string]any{"done": 0, "total": nil}, "attempts": 1, "error": nil, "createdAt": "2026-10-21T10:00:00.000Z", "startedAt": nil, "finishedAt": nil}, groupSpace())
	f.reply("GET", "/api/jobs", 200, map[string]any{"items": []any{job}, "nextCursor": nil})
	if code, _, _ := f.exec("jobs", "list", "--group", "team-a"); code != 0 || f.last("GET", "/api/jobs").Query.Get("group") != "team-a" {
		t.Fatal("jobs list --group")
	}
	f.reply("GET", "/api/jobs/job-1", 200, job)
	if code, out, _ := f.exec("jobs", "get", "job-1"); code != 0 || !strings.Contains(out, "team-a") {
		t.Fatalf("jobs get: exit %d, out %q", code, out)
	}
}

func TestBundleFileNamesOfGroupTasks(t *testing.T) {
	// The server names a group's bundle like a personal one (services/bundles/info.ts bundleFileName): neither
	// its file name nor the CLI's fallback name carries the group.
	b := &api.Bundle{Revision: api.BundleRevision{Ref: "team-a/echo@3"}, Platform: api.Platform{OS: "linux", Arch: "amd64"}}
	if got := apiBundleFallbackName(b); got != "echo-3-linux-amd64.bundle.tar.gz" {
		t.Fatalf("fallback %q", got)
	}
	if got := apiBundleFileName(b); got != "echo-3-linux-amd64.bundle.tar.gz" {
		t.Fatalf("without download %q", got)
	}
	for name, want := range map[string]string{
		"echo-3-linux-amd64.bundle.tar.gz":   "echo-3-linux-amd64.bundle.tar.gz",
		"x/echo-3-linux-amd64.bundle.tar.gz": "x-echo-3-linux-amd64.bundle.tar.gz",
		"../../etc/passwd":                   "..-..-etc-passwd",
		"..":                                 "echo-3-linux-amd64.bundle.tar.gz",
	} {
		b.Download = &api.BundleDownload{FileName: name}
		if got := apiBundleFileName(b); got != want {
			t.Errorf("%q -> %q, want %q", name, got, want)
		}
	}

	// A group's bundle is saved under the server's file name, and an existing file of that name is refused
	// before the wait.
	f := newAPIFake(t)
	f.serveBundle(apiBundleArchive)
	revision := map[string]any{"revision": map[string]any{"id": "c2a9e4b1-7d3f-4e5a-9b8c-1d2e3f4a5b6c", "number": 3, "ref": "team-a/echo@3"}}
	f.reply("POST", apiBundlePath("team-a/echo", "3"), 201, withSpace(f.bundleFixture("queued", nil, revision), groupSpace()))
	f.reply("GET", apiBundlePath("team-a/echo", "3"), 200, withSpace(f.bundleFixture("ready", apiBundleArchive, revision), groupSpace()))
	dir := t.TempDir()
	t.Chdir(dir)
	code, out, errOut := f.exec("revisions", "bundle", "team-a/echo@3")
	if code != 0 || !strings.Contains(out, "saved echo-3-linux-amd64.bundle.tar.gz") {
		t.Fatalf("exit %d, out %q, err %q", code, out, errOut)
	}
	if data, err := os.ReadFile(filepath.Join(dir, "echo-3-linux-amd64.bundle.tar.gz")); err != nil || string(data) != string(apiBundleArchive) {
		t.Fatalf("file %q, %v", data, err)
	}
	polls := len(f.calls("GET", apiBundlePath("team-a/echo", "3")))
	if code, _, errOut := f.exec("revisions", "bundle", "team-a/echo@3"); code != ExitValidation || !strings.Contains(errOut, "--force") {
		t.Fatalf("existing file: exit %d, %q", code, errOut)
	}
	if n := len(f.calls("GET", apiBundlePath("team-a/echo", "3"))); n != polls {
		t.Fatalf("an existing file was noticed only after %d polls", n-polls)
	}
}
