package cli

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"testing"

	"github.com/lonetis/scantor/internal/api"
)

const (
	optOutsTestID        = "0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d"
	optOutsTestASNID     = "5b4a3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d"
	optOutsTestRequestID = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b"
	optOutsTestSHA       = "952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d"
)

// optOutFixture is an opt-out of kind with value; resolution is nil for ip and cidr.
func optOutFixture(id, kind, value string, resolution map[string]any) map[string]any {
	o := map[string]any{
		"id": id, "kind": kind, "value": value, "blockAddresses": true, "note": nil, "optOutRequestId": nil,
		"createdAt": "2026-10-21T09:10:00.000Z", "createdBy": disclaimerTestAdmin,
		"updatedAt": "2026-10-21T09:10:00.000Z", "updatedBy": nil, "resolution": nil,
	}
	if resolution != nil {
		o["resolution"] = resolution
	}
	return o
}

// optOutResolutionFixture is a resolution in state with the given extra fields.
func optOutResolutionFixture(state string, extra map[string]any) map[string]any {
	r := map[string]any{
		"state": state, "at": "2026-10-21T09:10:03.000Z", "addresses": nil, "prefixCount": nil, "changedAt": nil,
		"ipv4Addresses": nil, "cname": nil, "error": nil, "excluded": nil,
	}
	for k, v := range extra {
		r[k] = v
	}
	return r
}

