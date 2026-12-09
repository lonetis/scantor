package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lonetis/scantor/internal/api"
)

const disclaimerTestAdmin = "2d8b8b2a-5e2a-4c8a-9b2a-7f3b0d2c9e33"

// disclaimerFixture is the getDisclaimer representation of a published page with the opt-out form.
func disclaimerFixture(extra map[string]any) map[string]any {
	page := map[string]any{
		"url": "https://disclaimer.example.com", "enabled": true, "format": "markdown",
		"title":   "Research scans by Example University",
		"content": "# About these connections\n\n{{ optOutForm }}\n", "revision": 3, "published": true, "formActive": true,
		"updatedAt": "2026-10-21T09:00:00.000Z", "updatedBy": disclaimerTestAdmin,
	}
	for k, v := range extra {
		page[k] = v
	}
	return page
}

func TestDisclaimerGet(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/disclaimer", 200, disclaimerFixture(nil))
	code, out, errOut := f.exec("disclaimer", "get")
	if code != 0 || !apiLine(out, "url", "https://disclaimer.example.com") || !apiLine(out, "state", "published") ||
		!apiLine(out, "opt-out form", "active") || !apiLine(out, "format", "markdown") || !apiLine(out, "revision", "3") ||
		!strings.Contains(out, " by "+disclaimerTestAdmin) || !apiLine(out, "size", "44 B") ||
		!apiLine(out, "title", "Research scans by Example University") {
		t.Fatalf("get: exit %d, out\n%s\nerr %q", code, out, errOut)
	}

	// Raw content for a pipe, the representation unchanged with -o json.
	if code, out, _ := f.exec("disclaimer", "get", "--content"); code != 0 || out != "# About these connections\n\n{{ optOutForm }}\n" {
		t.Fatalf("--content: exit %d, out %q", code, out)
	}
	code, out, _ = f.exec("disclaimer", "get", "--content", "-o", "json")
	if page := apiDecode[api.Disclaimer](t, []byte(out)); code != 0 || page.Revision != 3 || !page.FormActive {
		t.Fatalf("json: exit %d, out %q", code, out)
	}

	// Every reason why the page is not published, and why the form is off.
	f.reply("GET", "/api/disclaimer", 200, disclaimerFixture(map[string]any{
		"url": nil, "enabled": false, "content": "  \n", "title": "", "revision": 0, "published": false, "formActive": false,
		"updatedAt": nil, "updatedBy": nil,
	}))
	code, out, _ = f.exec("disclaimer", "get")
	if code != 0 || !apiLine(out, "url", "not configured (SCANTOR_DISCLAIMER_URL is empty)") ||
		!apiLine(out, "state", "not published: SCANTOR_DISCLAIMER_URL is empty, disabled, the content is empty") ||
		!apiLine(out, "opt-out form", "inactive: the content has no {{optOutForm}}") || !apiLine(out, "updated", "-") ||
		strings.Contains(out, "title") {
		t.Fatalf("unpublished: exit %d, out\n%s", code, out)
	}
	f.reply("GET", "/api/disclaimer", 200, disclaimerFixture(map[string]any{"enabled": false, "published": false, "formActive": false}))
	if code, out, _ := f.exec("disclaimer", "get"); code != 0 || !apiLine(out, "state", "not published: disabled") ||
		!apiLine(out, "opt-out form", "inactive: the page is not published") {
		t.Fatalf("disabled: exit %d, out\n%s", code, out)
	}

	f.fail("GET", "/api/disclaimer", 403, "adminRequired", "admin only", nil)
	if code, _, _ := f.exec("disclaimer", "get"); code != ExitValidation {
		t.Fatalf("non-admin: exit %d", code)
	}
}

