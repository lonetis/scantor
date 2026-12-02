package cli

import (
	"net/http"
	"regexp"
	"strings"
	"testing"

	"github.com/lonetis/scantor/internal/api"
)

const (
	groupsTestID     = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
	groupsTestUserID = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"
)

// groupFixture is the getGroup representation of team-a; usage is set for admins.
func groupFixture(members int, usage map[string]any) map[string]any {
	list := []any{}
	for range members {
		list = append(list, map[string]any{"id": groupsTestUserID, "name": "Ada", "email": "ada@example.org"})
	}
	g := map[string]any{
		"id": groupsTestID, "name": "team-a", "description": "Team A", "memberCount": members, "deleting": false,
		"createdAt": "2026-12-01T09:00:00.000Z", "members": list, "canRunPrivileged": false, "maxWorkers": 0,
	}
	if usage != nil {
		g["usage"] = usage
	}
	return g
}

func TestGroupsListAndGet(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/groups", 200, map[string]any{"items": []any{
		map[string]any{"id": groupsTestID, "name": "team-a", "description": "Team A", "memberCount": 3, "deleting": false, "createdAt": "2026-12-01T09:00:00.000Z"},
		map[string]any{"id": "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f", "name": "old", "description": nil, "memberCount": 0, "deleting": true, "createdAt": "2026-11-01T09:00:00.000Z"},
	}, "nextCursor": nil})
	code, out, errOut := f.exec("groups", "list", "--search", "te", "--user", groupsTestUserID, "--limit", "5")
	if code != 0 || !strings.Contains(out, "team-a") || !strings.Contains(out, "old (deleting)") || !strings.Contains(out, "Team A") {
		t.Fatalf("list: exit %d, out %q, err %q", code, out, errOut)
	}
	q := f.last("GET", "/api/groups").Query
	if q.Get("q") != "te" || q.Get("userId") != groupsTestUserID || q.Get("limit") != "5" {
		t.Fatalf("query %v", q)
	}

	f.reply("GET", "/api/groups/team-a", 200, groupFixture(1, map[string]any{"tasks": 2, "scripts": 0, "scans": 1, "uploads": 0, "credentials": 0}))
	code, out, _ = f.exec("groups", "get", "team-a")
	if code != 0 || !strings.Contains(out, "ada@example.org") || !strings.Contains(out, "2 tasks, 0 scripts, 1 scan") || !regexp.MustCompile(`max workers\s+unlimited`).MatchString(out) {
		t.Fatalf("get: exit %d, out %q", code, out)
	}
	code, out, _ = f.exec("groups", "get", "team-a", "-o", "json")
	if g := apiDecode[api.Group](t, []byte(out)); code != 0 || g.Name != "team-a" || g.Usage == nil || g.Usage.Tasks != 2 {
		t.Fatalf("get json: exit %d, out %q", code, out)
	}
	n := f.count()
	if code, _, _ := f.exec("groups", "get", "Team A"); code != ExitValidation || f.count() != n {
		t.Fatalf("an invalid group ref is a usage error without a request: exit %d", code)
	}
	f.fail("GET", "/api/groups/team-b", 404, "notFound", "group not found", nil)
	if code, _, _ := f.exec("groups", "get", "team-b"); code != ExitValidation {
		t.Fatalf("non-member: exit %d", code)
	}
}

