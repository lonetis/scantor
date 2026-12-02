package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestGroupAndMoveRequests(t *testing.T) {
	type seen struct {
		method, path, query, body string
	}
	var got []seen
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got = append(got, seen{r.Method, r.URL.EscapedPath(), r.URL.RawQuery, string(body)})
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/members/"),
			r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/credentials/"):
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"job":{"id":"j1","kind":"groupDelete","state":"queued"}}`)
		case r.URL.Path == "/api/groups" && r.Method == http.MethodGet, r.URL.Path == "/api/users":
			_, _ = io.WriteString(w, `{"items":[],"nextCursor":null}`)
		case r.URL.Path == "/api/credentials" && r.Method == http.MethodGet:
			_, _ = io.WriteString(w, `{"items":[{"id":"c1","groupId":"g1","group":{"id":"g1","name":"team-a"},"ownerId":null,"kind":"gitToken","name":"gh","host":"github.com","username":"x-access-token","last4":"abcd","lastUsedAt":null,"createdAt":"2026-12-01T09:00:00.000Z","updatedAt":"2026-12-01T09:00:00.000Z"}]}`)
		default:
			_, _ = io.WriteString(w, `{"id":"g1","name":"team-a","description":null,"memberCount":1,"deleting":false,"createdAt":"2026-12-01T09:00:00.000Z","members":[{"id":"u1","name":"Ada"}],"canRunPrivileged":false,"maxWorkers":0}`)
		}
	}))
	defer srv.Close()
	c := newTestClient(t, srv, Credential{Kind: PrincipalUser, Token: "sk_scantor_test"})
	ctx := context.Background()
	two, desc, yes := 2, "Team A", true

	if _, err := c.ListGroups(ctx, ListGroupsQuery{PageQuery: PageQuery{Limit: 5}, UserID: "u1", Q: "team"}); err != nil {
		t.Fatal(err)
	}
	group, err := c.GetGroup(ctx, "team-a")
	if err != nil || group.Name != "team-a" || len(group.Members) != 1 || group.Usage != nil || group.Description != nil {
		t.Fatalf("get: %+v %v", group, err)
	}
	if _, err := c.CreateGroup(ctx, CreateGroup{Name: "team-a", Description: desc, MemberIDs: []string{"u1"}, CanRunPrivileged: true, MaxWorkers: &two}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.UpdateGroup(ctx, "team-a", UpdateGroup{ClearDescription: true, Description: &desc, CanRunPrivileged: &yes, MaxWorkers: &two}); err != nil {
		t.Fatal(err)
	}
	job, err := c.DeleteGroup(ctx, "team-a")
	if err != nil || job.Kind != "groupDelete" {
		t.Fatalf("delete: %+v %v", job, err)
	}
	if _, err := c.AddGroupMember(ctx, "team-a", "u2"); err != nil {
		t.Fatal(err)
	}
	if err := c.RemoveGroupMember(ctx, "team-a", "u2"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.MoveTask(ctx, "team-a/echo", MoveTarget{}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.MoveScript(ctx, "csp", MoveTarget{Group: "team-b"}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.MoveScan(ctx, "s1", MoveTarget{Group: "team-b"}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.MoveUpload(ctx, "up1", MoveTarget{}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.MoveCredential(ctx, "c1", MoveTarget{Group: "g1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.GetScanRevision(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.ListUsers(ctx, ListUsersQuery{Q: "ada@example.org"}); err != nil {
		t.Fatal(err)
	}
	creds, err := c.ListCredentials(ctx, "team-a")
	if err != nil || len(creds) != 1 || creds[0].Qualify(creds[0].Name) != "team-a/gh" {
		t.Fatalf("credentials: %+v %v", creds, err)
	}
	if _, err := c.CreateCredential(ctx, CreateCredential{Kind: CredentialKindGitToken, Name: "gh", Host: "github.com", Token: "t0k", Group: "team-a"}); err != nil {
		t.Fatal(err)
	}
	if err := c.DeleteCredential(ctx, "c1"); err != nil {
		t.Fatal(err)
	}

	want := []seen{
		{"GET", "/api/groups", "limit=5&q=team&userId=u1", ""},
		{"GET", "/api/groups/team-a", "", ""},
		{"POST", "/api/groups", "", `{"name":"team-a","description":"Team A","memberIds":["u1"],"canRunPrivileged":true,"maxWorkers":2}`},
		{"PATCH", "/api/groups/team-a", "", `{"canRunPrivileged":true,"description":null,"maxWorkers":2}`},
		{"DELETE", "/api/groups/team-a", "", ""},
		{"PUT", "/api/groups/team-a/members/u2", "", ""},
		{"DELETE", "/api/groups/team-a/members/u2", "", ""},
		{"POST", "/api/tasks/team-a%2Fecho/move", "", `{"group":null}`},
		{"POST", "/api/scripts/csp/move", "", `{"group":"team-b"}`},
		{"POST", "/api/scans/s1/move", "", `{"group":"team-b"}`},
		{"POST", "/api/uploads/up1/move", "", `{"group":null}`},
		{"POST", "/api/credentials/c1/move", "", `{"group":"g1"}`},
		{"GET", "/api/scans/s1/revision", "", ""},
		{"GET", "/api/users", "q=ada%40example.org", ""},
		{"GET", "/api/credentials", "group=team-a", ""},
		{"POST", "/api/credentials", "", `{"kind":"gitToken","name":"gh","host":"github.com","token":"t0k","group":"team-a"}`},
		{"DELETE", "/api/credentials/c1", "", ""},
	}
	if len(got) != len(want) {
		t.Fatalf("requests:\n%+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("request %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

// List filters, create spaces and the qualified refs of every task, script and revision route travel as
// documented: group refs keep their slash escaped as %2F in one path segment.
func TestSpaceRequests(t *testing.T) {
	type seen struct {
		method, path, query, body string
	}
	var got []seen
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got = append(got, seen{r.Method, r.URL.EscapedPath(), r.URL.RawQuery, string(body)})
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/tasks/upload":
			_, _ = io.WriteString(w, `{"task":{"id":"t1","name":"echo"},"revision":null,"created":true}`)
		case "/api/scripts/upload":
			_, _ = io.WriteString(w, `{"script":{"id":"s1","name":"csp"},"created":true}`)
		case "/api/tasks", "/api/scripts", "/api/scans", "/api/jobs", "/api/exports", "/api/uploads":
			if r.Method == http.MethodGet {
				_, _ = io.WriteString(w, `{"items":[],"nextCursor":null}`)
				return
			}
			_, _ = io.WriteString(w, `{}`)
		default:
			_, _ = io.WriteString(w, `{}`)
		}
	}))
	defer srv.Close()
	c := newTestClient(t, srv, Credential{Kind: PrincipalUser, Token: "sk_scantor_test"})
	ctx := context.Background()

	calls := []func() error{
		func() error {
			_, err := c.ListTasks(ctx, ListTasksQuery{SpaceSelector: SpaceSelector{Group: "team-a"}})
			return err
		},
		func() error {
			_, err := c.ListScripts(ctx, ListScriptsQuery{SpaceSelector: SpaceSelector{Mine: true}})
			return err
		},
		func() error {
			_, err := c.ListScans(ctx, ListScansQuery{Task: "team-a/echo", SpaceSelector: SpaceSelector{UserID: "u1"}})
			return err
		},
		func() error {
			_, err := c.ListJobs(ctx, ListJobsQuery{SpaceSelector: SpaceSelector{Group: "team-a"}})
			return err
		},
		func() error {
			_, err := c.ListExports(ctx, ListExportsQuery{ScanID: "s1", SpaceSelector: SpaceSelector{Mine: true}})
			return err
		},
		func() error {
			_, err := c.ListUploads(ctx, ListUploadsQuery{Group: "team-a"})
			return err
		},
		func() error {
			_, err := c.CreateTask(ctx, CreateTask{Name: "echo", Language: "python", Group: "team-a"})
			return err
		},
		func() error {
			_, err := c.CreateScript(ctx, CreateScript{Name: "csp", Group: "team-a"})
			return err
		},
		func() error {
			_, err := c.ImportGitTask(ctx, ImportGitTask{URL: "https://example.org/r.git", Group: "team-a"})
			return err
		},
		func() error {
			_, err := c.UploadTask(ctx, bytes.NewReader([]byte("pack")), UploadTaskOptions{NoPublish: true, Group: "team-a"})
			return err
		},
		func() error {
			_, err := c.UploadScript(ctx, bytes.NewReader([]byte("pack")), UploadScriptOptions{Group: "team-a"})
			return err
		},
		func() error {
			_, err := c.CreateUpload(ctx, CreateUploadOptions{Name: "d.txt", Group: "team-a"}, strings.NewReader("a\n"))
			return err
		},
		func() error {
			_, err := c.StartScan(ctx, StartScan{Revision: "team-a/echo@3"})
			return err
		},
		func() error {
			_, err := c.StartScan(ctx, StartScan{Revision: "echo@3", Group: "team-a"})
			return err
		},
		func() error {
			_, err := c.StartScan(ctx, StartScan{Revision: "team-a/echo@latest", Personal: true, Group: "ignored"})
			return err
		},
		func() error {
			_, err := c.GetTask(ctx, "team-a/echo")
			return err
		},
		func() error {
			_, err := c.GetRevision(ctx, "team-a/echo", "3", 0)
			return err
		},
		func() error {
			_, err := c.GetScript(ctx, "team-a/csp")
			return err
		},
		func() error {
			_, err := c.GetRevisionBundle(ctx, "team-a/echo", "latest", 0)
			return err
		},
	}
	for i, call := range calls {
		if err := call(); err != nil {
			t.Fatalf("call %d: %v", i, err)
		}
	}
	want := []seen{
		{"GET", "/api/tasks", "group=team-a", ""},
		{"GET", "/api/scripts", "mine=true", ""},
		{"GET", "/api/scans", "task=team-a%2Fecho&userId=u1", ""},
		{"GET", "/api/jobs", "group=team-a", ""},
		{"GET", "/api/exports", "mine=true&scanId=s1", ""},
		{"GET", "/api/uploads", "group=team-a", ""},
		{"POST", "/api/tasks", "", `{"name":"echo","language":"python","group":"team-a"}`},
		{"POST", "/api/scripts", "", `{"name":"csp","group":"team-a"}`},
		{"POST", "/api/tasks/import-git", "", `{"url":"https://example.org/r.git","group":"team-a"}`},
		{"POST", "/api/tasks/upload", "group=team-a&publish=false", "pack"},
		{"POST", "/api/scripts/upload", "group=team-a", "pack"},
		{"POST", "/api/uploads", "group=team-a&kind=list&name=d.txt", "a\n"},
		{"POST", "/api/scans", "", `{"revision":"team-a/echo@3"}`},
		{"POST", "/api/scans", "", `{"revision":"echo@3","group":"team-a"}`},
		{"POST", "/api/scans", "", `{"revision":"team-a/echo@latest","group":null}`},
		{"GET", "/api/tasks/team-a%2Fecho", "", ""},
		{"GET", "/api/tasks/team-a%2Fecho/revisions/3", "", ""},
		{"GET", "/api/scripts/team-a%2Fcsp", "", ""},
		{"GET", "/api/tasks/team-a%2Fecho/revisions/latest/bundle", "", ""},
	}
	if len(got) != len(want) {
		t.Fatalf("requests:\n%+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("request %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestSpaceFields(t *testing.T) {
	var task Task
	err := json.Unmarshal([]byte(`{"id":"t1","userId":"u1","groupId":"g1","group":{"id":"g1","name":"team-a"},"ownerId":null,"name":"echo"}`), &task)
	if err != nil || !task.InGroup() || task.GroupName() != "team-a" || task.Qualify(task.Name) != "team-a/echo" || task.OwnerID != nil {
		t.Fatalf("group task: %+v %v", task, err)
	}
	personal := Task{ID: "t2", Name: "echo"}
	owner := "u1"
	personal.OwnerID = &owner
	if personal.InGroup() || personal.Qualify("echo") != "echo" {
		t.Fatalf("personal task: %+v", personal)
	}
	// The space fields are never omitted, so -o json shows a personal resource's null group.
	b, _ := json.Marshal(personal)
	if !strings.Contains(string(b), `"groupId":null,"group":null,"ownerId":"u1"`) {
		t.Fatalf("encoded %s", b)
	}
	if g, n := SplitQualifiedName("team-a/echo"); g != "team-a" || n != "echo" {
		t.Fatalf("split = %q %q", g, n)
	}
	if g, n := SplitQualifiedName("echo"); g != "" || n != "echo" {
		t.Fatalf("split bare = %q %q", g, n)
	}
	if QualifiedName("", "echo") != "echo" || QualifiedName("team-a", "echo") != "team-a/echo" {
		t.Fatal("QualifiedName")
	}
	if !(UpdateGroup{}).Empty() || (UpdateGroup{ClearDescription: true}).Empty() {
		t.Fatal("UpdateGroup.Empty")
	}
	b, _ = json.Marshal(UpdateGroup{})
	if string(b) != `{}` {
		t.Fatalf("empty update = %s", b)
	}
	b, _ = json.Marshal(StartScan{Revision: "echo@1"})
	if string(b) != `{"revision":"echo@1"}` {
		t.Fatalf("start scan without group = %s", b)
	}
	var account Account
	if err := json.Unmarshal([]byte(`{"id":"u1","groups":[{"id":"g1","name":"team-a"}]}`), &account); err != nil || len(account.Groups) != 1 || account.Groups[0].Name != "team-a" {
		t.Fatalf("account: %+v %v", account, err)
	}
}

// The representations without a doc example keep every field the server sends, the creator (userId)
// included: a strict decode and a re-encode give the server's JSON back (-o json prints the re-encoding).
func TestSpacedRepresentationsRoundTrip(t *testing.T) {
	const group = `"groupId":"g1","group":{"id":"g1","name":"team-a"},"ownerId":null`
	for name, tc := range map[string]struct {
		raw string
		v   any
	}{
		"Upload":        {`{"id":"up1","userId":"u1",` + group + `,"kind":"list","name":"d.txt","contentType":"text/plain","bytes":4,"sha256":"ab","lines":2,"lastUsedAt":null,"createdAt":"2026-12-01T09:00:00.000Z"}`, &Upload{}},
		"GitCredential": {`{"id":"c1","userId":"u1",` + group + `,"kind":"gitToken","name":"gh","host":"github.com","username":"x-access-token","last4":"abcd","lastUsedAt":null,"createdAt":"2026-12-01T09:00:00.000Z","updatedAt":"2026-12-01T09:00:00.000Z"}`, &GitCredential{}},
		"Job":           {`{"id":"j1","kind":"export","userId":"u1",` + group + `,"subject":{"kind":"export","id":"e1"},"state":"queued","progress":{"done":0,"total":null},"attempts":0,"error":null,"createdAt":"2026-12-01T09:00:00.000Z","startedAt":null,"finishedAt":null}`, &Job{}},
		"SystemJob":     {`{"id":"j2","kind":"notification","userId":null,"groupId":null,"group":null,"ownerId":null,"subject":{"kind":"notification","id":"n1"},"state":"running","progress":{"done":1,"total":2},"attempts":1,"error":null,"createdAt":"2026-12-01T09:00:00.000Z","startedAt":"2026-12-01T09:00:01.000Z","finishedAt":null}`, &Job{}},
	} {
		dec := json.NewDecoder(strings.NewReader(tc.raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(tc.v); err != nil {
			t.Errorf("%s: decode: %v", name, err)
			continue
		}
		encoded, err := json.Marshal(tc.v)
		if err != nil {
			t.Fatalf("%s: encode: %v", name, err)
		}
		var want, got any
		_ = json.Unmarshal([]byte(tc.raw), &want)
		_ = json.Unmarshal(encoded, &got)
		if !reflect.DeepEqual(want, got) {
			t.Errorf("%s: round trip differs\nwant %s\ngot  %s", name, tc.raw, encoded)
		}
	}
}

// A 400 or 404 that is not scantor's error envelope on a path with a %2F (a <group>/<name> reference)
// points at a proxy that refuses or decodes encoded slashes; scantor's own errors stay as they are.
func TestEncodedSlashHint(t *testing.T) {
	proxy := decodeError(http.StatusNotFound, "GET", "/api/tasks/team-a%2Fecho", "", []byte("404 page not found"))
	if proxy.Code != CodeNotFound || !strings.Contains(proxy.Message, "pass encoded slashes unchanged") {
		t.Fatalf("proxy 404: %+v", proxy)
	}
	own := decodeError(http.StatusNotFound, "GET", "/api/tasks/team-a%2Fecho", "", []byte(`{"error":{"code":"notFound","message":"task not found"}}`))
	if own.Message != "task not found" {
		t.Fatalf("scantor 404: %+v", own)
	}
	plain := decodeError(http.StatusNotFound, "GET", "/api/tasks/echo", "", []byte("404 page not found"))
	if strings.Contains(plain.Message, "%2F") {
		t.Fatalf("404 without an encoded slash: %+v", plain)
	}
}