func TestDisclaimerSet(t *testing.T) {
	f := newAPIFake(t)
	f.reply("PATCH", "/api/disclaimer", 200, disclaimerFixture(map[string]any{"revision": 4}))
	file := filepath.Join(t.TempDir(), "page.md")
	if err := os.WriteFile(file, []byte("# Hi\n\n{{optOutForm}}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, out, errOut := f.exec("disclaimer", "set", "--content", "@"+file, "--title", "Scans", "--format", "markdown", "--enable", "--revision", "3")
	if code != 0 || !apiLine(out, "revision", "4") || errOut != "" {
		t.Fatalf("set: exit %d, out %q, err %q", code, out, errOut)
	}
	apiJSONEqual(t, f.last("PATCH", "/api/disclaimer").Body, `{"enabled":true,"format":"markdown","title":"Scans","content":"# Hi\n\n{{optOutForm}}\n","revision":3}`)

	if code, _, _ := f.execIn("<h1>Hi</h1>", "disclaimer", "set", "--content", "-", "--format", "html", "--disable"); code != 0 {
		t.Fatalf("stdin: exit %d", code)
	}
	apiJSONEqual(t, f.last("PATCH", "/api/disclaimer").Body, `{"enabled":false,"format":"html","content":"<h1>Hi</h1>"}`)
	// An empty title or content is a change (it removes them).
	if code, _, _ := f.exec("disclaimer", "set", "--title", "", "--content", ""); code != 0 {
		t.Fatalf("empty: exit %d", code)
	}
	apiJSONEqual(t, f.last("PATCH", "/api/disclaimer").Body, `{"title":"","content":""}`)

	// Local problems exit 2 without a request.
	binary := filepath.Join(t.TempDir(), "page.bin")
	if err := os.WriteFile(binary, []byte{0xff, 0xfe, 'x'}, 0o600); err != nil {
		t.Fatal(err)
	}
	large := filepath.Join(t.TempDir(), "large.md")
	if err := os.WriteFile(large, []byte(strings.Repeat("x", disclaimerContentMaxBytes+1)), 0o600); err != nil {
		t.Fatal(err)
	}
	n := f.count()
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"disclaimer", "set"}, "nothing to change: give --enable, --disable, --format, --title or --content"},
		{[]string{"disclaimer", "set", "--revision", "3"}, "nothing to change"},
		{[]string{"disclaimer", "set", "--enable", "--disable"}, "enable"},
		{[]string{"disclaimer", "set", "--format", "pdf"}, "--format must be markdown or html"},
		{[]string{"disclaimer", "set", "--enable", "--revision", "-1"}, "--revision must not be negative"},
		{[]string{"disclaimer", "set", "--content", "@" + binary}, "not valid UTF-8"},
		{[]string{"disclaimer", "set", "--content", "@" + large}, "at most 128 KiB"},
		{[]string{"disclaimer", "set", "--content", "@" + filepath.Join(t.TempDir(), "missing.md")}, "missing.md"},
	} {
		code, _, errOut := f.exec(c.args...)
		if code != ExitValidation || !strings.Contains(errOut, c.want) {
			t.Errorf("%v: exit %d, err %q", c.args, code, errOut)
		}
	}
	if f.count() != n {
		t.Fatalf("invalid sets sent %d requests", f.count()-n)
	}

	// An enabled page without the placeholder warns that the opt-out form is off.
	f.reply("PATCH", "/api/disclaimer", 200, disclaimerFixture(map[string]any{"content": "# Hi\n", "formActive": false}))
	if code, _, errOut := f.exec("disclaimer", "set", "--content", "# Hi\n"); code != 0 || !strings.Contains(errOut, "warning: the page has no {{optOutForm}}: the opt-out form is off") {
		t.Fatalf("warning: exit %d, err %q", code, errOut)
	}
	// Not published for another reason: no warning about the placeholder.
	f.reply("PATCH", "/api/disclaimer", 200, disclaimerFixture(map[string]any{"url": nil, "published": false, "formActive": false}))
	if code, _, errOut := f.exec("disclaimer", "set", "--enable"); code != 0 || strings.Contains(errOut, "warning") {
		t.Fatalf("no URL: exit %d, err %q", code, errOut)
	}

	f.fail("PATCH", "/api/disclaimer", 409, "invalidState", "the disclaimer page changed in the meantime", map[string]any{"revision": 5})
	if code, _, errOut := f.exec("disclaimer", "set", "--enable", "--revision", "3"); code != ExitValidation || !strings.Contains(errOut, "the page is at revision 5 now") {
		t.Fatalf("conflict: exit %d, err %q", code, errOut)
	}
	code, out, errOut = f.exec("disclaimer", "set", "--enable", "-o", "json")
	if code != ExitValidation || out != "" || !strings.Contains(errOut, `"code":"invalidState"`) {
		t.Fatalf("conflict json: exit %d, out %q, err %q", code, out, errOut)
	}
}

func TestDisclaimerPreview(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/disclaimer", 200, disclaimerFixture(nil))
	f.reply("POST", "/api/disclaimer/preview", 200, map[string]any{"html": "<!doctype html>\n<p>\x1b[31mHi</p>\n"})

	// Everything given: no read of the saved page; the HTML goes to stdout as it is.
	code, out, errOut := f.exec("disclaimer", "preview", "--format", "html", "--title", "", "--content", "<p>Hi</p>")
	if code != 0 || out != "<!doctype html>\n<p>\x1b[31mHi</p>\n" || len(f.calls("GET", "/api/disclaimer")) != 0 {
		t.Fatalf("preview: exit %d, out %q, err %q", code, out, errOut)
	}
	apiJSONEqual(t, f.last("POST", "/api/disclaimer/preview").Body, `{"format":"html","title":"","content":"<p>Hi</p>"}`)

	// The parts not given come from the saved page.
	if code, _, _ := f.exec("disclaimer", "preview", "--content", "# New"); code != 0 {
		t.Fatalf("defaults: exit %d", code)
	}
	apiJSONEqual(t, f.last("POST", "/api/disclaimer/preview").Body, `{"format":"markdown","title":"Research scans by Example University","content":"# New"}`)
	if code, _, _ := f.exec("disclaimer", "preview"); code != 0 {
		t.Fatalf("saved page: exit %d", code)
	}
	apiJSONEqual(t, f.last("POST", "/api/disclaimer/preview").Body, `{"format":"markdown","title":"Research scans by Example University","content":"# About these connections\n\n{{ optOutForm }}\n"}`)

	target := filepath.Join(t.TempDir(), "preview.html")
	code, out, errOut = f.exec("disclaimer", "preview", "--out", target)
	written, err := os.ReadFile(target)
	if code != 0 || out != "" || !strings.Contains(errOut, "wrote "+target) || err != nil || string(written) != "<!doctype html>\n<p>\x1b[31mHi</p>\n" {
		t.Fatalf("--out: exit %d, out %q, err %q, file %q (%v)", code, out, errOut, written, err)
	}
	code, out, _ = f.exec("disclaimer", "preview", "-o", "json")
	if p := apiDecode[api.DisclaimerPreview](t, []byte(out)); code != 0 || !strings.HasPrefix(p.HTML, "<!doctype html>") {
		t.Fatalf("json: exit %d, out %q", code, out)
	}

	n := f.count()
	if code, _, _ := f.exec("disclaimer", "preview", "--format", "text"); code != ExitValidation || f.count() != n {
		t.Fatalf("invalid format: exit %d", code)
	}
}