func TestGroupsCreateUpdateDelete(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/users", 200, map[string]any{"items": []any{
		map[string]any{"id": "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f", "email": "xada@example.org"},
		map[string]any{"id": groupsTestUserID, "email": "Ada@Example.org"},
	}, "nextCursor": nil})
	f.reply("POST", "/api/groups", 201, groupFixture(2, nil))
	code, out, errOut := f.exec("groups", "create", "team-a", "--description", "Team A", "--member", "ada@example.org",
		"--member", "4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a", "--member", groupsTestUserID, "--privileged", "--max-workers", "0")
	if code != 0 || !strings.Contains(out, "created group team-a") {
		t.Fatalf("create: exit %d, out %q, err %q", code, out, errOut)
	}
	if q := f.last("GET", "/api/users").Query; q.Get("q") != "ada@example.org" {
		t.Fatalf("user lookup query %v", q)
	}
	// The email matches exactly (case-insensitively), duplicates are dropped and 0 (unlimited) is sent.
	apiJSONEqual(t, f.last("POST", "/api/groups").Body, `{"name":"team-a","description":"Team A","memberIds":["`+groupsTestUserID+
		`","4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a"],"canRunPrivileged":true,"maxWorkers":0}`)

	code, _, errOut = f.exec("groups", "create", "team-b", "--member", "nobody@example.org")
	if code != ExitValidation || !strings.Contains(errOut, "no user has the email address nobody@example.org") {
		t.Fatalf("unknown email: exit %d, err %q", code, errOut)
	}
	for _, args := range [][]string{
		{"groups", "create", "Team"},
		{"groups", "create", "team-c", "--member", "ada"},
		{"groups", "create", "team-c", "--max-workers", "-1"},
	} {
		if code, _, _ := f.exec(args...); code != ExitValidation {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if n := len(f.calls("POST", "/api/groups")); n != 1 {
		t.Fatalf("invalid creates sent %d requests", n)
	}

	f.reply("PATCH", "/api/groups/team-a", 200, groupFixture(1, nil))
	if code, _, errOut := f.exec("groups", "update", "team-a", "--clear-description", "--privileged=false", "--max-workers", "4"); code != 0 {
		t.Fatalf("update: exit %d, err %q", code, errOut)
	}
	apiJSONEqual(t, f.last("PATCH", "/api/groups/team-a").Body, `{"description":null,"canRunPrivileged":false,"maxWorkers":4}`)
	if code, _, _ := f.exec("groups", "update", "team-a", "--description", "New"); code != 0 {
		t.Fatal("update description")
	}
	apiJSONEqual(t, f.last("PATCH", "/api/groups/team-a").Body, `{"description":"New"}`)
	for _, args := range [][]string{
		{"groups", "update", "team-a"},
		{"groups", "update", "team-a", "--description", "x", "--clear-description"},
		{"groups", "update", "team-a", "--description", ""},
	} {
		if code, _, _ := f.exec(args...); code != ExitValidation {
			t.Errorf("%v: exit %d", args, code)
		}
	}

	f.reply("DELETE", "/api/groups/team-a", 202, map[string]any{"job": map[string]any{"id": "job-1", "kind": "groupDelete", "state": "queued"}})
	f.reply("GET", "/api/jobs/job-1", 200, map[string]any{"id": "job-1", "kind": "groupDelete", "subject": map[string]any{"kind": "group", "id": groupsTestID},
		"state": "succeeded", "progress": map[string]any{"done": 4, "total": 4}, "attempts": 1, "error": nil, "createdAt": "2026-12-01T09:00:00.000Z", "startedAt": nil, "finishedAt": nil})
	if code, out, errOut := f.exec("groups", "delete", "team-a", "--wait"); code != 0 || !strings.Contains(out, "succeeded") {
		t.Fatalf("delete: exit %d, out %q, err %q", code, out, errOut)
	}
	f.fail("DELETE", "/api/groups/team-b", 409, "groupInUse", "the group still holds resources", map[string]any{"tasks": 2, "scripts": 0, "scans": 1, "uploads": 0, "credentials": 1})
	code, _, errOut = f.exec("groups", "delete", "team-b")
	if code != ExitValidation || !strings.Contains(errOut, "it still holds 2 tasks, 0 scripts, 1 scan, 0 uploads, 1 credential; move or delete them first") {
		t.Fatalf("in use: exit %d, err %q", code, errOut)
	}
}

func TestGroupsMembers(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/users", 200, map[string]any{"items": []any{map[string]any{"id": groupsTestUserID, "email": "ada@example.org"}}, "nextCursor": nil})
	f.reply("PUT", "/api/groups/team-a/members/"+groupsTestUserID, 200, groupFixture(1, nil))
	f.reply("PUT", "/api/groups/team-a/members/4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a", 200, groupFixture(2, nil))
	code, out, errOut := f.exec("groups", "members", "add", "team-a", "ada@example.org", "4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a")
	if code != 0 || !strings.Contains(out, "added 2 users to group team-a (2 members)") {
		t.Fatalf("add: exit %d, out %q, err %q", code, out, errOut)
	}
	f.on("DELETE", "/api/groups/team-a/members/"+groupsTestUserID, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	code, out, _ = f.exec("groups", "members", "remove", "team-a", groupsTestUserID, "-o", "json")
	if code != 0 {
		t.Fatalf("remove: exit %d", code)
	}
	apiJSONEqual(t, []byte(out), `{"group":"team-a","removed":["`+groupsTestUserID+`"]}`)
	if code, _, _ := f.exec("groups", "members", "add", "team-a"); code != ExitValidation {
		t.Fatal("add without users is a usage error")
	}
	f.fail("PUT", "/api/groups/team-b/members/"+groupsTestUserID, 403, "adminRequired", "admin only", nil)
	if code, _, _ := f.exec("groups", "members", "add", "team-b", groupsTestUserID); code != ExitValidation {
		t.Fatal("non-admin add")
	}
}

func TestWhoamiPrintsGroups(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/account", 200, map[string]any{"id": "u1", "email": "ada@example.com", "name": "Ada", "role": "user", "canRunPrivileged": false, "maxWorkers": 0,
		"credentials": map[string]any{"hasPassword": true, "passkeyCount": 0}, "createdAt": "2026-10-21T10:00:00.000Z",
		"groups": []any{map[string]any{"id": groupsTestID, "name": "team-a"}, map[string]any{"id": "g2", "name": "team-b"}}})
	if code, out, _ := f.exec("whoami"); code != 0 || !regexp.MustCompile(`groups\s+team-a, team-b\n`).MatchString(out) {
		t.Fatalf("whoami: exit %d, out %q", code, out)
	}
	code, out, _ := f.exec("whoami", "-o", "json")
	if who := apiDecode[apiWhoami](t, []byte(out)); code != 0 || len(who.Groups) != 2 || who.Groups[1].Name != "team-b" {
		t.Fatalf("whoami json: exit %d, out %q", code, out)
	}
}
