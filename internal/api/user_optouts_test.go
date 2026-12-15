package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Every disclaimer and opt-out method sends the documented method, path, query and body, and decodes its
// response.
func TestOptOutRequests(t *testing.T) {
	type seen struct {
		method, path, query, body string
	}
	const (
		optOutID  = "0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d"
		requestID = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b"
	)
	request := `{"id":"` + requestID + `","state":"approved","targets":[{"kind":"domain","value":"example.org","preview":null}],` +
		`"name":null,"email":null,"message":null,"clientIp":"203.0.113.7","clientNet":"203.0.113.7/32","clientBlock":"203.0.113.0/24",` +
		`"userAgent":null,"createdAt":"2026-10-21T09:00:00.000Z","updatedAt":"2026-10-21T09:00:00.000Z","decidedAt":null,` +
		`"decidedBy":null,"note":null,"optOutIds":["` + optOutID + `"],"expiresAt":null}`
	optOut := `{"id":"` + optOutID + `","kind":"asn","value":"AS64500","blockAddresses":true,"note":null,"optOutRequestId":null,` +
		`"createdAt":"2026-10-21T09:00:00.000Z","createdBy":null,"updatedAt":"2026-10-21T09:00:00.000Z","updatedBy":null,` +
		`"resolution":{"state":"resolved","at":null,"addresses":null,"prefixCount":2,"prefixes":["192.0.2.0/24","198.51.100.0/24"],` +
		`"changedAt":null,"ipv4Addresses":512,"cname":null,"error":null}}`
	var got []seen
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got = append(got, seen{r.Method, r.URL.EscapedPath(), r.URL.RawQuery, string(body)})
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodDelete && r.URL.Path == "/api/opt-out-requests":
			_, _ = io.WriteString(w, `{"deleted":3}`)
		case r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		case strings.HasPrefix(r.URL.Path, "/api/disclaimer/preview"):
			_, _ = io.WriteString(w, `{"html":"<!doctype html>\n"}`)
		case strings.HasPrefix(r.URL.Path, "/api/disclaimer"):
			_, _ = io.WriteString(w, `{"url":null,"enabled":false,"format":"markdown","title":"","content":"","revision":0,"published":false,"formActive":false,"updatedAt":null,"updatedBy":null}`)
		case r.URL.Path == "/api/opt-outs/check":
			_, _ = io.WriteString(w, `{"target":{"kind":"ip","value":"192.0.2.10"},"covered":false,"matches":[],"blocklistRevision":0}`)
		case r.URL.Path == "/api/opt-outs/blocklist":
			_, _ = io.WriteString(w, `{"revision":0,"requiredRevision":null,"sha256":"f157","enforcement":"strict","gating":false,"empty":true,`+
				`"counts":{"optOuts":0,"v4":0,"v6":0,"domains":0,"ipv4Addresses":0,"excluded":0},"pendingRequests":0,"compiledAt":null,`+
				`"refreshedAt":null,"error":null,"refresh":null,"nodes":[]}`)
		case r.URL.Path == "/api/opt-outs/refresh":
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"job":{"id":"j1","kind":"optOutRefresh","state":"queued"}}`)
		case r.Method == http.MethodGet && (r.URL.Path == "/api/opt-outs" || r.URL.Path == "/api/opt-out-requests"):
			_, _ = io.WriteString(w, `{"items":[],"nextCursor":null}`)
		case strings.HasPrefix(r.URL.Path, "/api/opt-out-requests"):
			_, _ = io.WriteString(w, request)
		default:
			_, _ = io.WriteString(w, optOut)
		}
	}))
	defer srv.Close()
	c := newTestClient(t, srv, Credential{Kind: PrincipalUser, Token: "sk_scantor_test"})
	ctx := context.Background()
	yes, no, note, format, content, rev := true, false, "after a mail", "html", "<p>{{optOutForm}}</p>", int64(3)

	if d, err := c.GetDisclaimer(ctx); err != nil || d.URL != nil || d.Format != "markdown" {
		t.Fatalf("get disclaimer: %+v %v", d, err)
	}
	if _, err := c.UpdateDisclaimer(ctx, UpdateDisclaimer{Enabled: &yes, Format: &format, Content: &content, Revision: &rev}); err != nil {
		t.Fatal(err)
	}
	if p, err := c.PreviewDisclaimer(ctx, PreviewDisclaimerRequest{Format: "markdown", Title: "", Content: "# Hi"}); err != nil || p.HTML != "<!doctype html>\n" {
		t.Fatalf("preview: %+v %v", p, err)
	}
	if _, err := c.ListOptOuts(ctx, ListOptOutsQuery{PageQuery: PageQuery{Limit: 5, Cursor: "c1"}, Kind: "domain", Q: "Example"}); err != nil {
		t.Fatal(err)
	}
	o, err := c.GetOptOut(ctx, optOutID)
	if err != nil || o.Resolution == nil || len(o.Resolution.Prefixes) != 2 || *o.Resolution.PrefixCount != 2 {
		t.Fatalf("get opt-out: %+v %v", o, err)
	}
	if _, err := c.CreateOptOut(ctx, CreateOptOut{Target: " Example.org. ", BlockAddresses: &no, Note: &note, Confirm: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.CreateOptOut(ctx, CreateOptOut{Target: "AS64500"}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.UpdateOptOut(ctx, optOutID, UpdateOptOut{BlockAddresses: &yes, Note: &note, ClearNote: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.UpdateOptOut(ctx, optOutID, UpdateOptOut{Note: &note}); err != nil {
		t.Fatal(err)
	}
	if err := c.DeleteOptOut(ctx, optOutID); err != nil {
		t.Fatal(err)
	}
	if check, err := c.CheckOptOut(ctx, "192.0.2.10"); err != nil || check.Covered || check.Target.Kind != "ip" || check.Matches == nil {
		t.Fatalf("check: %+v %v", check, err)
	}
	if b, err := c.GetOptOutBlocklist(ctx, false); err != nil || !b.Empty || b.RequiredRevision != nil {
		t.Fatalf("blocklist: %+v %v", b, err)
	}
	if _, err := c.GetOptOutBlocklist(ctx, true); err != nil {
		t.Fatal(err)
	}
	if job, err := c.RefreshOptOuts(ctx, true); err != nil || job.Kind != "optOutRefresh" || job.ID != "j1" {
		t.Fatalf("refresh: %+v %v", job, err)
	}
	if _, err := c.RefreshOptOuts(ctx, false); err != nil {
		t.Fatal(err)
	}
	if _, err := c.ListOptOutRequests(ctx, ListOptOutRequestsQuery{PageQuery: PageQuery{Limit: 10}, State: "pending", Q: "noc@", ClientBlock: "2001:db8:1::/48"}); err != nil {
		t.Fatal(err)
	}
	if r, err := c.GetOptOutRequest(ctx, requestID); err != nil || r.ClientBlock != "203.0.113.0/24" || len(r.OptOutIDs) != 1 {
		t.Fatalf("get request: %+v %v", r, err)
	}
	approve := ApproveOptOutRequest{Targets: []ApproveTarget{{Value: "example.org", BlockAddresses: &no}, {Value: "198.51.100.0/24"}}, Note: &note, Confirm: true}
	if _, err := c.ApproveOptOutRequest(ctx, requestID, approve); err != nil {
		t.Fatal(err)
	}
	if _, err := c.ApproveOptOutRequest(ctx, requestID, ApproveOptOutRequest{}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.RejectOptOutRequest(ctx, requestID, RejectOptOutRequest{Note: &note}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.RejectOptOutRequest(ctx, requestID, RejectOptOutRequest{}); err != nil {
		t.Fatal(err)
	}
	if err := c.DeleteOptOutRequest(ctx, requestID); err != nil {
		t.Fatal(err)
	}
	if n, err := c.DeleteOptOutRequests(ctx, "2001:db8:1::/48"); err != nil || n != 3 {
		t.Fatalf("bulk delete: %d %v", n, err)
	}

	want := []seen{
		{"GET", "/api/disclaimer", "", ""},
		{"PATCH", "/api/disclaimer", "", `{"enabled":true,"format":"html","content":"<p>{{optOutForm}}</p>","revision":3}`},
		{"POST", "/api/disclaimer/preview", "", `{"format":"markdown","title":"","content":"# Hi"}`},
		{"GET", "/api/opt-outs", "cursor=c1&kind=domain&limit=5&q=Example", ""},
		{"GET", "/api/opt-outs/" + optOutID, "", ""},
		{"POST", "/api/opt-outs", "", `{"target":" Example.org. ","blockAddresses":false,"note":"after a mail","confirm":true}`},
		{"POST", "/api/opt-outs", "", `{"target":"AS64500"}`},
		{"PATCH", "/api/opt-outs/" + optOutID, "", `{"blockAddresses":true,"note":null}`},
		{"PATCH", "/api/opt-outs/" + optOutID, "", `{"note":"after a mail"}`},
		{"DELETE", "/api/opt-outs/" + optOutID, "", ""},
		{"POST", "/api/opt-outs/check", "", `{"target":"192.0.2.10"}`},
		{"GET", "/api/opt-outs/blocklist", "", ""},
		{"GET", "/api/opt-outs/blocklist", "prefixes=true", ""},
		{"POST", "/api/opt-outs/refresh", "", `{"full":true}`},
		{"POST", "/api/opt-outs/refresh", "", `{"full":false}`},
		{"GET", "/api/opt-out-requests", "clientBlock=2001%3Adb8%3A1%3A%3A%2F48&limit=10&q=noc%40&state=pending", ""},
		{"GET", "/api/opt-out-requests/" + requestID, "", ""},
		{"POST", "/api/opt-out-requests/" + requestID + "/approve", "", `{"targets":[{"value":"example.org","blockAddresses":false},{"value":"198.51.100.0/24"}],"note":"after a mail","confirm":true}`},
		{"POST", "/api/opt-out-requests/" + requestID + "/approve", "", `{}`},
		{"POST", "/api/opt-out-requests/" + requestID + "/reject", "", `{"note":"after a mail"}`},
		{"POST", "/api/opt-out-requests/" + requestID + "/reject", "", `{}`},
		{"DELETE", "/api/opt-out-requests/" + requestID, "", ""},
		{"DELETE", "/api/opt-out-requests", "clientBlock=2001%3Adb8%3A1%3A%3A%2F48&state=pending", ""},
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

// Path parameters are escaped as one segment, so an id can never address another route.
func TestOptOutPathsEscapeIDs(t *testing.T) {
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.EscapedPath())
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	c := newTestClient(t, srv, Credential{Kind: PrincipalUser, Token: "sk_scantor_test"})
	ctx := context.Background()
	if err := c.DeleteOptOut(ctx, "../opt-out-requests"); err != nil {
		t.Fatal(err)
	}
	if err := c.DeleteOptOutRequest(ctx, "a/b"); err != nil {
		t.Fatal(err)
	}
	want := []string{"/api/opt-outs/..%2Fopt-out-requests", "/api/opt-out-requests/a%2Fb"}
	if len(paths) != len(want) || paths[0] != want[0] || paths[1] != want[1] {
		t.Fatalf("paths = %q, want %q", paths, want)
	}
}

// The update bodies carry only the given fields; a cleared note is null and wins over a note.
func TestOptOutUpdateBodies(t *testing.T) {
	yes, note := true, "n"
	for _, c := range []struct {
		body  UpdateOptOut
		want  string
		empty bool
	}{
		{UpdateOptOut{}, `{}`, true},
		{UpdateOptOut{BlockAddresses: &yes}, `{"blockAddresses":true}`, false},
		{UpdateOptOut{Note: &note}, `{"note":"n"}`, false},
		{UpdateOptOut{ClearNote: true}, `{"note":null}`, false},
		{UpdateOptOut{Note: &note, ClearNote: true}, `{"note":null}`, false},
	} {
		b, err := json.Marshal(c.body)
		if err != nil || string(b) != c.want {
			t.Errorf("Marshal(%+v) = %s, %v; want %s", c.body, b, err, c.want)
		}
		if c.body.Empty() != c.empty {
			t.Errorf("Empty(%+v) = %v", c.body, !c.empty)
		}
	}
	rev := int64(4)
	if (UpdateDisclaimer{Revision: &rev}).Empty() != true || (UpdateDisclaimer{Enabled: &yes}).Empty() {
		t.Fatal("UpdateDisclaimer.Empty: a revision alone changes nothing")
	}
}

// The export streams the download with the Accept of its format; the import posts its entries as given and
// decodes the outcomes.
func TestOptOutExportAndImport(t *testing.T) {
	type seen struct {
		method, path, query, accept, body string
	}
	var got []seen
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got = append(got, seen{r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Get("Accept"), string(body)})
		switch r.URL.Path {
		case "/api/opt-outs/export":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = io.WriteString(w, "192.0.2.0/24\nexample.org\n")
		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"created":1,"updated":0,"unchanged":1,"items":[`+
				`{"id":"0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d","kind":"domain","value":"example.org","outcome":"created"},`+
				`{"id":"5b4a3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d","kind":"cidr","value":"192.0.2.0/24","outcome":"unchanged"}]}`)
		}
	}))
	defer srv.Close()
	c := newTestClient(t, srv, Credential{Kind: PrincipalUser, Token: "sk_scantor_test"})
	ctx := context.Background()

	for _, format := range []string{"", OptOutExportJSON, OptOutExportText} {
		body, err := c.ExportOptOuts(ctx, format)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(body)
		_ = body.Close()
		if string(data) != "192.0.2.0/24\nexample.org\n" {
			t.Fatalf("export %q: %q", format, data)
		}
	}
	no, note := false, "mail"
	result, err := c.ImportOptOuts(ctx, ImportOptOuts{OptOuts: []ImportOptOutEntry{
		{Value: " Example.org. ", BlockAddresses: &no, Note: &note},
		{Value: "192.0.2.0/24", Kind: OptOutKindCIDR},
	}, Confirm: true})
	if err != nil || result.Created != 1 || result.Unchanged != 1 || len(result.Items) != 2 || result.Items[1].Outcome != OptOutImportUnchanged {
		t.Fatalf("import: %+v %v", result, err)
	}
	if _, err := c.ImportOptOuts(ctx, ImportOptOuts{OptOuts: []ImportOptOutEntry{{Value: "AS64500"}}}); err != nil {
		t.Fatal(err)
	}

	want := []seen{
		{"GET", "/api/opt-outs/export", "", "application/json", ""},
		{"GET", "/api/opt-outs/export", "format=json", "application/json", ""},
		{"GET", "/api/opt-outs/export", "format=text", "text/plain", ""},
		{"POST", "/api/opt-outs/import", "", "application/json",
			`{"optOuts":[{"value":" Example.org. ","blockAddresses":false,"note":"mail"},{"value":"192.0.2.0/24","kind":"cidr"}],"confirm":true}`},
		{"POST", "/api/opt-outs/import", "", "application/json", `{"optOuts":[{"value":"AS64500"}]}`},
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