func TestOptOutsList(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/opt-outs", 200, map[string]any{"items": []any{
		optOutFixture("a1", "ip", "192.0.2.10", nil),
		optOutFixture("a2", "ip", "2001:db8::10", nil),
		optOutFixture("a3", "cidr", "198.51.100.0/24", nil),
		optOutFixture("a4", "cidr", "2001:db8::/32", nil),
		optOutFixture("a5", "domain", "example.org", optOutResolutionFixture("resolved", map[string]any{"addresses": []string{"192.0.2.10", "2001:db8::10"}})),
		func() map[string]any {
			o := optOutFixture("a6", "domain", "cdn.example.org", optOutResolutionFixture("resolved", map[string]any{"addresses": []string{"192.0.2.11"}}))
			o["blockAddresses"] = false
			return o
		}(),
		optOutFixture("a7", "domain", "new.example.org", optOutResolutionFixture("pending", map[string]any{"at": nil})),
		optOutFixture("a8", "asn", "AS64500", optOutResolutionFixture("failed", map[string]any{"error": "asnTimeout"})),
		optOutFixture("a9", "asn", "AS64501", optOutResolutionFixture("resolved", map[string]any{"prefixCount": 1, "excluded": "tooManyAddresses"})),
		optOutFixture("a10", "asn", "AS64502", optOutResolutionFixture("failed", map[string]any{"prefixCount": 3, "error": "asnTimeout", "excluded": "tooManyPrefixes"})),
	}, "nextCursor": "next-1"})
	code, out, errOut := f.exec("opt-outs", "list", "--kind", "domain", "--search", "example", "--limit", "20", "--cursor", "c0")
	q := f.last("GET", "/api/opt-outs").Query
	if code != 0 || q.Get("kind") != "domain" || q.Get("q") != "example" || q.Get("limit") != "20" || q.Get("cursor") != "c0" {
		t.Fatalf("list: exit %d, query %v, err %q", code, q, errOut)
	}
	for _, line := range [][]string{
		{"a1", "ip", "192.0.2.10", "1", "address", "-"},
		{"a2", "ip", "2001:db8::10", "IPv6", "address", "-"},
		{"a3", "cidr", "198.51.100.0/24", "256", "addresses", "-"},
		{"a4", "cidr", "2001:db8::/32", "IPv6", "range", "-"},
		{"a6", "domain", "cdn.example.org", "DNS", "only"},
		{"a7", "domain", "new.example.org", "-", "pending"},
		{"a8", "asn", "AS64500", "-", "failed:", "asnTimeout"},
	} {
		if !regexp.MustCompile(`(?m)^` + strings.Join(quoteAll(line), `\s+`) + `\s`).MatchString(out) {
			t.Errorf("list lacks %v:\n%s", line, out)
		}
	}
	if !regexp.MustCompile(`(?m)^a5\s+domain\s+example\.org\s+2 addresses\s+resolved \d+[smhd] ago\s`).MatchString(out) ||
		!regexp.MustCompile(`(?m)^a9\s+asn\s+AS64501\s+1 prefix\s+resolved \d+[smhd] ago \(excluded: tooManyAddresses\)\s`).MatchString(out) ||
		!regexp.MustCompile(`(?m)^a10\s+asn\s+AS64502\s+3 prefixes\s+failed: asnTimeout \(excluded: tooManyPrefixes\)\s`).MatchString(out) {
		t.Errorf("resolved rows:\n%s", out)
	}
	if !strings.Contains(errOut, "--cursor next-1") {
		t.Errorf("no next-page hint: %q", errOut)
	}
	code, out, _ = f.exec("opt-outs", "list", "-o", "json")
	if page := apiDecode[api.Page[api.OptOut]](t, []byte(out)); code != 0 || len(page.Items) != 10 || *page.NextCursor != "next-1" {
		t.Fatalf("json: exit %d, out %q", code, out)
	}

	n := f.count()
	for _, args := range [][]string{{"opt-outs", "list", "--kind", "url"}, {"opt-outs", "list", "--limit", "500"}} {
		if code, _, _ := f.exec(args...); code != ExitValidation {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if f.count() != n {
		t.Fatal("invalid lists sent requests")
	}
	f.fail("GET", "/api/opt-outs", 403, "adminRequired", "admin only", nil)
	if code, _, _ := f.exec("opt-outs", "list"); code != ExitValidation {
		t.Fatalf("non-admin: exit %d", code)
	}
}

// quoteAll quotes every cell for a regular expression.
func quoteAll(cells []string) []string {
	out := make([]string, len(cells))
	for i, c := range cells {
		out[i] = regexp.QuoteMeta(c)
	}
	return out
}

func TestOptOutsGet(t *testing.T) {
	f := newAPIFake(t)
	domain := optOutFixture(optOutsTestID, "domain", "example.org", optOutResolutionFixture("resolved", map[string]any{
		"addresses": []string{"192.0.2.10", "2001:db8::10"}, "ipv4Addresses": 1, "changedAt": "2026-10-21T09:10:03.000Z",
		"cname": []string{"www.example.org", "edge.cdn.example"},
	}))
	domain["note"] = "mail from the operator"
	domain["optOutRequestId"] = optOutsTestRequestID
	f.reply("GET", "/api/opt-outs/"+optOutsTestID, 200, domain)
	code, out, _ := f.exec("opt-outs", "get", optOutsTestID)
	if code != 0 || !apiLine(out, "value", "example.org") || !apiLine(out, "covers", "2 addresses") ||
		!apiLine(out, "block addresses", "yes") || !apiLine(out, "request", optOutsTestRequestID) ||
		!apiLine(out, "resolution", "resolved") || !regexp.MustCompile(`(?m)^addresses\s+192\.0\.2\.10\n\s+2001:db8::10\n`).MatchString(out) ||
		!apiLine(out, "ipv4 addresses", "1") || !apiLine(out, "cname", "www.example.org → edge.cdn.example") ||
		!strings.Contains(out, "addresses changed") || !apiLine(out, "note", "mail from the operator") {
		t.Fatalf("get domain: exit %d, out\n%s", code, out)
	}

	prefixes := make([]string, 25)
	for i := range prefixes {
		prefixes[i] = fmt.Sprintf("198.51.%d.0/24", i)
	}
	asn := optOutFixture(optOutsTestASNID, "asn", "AS64500", optOutResolutionFixture("resolved", map[string]any{"prefixCount": 25, "prefixes": prefixes}))
	f.reply("GET", "/api/opt-outs/"+optOutsTestASNID, 200, asn)
	code, out, _ = f.exec("opt-outs", "get", optOutsTestASNID)
	if code != 0 || !apiLine(out, "prefixes", "25 prefixes") || !strings.Contains(out, "198.51.19.0/24") || strings.Contains(out, "198.51.20.0/24") ||
		!strings.Contains(out, "… and 5 more") || !apiLine(out, "addresses changed", "-") || strings.Contains(out, "block addresses") {
		t.Fatalf("get asn: exit %d, out\n%s", code, out)
	}
	code, out, _ = f.exec("opt-outs", "get", optOutsTestASNID, "-o", "json")
	if o := apiDecode[api.OptOut](t, []byte(out)); code != 0 || len(o.Resolution.Prefixes) != 25 {
		t.Fatalf("json: exit %d, out %q", code, out)
	}

	n := f.count()
	if code, _, errOut := f.exec("opt-outs", "get", "example.org"); code != ExitValidation || f.count() != n || !strings.Contains(errOut, "not an opt-out id") {
		t.Fatalf("an invalid id is a usage error without a request: exit %d, %q", code, errOut)
	}
}

func TestOptOutsCreate(t *testing.T) {
	f := newAPIFake(t)
	f.on("POST", "/api/opt-outs", func(w http.ResponseWriter, r *http.Request) {
		var body api.CreateOptOut
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch body.Target {
		case "10.0.0.1":
			apiFakeError(w, 400, "validationFailed", "the request is invalid", map[string]any{"issues": []any{map[string]any{"path": "target", "message": "private, local and other special-purpose addresses cannot be opted out"}}})
		case "AS64500":
			if !body.Confirm {
				apiFakeError(w, 422, "confirmationRequired", "the selection adds broad coverage", map[string]any{"ipv4Addresses": 0, "ipv6Prefixes": 0, "asns": 1})
				return
			}
			apiFakeJSON(w, 201, optOutFixture(optOutsTestASNID, "asn", "AS64500", optOutResolutionFixture("pending", nil)))
		case "192.0.2.10":
			apiFakeError(w, 409, "alreadyExists", "the opt-out exists already", map[string]any{"id": optOutsTestID})
		case "boom.example":
			apiFakeError(w, 500, "internal", "internal error", nil)
		default:
			apiFakeJSON(w, 201, optOutFixture(optOutsTestID, "domain", strings.ToLower(strings.TrimSuffix(body.Target, ".")), optOutResolutionFixture("pending", nil)))
		}
	})

	code, out, errOut := f.exec("opt-outs", "create", "Example.org.", "--dns-only", "--note", "mail", "--yes")
	if code != 0 || !apiLine(out, "ID", "KIND", "VALUE") || !apiLine(out, optOutsTestID, "domain", "example.org") || errOut != "" {
		t.Fatalf("create: exit %d, out %q, err %q", code, out, errOut)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs").Body, `{"target":"Example.org.","blockAddresses":false,"note":"mail","confirm":true}`)

	// One failing argument: the others are created, the failure is reported with its argument, exit 2.
	calls := len(f.calls("POST", "/api/opt-outs"))
	code, out, errOut = f.exec("opt-outs", "create", "10.0.0.1", "example.net", "192.0.2.10", "AS64500")
	if code != ExitValidation || !apiLine(out, optOutsTestID, "domain", "example.net") || strings.Contains(out, "AS64500") ||
		!strings.Contains(errOut, "Error: 10.0.0.1: the request is invalid") || !strings.Contains(errOut, "target: private, local") ||
		!strings.Contains(errOut, "192.0.2.10: the opt-out exists already; it is opt-out "+optOutsTestID) ||
		!strings.Contains(errOut, "AS64500: the selection adds broad coverage; it adds 1 AS number; re-run with --yes to confirm it") {
		t.Fatalf("partial: exit %d, out %q, err %q", code, out, errOut)
	}
	if got := len(f.calls("POST", "/api/opt-outs")) - calls; got != 4 {
		t.Fatalf("partial create sent %d requests, want 4", got)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs").Body, `{"target":"AS64500"}`)

	// A platform error wins over a validation error; JSON lists the created opt-outs.
	code, out, errOut = f.exec("opt-outs", "create", "10.0.0.1", "boom.example", "example.net", "-o", "json")
	list := apiDecode[api.List[api.OptOut]](t, []byte(out))
	if code != ExitPlatform || len(list.Items) != 1 || list.Items[0].Value != "example.net" || strings.Count(errOut, `"error"`) != 2 {
		t.Fatalf("json: exit %d, out %q, err %q", code, out, errOut)
	}
	code, out, _ = f.exec("opt-outs", "create", "10.0.0.1", "-o", "json")
	if code != ExitValidation || strings.TrimSpace(out) != "{\n  \"items\": []\n}" {
		t.Fatalf("nothing created: exit %d, out %q", code, out)
	}
	if code, out, _ := f.exec("opt-outs", "create", "AS64500", "--yes"); code != 0 || !apiLine(out, optOutsTestASNID, "asn", "AS64500") {
		t.Fatalf("--yes: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs").Body, `{"target":"AS64500","confirm":true}`)

	n := f.count()
	for _, args := range [][]string{{"opt-outs", "create"}, {"opt-outs", "create", "example.org", "--note", ""}} {
		if code, _, _ := f.exec(args...); code != ExitValidation {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if f.count() != n {
		t.Fatal("invalid creates sent requests")
	}
}

func TestOptOutsUpdateAndDelete(t *testing.T) {
	f := newAPIFake(t)
	path := "/api/opt-outs/" + optOutsTestID
	f.reply("PATCH", path, 200, optOutFixture(optOutsTestID, "domain", "example.org", optOutResolutionFixture("resolved", map[string]any{"addresses": []string{}})))
	code, out, _ := f.exec("opt-outs", "update", optOutsTestID, "--dns-only", "--clear-note")
	if code != 0 || !apiLine(out, "addresses", "none") {
		t.Fatalf("update: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("PATCH", path).Body, `{"blockAddresses":false,"note":null}`)
	if code, _, _ := f.exec("opt-outs", "update", optOutsTestID, "--block-addresses", "--note", "CDN"); code != 0 {
		t.Fatalf("update: exit %d", code)
	}
	apiJSONEqual(t, f.last("PATCH", path).Body, `{"blockAddresses":true,"note":"CDN"}`)

	n := f.count()
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"opt-outs", "update", optOutsTestID}, "nothing to change: give --block-addresses, --dns-only, --note or --clear-note"},
		{[]string{"opt-outs", "update", optOutsTestID, "--block-addresses", "--dns-only"}, "block-addresses"},
		{[]string{"opt-outs", "update", optOutsTestID, "--note", "x", "--clear-note"}, "clear-note"},
		{[]string{"opt-outs", "update", optOutsTestID, "--note", ""}, "use --clear-note"},
		{[]string{"opt-outs", "update", "nope", "--dns-only"}, "not an opt-out id"},
	} {
		if code, _, errOut := f.exec(c.args...); code != ExitValidation || !strings.Contains(errOut, c.want) {
			t.Errorf("%v: exit %d, err %q", c.args, code, errOut)
		}
	}
	if f.count() != n {
		t.Fatal("invalid updates sent requests")
	}
	f.fail("PATCH", path, 400, "validationFailed", "the request is invalid", map[string]any{"issues": []any{map[string]any{"path": "blockAddresses", "message": "only domain opt-outs have blockAddresses"}}})
	if code, _, errOut := f.exec("opt-outs", "update", optOutsTestID, "--dns-only"); code != ExitValidation || !strings.Contains(errOut, "only domain opt-outs") {
		t.Fatalf("non-domain: exit %d, err %q", code, errOut)
	}

	f.on("DELETE", path, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	f.fail("DELETE", "/api/opt-outs/"+optOutsTestASNID, 404, "notFound", "opt-out not found", nil)
	if code, out, _ := f.exec("opt-outs", "delete", optOutsTestID); code != 0 || out != "deleted opt-out "+optOutsTestID+"\n" {
		t.Fatalf("delete: exit %d, out %q", code, out)
	}
	code, out, _ = f.exec("opt-outs", "delete", optOutsTestID, "-o", "json")
	apiJSONEqual(t, []byte(out), `{"items":[{"id":"`+optOutsTestID+`","deleted":true}]}`)
	if code != 0 {
		t.Fatalf("delete json: exit %d", code)
	}
	// Several ids: one JSON document (like create), also when one fails.
	const otherID = "1d2e3f4a-5b6c-4d7e-8f90-a1b2c3d4e5f6"
	f.on("DELETE", "/api/opt-outs/"+otherID, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	code, out, _ = f.exec("opt-outs", "delete", optOutsTestID, otherID, "-o", "json")
	apiJSONEqual(t, []byte(out), `{"items":[{"id":"`+optOutsTestID+`","deleted":true},{"id":"`+otherID+`","deleted":true}]}`)
	if code != 0 {
		t.Fatalf("delete json of two ids: exit %d", code)
	}
	code, out, errOut := f.exec("opt-outs", "delete", optOutsTestASNID, optOutsTestID, "-o", "json")
	apiJSONEqual(t, []byte(out), `{"items":[{"id":"`+optOutsTestID+`","deleted":true}]}`)
	if code != ExitValidation || !strings.Contains(errOut, `"code":"notFound"`) {
		t.Fatalf("delete json with one missing: exit %d, err %q", code, errOut)
	}
	code, out, errOut = f.exec("opt-outs", "delete", optOutsTestASNID, optOutsTestID)
	if code != ExitValidation || out != "deleted opt-out "+optOutsTestID+"\n" || !strings.Contains(errOut, optOutsTestASNID+": opt-out not found") {
		t.Fatalf("delete one missing: exit %d, out %q, err %q", code, out, errOut)
	}
	n = f.count()
	if code, _, _ := f.exec("opt-outs", "delete", optOutsTestID, "example.org"); code != ExitValidation || f.count() != n {
		t.Fatalf("an invalid id deletes nothing: exit %d", code)
	}
}

func TestOptOutsCheck(t *testing.T) {
	f := newAPIFake(t)
	f.reply("POST", "/api/opt-outs/check", 200, map[string]any{
		"target": map[string]any{"kind": "ip", "value": "192.0.2.10"}, "covered": true, "blocklistRevision": 7,
		"matches": []any{
			map[string]any{"optOutId": optOutsTestASNID, "kind": "cidr", "value": "192.0.2.0/24", "via": "prefix"},
			map[string]any{"optOutId": optOutsTestID, "kind": "domain", "value": "example.org", "via": "domainAddress"},
		},
	})
	code, out, _ := f.exec("opt-outs", "check", " 192.0.2.10 ")
	if code != 0 || !strings.HasPrefix(out, "ip 192.0.2.10: covered (blocklist revision 7)\n") ||
		!apiLine(out, optOutsTestID, "domain", "example.org", "domainAddress") {
		t.Fatalf("check: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs/check").Body, `{"target":" 192.0.2.10 "}`)
	f.reply("POST", "/api/opt-outs/check", 200, map[string]any{
		"target": map[string]any{"kind": "domain", "value": "example.net"}, "covered": false, "blocklistRevision": 7, "matches": []any{},
	})
	if code, out, _ := f.exec("opt-outs", "check", "example.net"); code != 0 || out != "domain example.net: not covered (blocklist revision 7)\n" {
		t.Fatalf("not covered: exit %d, out %q", code, out)
	}
	f.fail("POST", "/api/opt-outs/check", 400, "validationFailed", "the request is invalid", map[string]any{"issues": []any{map[string]any{"path": "target", "message": "public suffixes (co.uk, github.io) cannot be opted out; enter a registered domain"}}})
	if code, _, errOut := f.exec("opt-outs", "check", "co.uk"); code != ExitValidation || !strings.Contains(errOut, "public suffixes") {
		t.Fatalf("invalid target: exit %d, err %q", code, errOut)
	}
}

// blocklistFixture is a strict, gating blocklist with an enforcing built-in node and a node that does not
// report opt-out enforcement.
func blocklistFixture() map[string]any {
	return map[string]any{
		"revision": 7, "requiredRevision": 6, "sha256": optOutsTestSHA, "enforcement": "strict", "gating": true, "empty": false,
		"counts":          map[string]any{"optOuts": 4, "v4": 2, "v6": 1, "domains": 1, "ipv4Addresses": 257, "excluded": 1},
		"pendingRequests": 1, "compiledAt": "2026-10-21T09:10:04.000Z", "refreshedAt": "2026-10-21T03:00:00.000Z",
		"error":   map[string]any{"code": "tooManyDomains", "message": "more than 10000 domains", "at": "2026-10-21T09:11:00.000Z"},
		"refresh": map[string]any{"id": "j1", "kind": "optOutRefresh", "state": "running"},
		"nodes": []any{
			map[string]any{"id": apiNodeID, "name": "builtin", "builtIn": true, "state": "online", "enforcing": true, "current": true,
				"optOut": map[string]any{"state": "applied", "revision": 7, "sha256": optOutsTestSHA, "v4": 2, "v6": 1, "domains": 1, "error": nil,
					"networks": []string{"scantor-egress", "scantor-sandbox"}, "since": "2026-10-21T09:10:06.000Z"},
				"dnsDomains": 1},
			map[string]any{"id": "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f", "name": "scan-eu-1", "builtIn": false, "state": "online", "enforcing": false,
				"current": false, "optOut": nil, "dnsDomains": nil},
			map[string]any{"id": "4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a", "name": "scan-us-1", "builtIn": false, "state": "offline", "enforcing": true,
				"current": false, "optOut": map[string]any{"state": "applied", "revision": 6, "sha256": nil, "v4": 2, "v6": 1, "domains": 1, "error": "fetchFailed",
					"networks": []string{"scantor-workers"}, "since": "2026-10-21T09:00:06.000Z"},
				"dnsDomains": 1},
		},
	}
}

func TestOptOutsBlocklist(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/opt-outs/blocklist", 200, blocklistFixture())
	code, out, _ := f.exec("opt-outs", "blocklist")
	if code != 0 || f.last("GET", "/api/opt-outs/blocklist").Query.Has("prefixes") ||
		!apiLine(out, "revision", "7") || !apiLine(out, "required revision", "6") ||
		!apiLine(out, "enforcement", "strict (placement waits for enforcing nodes)") ||
		!apiLine(out, "prefixes", "2 IPv4, 1 IPv6 (257 IPv4 addresses)") || !apiLine(out, "opt-outs", "4") ||
		!regexp.MustCompile(`(?m)^excluded\s+1 \(left out because of a cap`).MatchString(out) || !apiLine(out, "pending requests", "1") ||
		!strings.Contains(out, "tooManyDomains: more than 10000 domains") || !apiLine(out, "refresh", "job j1 (running)") ||
		!apiLine(out, "NODE", "STATE", "ENFORCING", "CURRENT", "REVISION", "IPV4", "IPV6", "DOMAINS", "ERROR") ||
		!apiLine(out, "builtin", "applied", "yes", "yes", "7", "2", "1", "1", "-") ||
		!apiLine(out, "scan-eu-1", "-", "no", "no", "-", "-", "-", "-", "not reported yet: just started, or older than opt-out enforcement (upgrade it)") ||
		!apiLine(out, "scan-us-1 (offline)", "applied", "yes", "no", "6", "2", "1", "1", "stale: fetchFailed") ||
		strings.Contains(out, "IPv4 prefixes:") {
		t.Fatalf("blocklist: exit %d, out\n%s", code, out)
	}

	withLists := blocklistFixture()
	withLists["prefixes"] = map[string]any{"v4": []string{"192.0.2.0/24", "198.51.100.7/32"}, "v6": []string{}, "domains": []string{"example.org"}}
	f.reply("GET", "/api/opt-outs/blocklist", 200, withLists)
	code, out, _ = f.exec("opt-outs", "blocklist", "--prefixes")
	if code != 0 || f.last("GET", "/api/opt-outs/blocklist").Query.Get("prefixes") != "true" ||
		!strings.Contains(out, "\nIPv4 prefixes:\n  192.0.2.0/24\n  198.51.100.7/32\n\nIPv6 prefixes:\n  none\n\nDomains:\n  example.org\n") {
		t.Fatalf("--prefixes: exit %d, out\n%s", code, out)
	}
	code, out, _ = f.exec("opt-outs", "blocklist", "-o", "json")
	b := apiDecode[api.OptOutBlocklist](t, []byte(out))
	if code != 0 || b.Nodes[1].OptOut != nil || b.Nodes[0].OptOut.State != "applied" || len(b.Prefixes.Domains) != 1 {
		t.Fatalf("json: exit %d, out %q", code, out)
	}

	empty := blocklistFixture()
	empty["requiredRevision"], empty["gating"], empty["enforcement"], empty["error"], empty["refresh"] = nil, false, "bestEffort", nil, nil
	f.reply("GET", "/api/opt-outs/blocklist", 200, empty)
	if code, out, _ := f.exec("opt-outs", "blocklist"); code != 0 || !apiLine(out, "required revision", "none") ||
		!apiLine(out, "enforcement", "bestEffort") || strings.Contains(out, "refresh ") || strings.Contains(out, "error ") {
		t.Fatalf("not gating: exit %d, out\n%s", code, out)
	}
}

func TestOptOutsRefresh(t *testing.T) {
	f := newAPIFake(t)
	f.reply("POST", "/api/opt-outs/refresh", 202, map[string]any{"job": map[string]any{"id": "j1", "kind": "optOutRefresh", "state": "queued"}})
	code, out, _ := f.exec("opt-outs", "refresh")
	if code != 0 || out != "refreshing the opt-out list (job j1, queued)\n" {
		t.Fatalf("refresh: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs/refresh").Body, `{"full":true}`)

	job := map[string]any{"id": "j1", "kind": "optOutRefresh", "subject": map[string]any{"kind": "optOut", "id": "refresh"}, "state": "succeeded",
		"progress": map[string]any{"done": 0, "total": nil}, "attempts": 1, "error": nil, "createdAt": "2026-10-21T10:00:00.000Z",
		"startedAt": "2026-10-21T10:00:01.000Z", "finishedAt": "2026-10-21T10:00:05.000Z"}
	f.reply("GET", "/api/jobs/j1", 200, job)
	code, out, errOut := f.exec("opt-outs", "refresh", "--partial", "--wait")
	if code != 0 || !apiLine(out, "state", "succeeded") || !strings.Contains(errOut, "refreshing the opt-out list (job j1); waiting") {
		t.Fatalf("--wait: exit %d, out %q, err %q", code, out, errOut)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs/refresh").Body, `{"full":false}`)
	if f.last("GET", "/api/jobs/j1").Query.Get("wait") == "" {
		t.Fatal("--wait did not long-poll the job")
	}
	job["state"], job["error"] = "failed", map[string]any{"code": "internal", "message": "boom"}
	f.reply("GET", "/api/jobs/j1", 200, job)
	if code, _, _ := f.exec("opt-outs", "refresh", "--wait"); code != ExitPlatform {
		t.Fatalf("failed refresh: exit %d", code)
	}
}

// optOutRequestFixture is a pending request with a domain, a cidr and an asn target.
func optOutRequestFixture(extra map[string]any) map[string]any {
	preview := func(fields map[string]any) map[string]any {
		p := map[string]any{"addresses": nil, "prefixCount": nil, "ipv4Addresses": nil, "cname": nil, "masterHost": nil, "error": nil, "at": "2026-10-21T09:00:05.000Z"}
		for k, v := range fields {
			p[k] = v
		}
		return p
	}
	r := map[string]any{
		"id": optOutsTestRequestID, "state": "pending",
		"targets": []any{
			map[string]any{"kind": "domain", "value": "example.org", "preview": preview(map[string]any{"addresses": []string{"192.0.2.10", "2001:db8::10"}, "ipv4Addresses": 1, "cname": []string{"edge.cdn.example"}})},
			map[string]any{"kind": "cidr", "value": "198.51.100.0/24", "preview": preview(map[string]any{"ipv4Addresses": 256, "masterHost": "scantor.example.org"})},
			map[string]any{"kind": "cidr", "value": "2001:db8::/48", "preview": preview(nil)},
			map[string]any{"kind": "asn", "value": "AS64500", "preview": nil},
			map[string]any{"kind": "asn", "value": "AS64501", "preview": preview(map[string]any{"error": "asnTimeout"})},
		},
		"name": "Jane Doe", "email": "noc@example.org", "message": "Please exclude our network.\nThanks!",
		"clientIp": "203.0.113.7", "clientNet": "203.0.113.7/32", "clientBlock": "203.0.113.0/24", "userAgent": "Mozilla/5.0 (X11; Linux x86_64)",
		"createdAt": "2026-10-21T09:00:00.000Z", "updatedAt": "2026-10-21T09:00:05.000Z", "decidedAt": nil, "decidedBy": nil,
		"note": nil, "optOutIds": []string{}, "expiresAt": nil,
	}
	for k, v := range extra {
		r[k] = v
	}
	return r
}

func TestOptOutsRequestsListAndGet(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/opt-out-requests", 200, map[string]any{"items": []any{
		optOutRequestFixture(nil),
		optOutRequestFixture(map[string]any{"id": "r2", "email": nil, "state": "rejected", "targets": []any{map[string]any{"kind": "ip", "value": "192.0.2.1", "preview": nil}}}),
		optOutRequestFixture(map[string]any{"id": "r3", "email": nil, "name": nil, "targets": []any{}}),
	}, "nextCursor": nil})
	code, out, errOut := f.exec("opt-outs", "requests", "list", "--state", "pending", "--search", "noc@", "--client-block", "2001:DB8:1:0::/48", "--limit", "10")
	q := f.last("GET", "/api/opt-out-requests").Query
	if code != 0 || q.Get("state") != "pending" || q.Get("q") != "noc@" || q.Get("clientBlock") != "2001:db8:1::/48" || q.Get("limit") != "10" {
		t.Fatalf("list: exit %d, query %v, err %q", code, q, errOut)
	}
	if !apiLine(out, "ID", "STATE", "TARGETS", "CONTACT", "CLIENT", "CREATED") ||
		!regexp.MustCompile(`(?m)^`+optOutsTestRequestID+`\s+pending\s+example\.org \+4 more\s+noc@example\.org\s+203\.0\.113\.0/24\s`).MatchString(out) ||
		!regexp.MustCompile(`(?m)^r2\s+rejected\s+192\.0\.2\.1\s+Jane Doe\s`).MatchString(out) ||
		!regexp.MustCompile(`(?m)^r3\s+pending\s+-\s+-\s`).MatchString(out) {
		t.Fatalf("list output:\n%s", out)
	}
	n := f.count()
	for _, args := range [][]string{
		{"opt-outs", "requests", "list", "--state", "open"},
		{"opt-outs", "requests", "list", "--client-block", "203.0.113.7/24"},
		{"opt-outs", "requests", "list", "--client-block", "203.0.113.0/25"},
		{"opt-outs", "requests", "list", "--client-block", "2001:db8::/64"},
		{"opt-outs", "requests", "list", "--client-block", "example.org"},
	} {
		if code, _, _ := f.exec(args...); code != ExitValidation {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if f.count() != n {
		t.Fatal("invalid lists sent requests")
	}

	path := "/api/opt-out-requests/" + optOutsTestRequestID
	f.reply("GET", path, 200, optOutRequestFixture(nil))
	code, out, _ = f.exec("opt-outs", "requests", "get", optOutsTestRequestID)
	if code != 0 || !apiLine(out, "state", "pending") || !apiLine(out, "contact", "Jane Doe <noc@example.org>") ||
		!regexp.MustCompile(`(?m)^message\s+Please exclude our network\.\n\s+Thanks!\n`).MatchString(out) ||
		!apiLine(out, "client ip", "203.0.113.7") || !apiLine(out, "client network", "203.0.113.7/32") ||
		!apiLine(out, "client block", "203.0.113.0/24") || !apiLine(out, "user agent", "Mozilla/5.0 (X11; Linux x86_64)") ||
		strings.Contains(out, "decided") || strings.Contains(out, "expires") ||
		!apiLine(out, "KIND", "VALUE", "PREVIEW") ||
		!apiLine(out, "domain", "example.org", "192.0.2.10, 2001:db8::10 (CNAME leaves the domain)") ||
		!apiLine(out, "cidr", "198.51.100.0/24", "256 addresses, covers master host scantor.example.org") ||
		!apiLine(out, "cidr", "2001:db8::/48", "IPv6 range") || !apiLine(out, "asn", "AS64500", "pending") ||
		!apiLine(out, "asn", "AS64501", "failed: asnTimeout") {
		t.Fatalf("get: exit %d, out\n%s", code, out)
	}
	decided := optOutRequestFixture(map[string]any{"state": "approved", "decidedAt": "2026-10-21T10:00:00.000Z", "decidedBy": disclaimerTestAdmin,
		"note": "verified", "optOutIds": []string{optOutsTestID, optOutsTestASNID}, "expiresAt": "2027-01-19T10:00:00.000Z"})
	f.reply("GET", path, 200, decided)
	code, out, _ = f.exec("opt-outs", "requests", "get", optOutsTestRequestID)
	if code != 0 || !strings.Contains(out, "by "+disclaimerTestAdmin) || !apiLine(out, "note", "verified") ||
		!regexp.MustCompile(`(?m)^opt-outs\s+`+optOutsTestID+`\n\s+`+optOutsTestASNID+`\n`).MatchString(out) || !strings.Contains(out, "expires") {
		t.Fatalf("get decided: exit %d, out\n%s", code, out)
	}
	n = f.count()
	if code, _, _ := f.exec("opt-outs", "requests", "get", "42"); code != ExitValidation || f.count() != n {
		t.Fatalf("an invalid id is a usage error without a request: exit %d", code)
	}
}

func TestOptOutsRequestsApproveRejectDelete(t *testing.T) {
	f := newAPIFake(t)
	path := "/api/opt-out-requests/" + optOutsTestRequestID
	approved := optOutRequestFixture(map[string]any{"state": "approved", "decidedAt": "2026-10-21T10:00:00.000Z", "decidedBy": disclaimerTestAdmin})
	f.reply("GET", path, 200, optOutRequestFixture(nil))
	f.reply("POST", path+"/approve", 200, approved)

	code, out, _ := f.exec("opt-outs", "requests", "approve", optOutsTestRequestID)
	if code != 0 || !apiLine(out, "state", "approved") || len(f.calls("GET", path)) != 0 {
		t.Fatalf("approve: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", path+"/approve").Body, `{}`)

	if code, _, _ := f.exec("opt-outs", "requests", "approve", optOutsTestRequestID, "--target", "198.51.100.0/24", "--target", "AS64500", "--note", "verified", "--yes"); code != 0 {
		t.Fatalf("approve --target: exit %d", code)
	}
	apiJSONEqual(t, f.last("POST", path+"/approve").Body, `{"targets":[{"value":"198.51.100.0/24"},{"value":"AS64500"}],"note":"verified","confirm":true}`)

	// --dns-only without --target: every other target of the request keeps its default.
	if code, _, _ := f.exec("opt-outs", "requests", "approve", optOutsTestRequestID, "--dns-only", "Example.org."); code != 0 {
		t.Fatalf("approve --dns-only: exit %d", code)
	}
	if len(f.calls("GET", path)) != 1 {
		t.Fatal("--dns-only without --target did not read the request")
	}
	apiJSONEqual(t, f.last("POST", path+"/approve").Body, `{"targets":[{"value":"198.51.100.0/24"},{"value":"2001:db8::/48"},{"value":"AS64500"},{"value":"AS64501"},{"value":"Example.org.","blockAddresses":false}]}`)
	// --dns-only with --target: exactly the selection, without a read.
	if code, _, _ := f.exec("opt-outs", "requests", "approve", optOutsTestRequestID, "--target", "example.org", "--target", "AS64500", "--dns-only", "example.org"); code != 0 {
		t.Fatalf("approve --target --dns-only: exit %d", code)
	}
	if len(f.calls("GET", path)) != 1 {
		t.Fatal("--dns-only with --target read the request")
	}
	apiJSONEqual(t, f.last("POST", path+"/approve").Body, `{"targets":[{"value":"AS64500"},{"value":"example.org","blockAddresses":false}]}`)

	f.fail("POST", path+"/approve", 422, "confirmationRequired", "the selection adds broad coverage", map[string]any{"ipv4Addresses": 131072, "ipv6Prefixes": 1, "asns": 2})
	code, _, errOut := f.exec("opt-outs", "requests", "approve", optOutsTestRequestID)
	if code != ExitValidation || !strings.Contains(errOut, "it adds 131072 IPv4 addresses, 1 IPv6 prefix shorter than /32, 2 AS numbers; re-run with --yes to confirm it") {
		t.Fatalf("confirmation: exit %d, err %q", code, errOut)
	}
	f.fail("POST", path+"/approve", 409, "invalidState", "the opt-out request is approved", map[string]any{"state": "approved", "allowed": []string{"pending"}})
	if code, _, _ := f.exec("opt-outs", "requests", "approve", optOutsTestRequestID); code != ExitValidation {
		t.Fatalf("decided: exit %d", code)
	}

	f.reply("POST", path+"/reject", 200, optOutRequestFixture(map[string]any{"state": "rejected"}))
	if code, out, _ := f.exec("opt-outs", "requests", "reject", optOutsTestRequestID, "--note", "not the owner"); code != 0 || !apiLine(out, "state", "rejected") {
		t.Fatalf("reject: exit %d, out %q", code, out)
	}
	apiJSONEqual(t, f.last("POST", path+"/reject").Body, `{"note":"not the owner"}`)
	if code, _, _ := f.exec("opt-outs", "requests", "reject", optOutsTestRequestID); code != 0 {
		t.Fatalf("reject without note: exit %d", code)
	}
	apiJSONEqual(t, f.last("POST", path+"/reject").Body, `{}`)

	f.on("DELETE", path, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	if code, out, _ := f.exec("opt-outs", "requests", "delete", optOutsTestRequestID); code != 0 || out != "deleted opt-out request "+optOutsTestRequestID+"\n" {
		t.Fatalf("delete: exit %d, out %q", code, out)
	}
	code, out, _ = f.exec("opt-outs", "requests", "delete", optOutsTestRequestID, "-o", "json")
	apiJSONEqual(t, []byte(out), `{"id":"`+optOutsTestRequestID+`","deleted":true}`)
	if code != 0 {
		t.Fatalf("delete json: exit %d", code)
	}
	f.reply("DELETE", "/api/opt-out-requests", 200, map[string]any{"deleted": 3})
	code, out, _ = f.exec("opt-outs", "requests", "delete", "--client-block", "203.0.113.0/24")
	q := f.last("DELETE", "/api/opt-out-requests").Query
	if code != 0 || out != "deleted 3 pending opt-out requests of 203.0.113.0/24\n" || q.Get("state") != "pending" || q.Get("clientBlock") != "203.0.113.0/24" {
		t.Fatalf("bulk delete: exit %d, out %q, query %v", code, out, q)
	}
	code, out, _ = f.exec("opt-outs", "requests", "delete", "--client-block", "2001:db8:1::/48", "-o", "json")
	apiJSONEqual(t, []byte(out), `{"deleted":3}`)
	if code != 0 {
		t.Fatalf("bulk delete json: exit %d", code)
	}

	n := f.count()
	for _, args := range [][]string{
		{"opt-outs", "requests", "delete"},
		{"opt-outs", "requests", "delete", optOutsTestRequestID, "--client-block", "203.0.113.0/24"},
		{"opt-outs", "requests", "delete", "--client-block", "203.0.113.0/16"},
		{"opt-outs", "requests", "delete", "nope"},
		{"opt-outs", "requests", "approve", "nope"},
		{"opt-outs", "requests", "approve", optOutsTestRequestID, "--note", ""},
		{"opt-outs", "requests", "approve", optOutsTestRequestID, "--target", " "},
		{"opt-outs", "requests", "reject", optOutsTestRequestID, "--note", ""},
	} {
		if code, _, _ := f.exec(args...); code != ExitValidation {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if f.count() != n {
		t.Fatal("invalid commands sent requests")
	}
}
