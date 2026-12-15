package cli

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/lonetis/scantor/internal/api"
)

const optOutsTestExport = `{
  "format": "scantor-opt-outs",
  "version": 1,
  "exportedAt": "2026-10-22T07:30:00.000Z",
  "count": 2,
  "optOuts": [
    {
      "kind": "cidr",
      "value": "192.0.2.0/24",
      "blockAddresses": true,
      "note": null,
      "createdAt": "2026-10-21T09:10:00.000Z",
      "updatedAt": "2026-10-21T09:10:00.000Z"
    },
    {
      "kind": "domain",
      "value": "example.org",
      "blockAddresses": false,
      "note": "mail of the NOC",
      "createdAt": "2026-10-21T09:10:00.000Z",
      "updatedAt": "2026-10-21T09:10:00.000Z"
    }
  ]
}
`

func TestOptOutsExport(t *testing.T) {
	f := newAPIFake(t)
	f.on("GET", "/api/opt-outs/export", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("format") == "text" {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = w.Write([]byte("192.0.2.0/24\nexample.org\n"))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(optOutsTestExport))
	})

	code, out, errOut := f.exec("opt-outs", "export")
	if req := f.last("GET", "/api/opt-outs/export"); code != 0 || out != optOutsTestExport || errOut != "" ||
		req.Query.Get("format") != "json" || req.Header.Get("Accept") != "application/json" {
		t.Fatalf("export: exit %d, out %q, err %q", code, out, errOut)
	}
	code, out, _ = f.exec("opt-outs", "export", "--format", "text")
	if req := f.last("GET", "/api/opt-outs/export"); code != 0 || out != "192.0.2.0/24\nexample.org\n" ||
		req.Query.Get("format") != "text" || req.Header.Get("Accept") != "text/plain" {
		t.Fatalf("export text: exit %d, out %q", code, out)
	}

	path := filepath.Join(t.TempDir(), "opt-outs.json")
	code, out, _ = f.exec("opt-outs", "export", "-f", path)
	data, _ := os.ReadFile(path)
	if code != 0 || string(data) != optOutsTestExport || !strings.HasPrefix(out, "saved "+path+" (") {
		t.Fatalf("export to a file: exit %d, out %q, file %q", code, out, data)
	}
	code, out, _ = f.exec("opt-outs", "export", "-f", path, "--force", "-o", "json")
	if saved := apiDecode[apiSavedFile](t, []byte(out)); code != 0 || saved.Path != path || saved.Bytes != int64(len(optOutsTestExport)) {
		t.Fatalf("export json: exit %d, out %q", code, out)
	}

	n := f.count()
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"opt-outs", "export", "--format", "csv"}, "--format must be json or text"},
		{[]string{"opt-outs", "export", "-f", path}, "already exists"},
	} {
		if code, _, errOut := f.exec(c.args...); code != ExitValidation || !strings.Contains(errOut, c.want) {
			t.Errorf("%v: exit %d, err %q", c.args, code, errOut)
		}
	}
	if f.count() != n {
		t.Fatal("refused exports sent requests")
	}
	f.fail("GET", "/api/opt-outs/export", 403, "adminRequired", "admin only", nil)
	if code, _, _ := f.exec("opt-outs", "export"); code != ExitValidation {
		t.Fatalf("non-admin: exit %d", code)
	}
}

// optOutsImportResult is an import result with one created and one unchanged target.
func optOutsImportResult() map[string]any {
	return map[string]any{"created": 1, "updated": 0, "unchanged": 1, "items": []any{
		map[string]any{"id": optOutsTestID, "kind": "cidr", "value": "192.0.2.0/24", "outcome": "created"},
		map[string]any{"id": optOutsTestASNID, "kind": "domain", "value": "example.org", "outcome": "unchanged"},
	}}
}

func TestOptOutsImport(t *testing.T) {
	f := newAPIFake(t)
	f.reply("POST", "/api/opt-outs/import", 200, optOutsImportResult())
	dir := t.TempDir()
	write := func(name, content string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}

	// An export file: its entries as they are, without the timestamps.
	code, out, errOut := f.exec("opt-outs", "import", write("export.json", optOutsTestExport))
	if code != 0 || out != "created 1, updated 0, unchanged 1\n" || errOut != "" {
		t.Fatalf("import export file: exit %d, out %q, err %q", code, out, errOut)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs/import").Body,
		`{"optOuts":[{"value":"192.0.2.0/24","kind":"cidr","blockAddresses":true},`+
			`{"value":"example.org","kind":"domain","blockAddresses":false,"note":"mail of the NOC"}]}`)

	// Text from stdin: one target per line, comments and blank lines skipped, the flags for every line.
	code, _, _ = f.execIn("\uFEFF# from the NOC\r\nExample.org.\r\n\r\n  198.51.100.0/24  \n#AS64500\nAS64501\n",
		"opt-outs", "import", "-", "--block-addresses=false", "--note", "mail", "--yes")
	if code != 0 {
		t.Fatalf("import text: exit %d", code)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs/import").Body,
		`{"optOuts":[{"value":"Example.org.","blockAddresses":false,"note":"mail"},`+
			`{"value":"198.51.100.0/24","blockAddresses":false,"note":"mail"},`+
			`{"value":"AS64501","blockAddresses":false,"note":"mail"}],"confirm":true}`)

	// A JSON array: the flags apply to its plain targets only; --format text reads JSON-looking lines as targets.
	if code, _, _ := f.exec("opt-outs", "import", write("list.json", `["example.net", {"value": "example.com", "note": null}]`), "--note", "n"); code != 0 {
		t.Fatalf("import array: exit %d", code)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs/import").Body, `{"optOuts":[{"value":"example.net","note":"n"},{"value":"example.com"}]}`)
	if code, _, _ := f.exec("opt-outs", "import", write("odd.txt", "[example.net]\n"), "--format", "text"); code != 0 {
		t.Fatalf("import --format text: exit %d", code)
	}
	apiJSONEqual(t, f.last("POST", "/api/opt-outs/import").Body, `{"optOuts":[{"value":"[example.net]"}]}`)

	code, out, _ = f.exec("opt-outs", "import", write("one.txt", "192.0.2.0/24\n"), "-o", "json")
	if result := apiDecode[api.OptOutImportResult](t, []byte(out)); code != 0 || len(result.Items) != 2 || result.Items[0].Outcome != api.OptOutImportCreated {
		t.Fatalf("json: exit %d, out %q", code, out)
	}

	n := f.count()
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"opt-outs", "import", write("a.txt", "example.org\n"), "--format", "csv"}, "--format must be auto, json or text"},
		{[]string{"opt-outs", "import", write("empty.txt", "# nothing\n\n")}, "holds no targets"},
		{[]string{"opt-outs", "import", write("bad.json", `{"optOuts": [`)}, "is not valid JSON"},
		{[]string{"opt-outs", "import", write("other.json", `{"format": "other", "optOuts": []}`)}, `is not an opt-out export (format "other")`},
		{[]string{"opt-outs", "import", write("v2.json", `{"format": "scantor-opt-outs", "version": 2, "optOuts": []}`)}, "version 2"},
		{[]string{"opt-outs", "import", write("none.json", `{"format": "scantor-opt-outs", "version": 1}`)}, "has no optOuts list"},
		{[]string{"opt-outs", "import", write("typo.json", `[{"value": "example.org", "blockAdresses": false}]`)}, `optOuts.0: json: unknown field "blockAdresses"`},
		// null is refused as the orchestrator and the dashboard refuse it, never read as an absent field
		{[]string{"opt-outs", "import", write("null-block.json", `["example.net", {"value": "example.org", "blockAddresses": null}]`)}, "optOuts.1: blockAddresses must not be null"},
		{[]string{"opt-outs", "import", write("null-kind.json", `[{"value": "example.org", "kind": null}]`)}, "optOuts.0: kind must not be null"},
		{[]string{"opt-outs", "import", write("empty-kind.json", `[{"value": "example.org", "kind": ""}]`)}, "optOuts.0: kind must not be empty"},
		{[]string{"opt-outs", "import", write("null-value.json", `[{"value": null}]`)}, "optOuts.0: value must be a string"},
		{[]string{"opt-outs", "import", write("no-value.json", `{"optOuts": [{"note": "n"}]}`)}, "optOuts.0: value must be a string"},
		{[]string{"opt-outs", "import", write("null.json", `["example.org", null]`)}, "optOuts.1: must be a target or an object with its value"},
		{[]string{"opt-outs", "import", write("entries.json", optOutsTestExport), "--block-addresses=false"}, "apply to plain targets"},
		{[]string{"opt-outs", "import", write("b.txt", "example.org\n"), "--note", ""}, "--note must not be empty"},
		{[]string{"opt-outs", "import", filepath.Join(dir, "missing.txt")}, "missing.txt"},
		{[]string{"opt-outs", "import"}, "accepts 1 arg"},
	} {
		if code, _, errOut := f.exec(c.args...); code != ExitValidation || !strings.Contains(errOut, c.want) {
			t.Errorf("%v: exit %d, err %q", c.args, code, errOut)
		}
	}
	if f.count() != n {
		t.Fatal("refused imports sent requests")
	}
}

func TestOptOutsImportRefusals(t *testing.T) {
	f := newAPIFake(t)
	dir := t.TempDir()
	text := filepath.Join(dir, "targets.txt")
	if err := os.WriteFile(text, []byte("# list\nexample.org\n\n10.0.0.1\nAS64500\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Issues of text input name the lines; a capped list says how many there were.
	f.fail("POST", "/api/opt-outs/import", 400, "validationFailed", "request validation failed", map[string]any{
		"issues": []any{
			map[string]any{"path": "optOuts.1.value", "message": "private, local and other special-purpose addresses cannot be opted out"},
			map[string]any{"path": "optOuts.2.note", "message": "Too big"},
			map[string]any{"path": "optOuts", "message": "Too big: expected array to have <=10000 items"},
		},
		"issueCount": 150,
	})
	code, _, errOut := f.exec("opt-outs", "import", text)
	if code != ExitValidation || !strings.Contains(errOut, "Error: request validation failed; the first 3 of 150 issues\n") ||
		!strings.Contains(errOut, "  line 4: private, local") || !strings.Contains(errOut, "  line 5 note: Too big") ||
		!strings.Contains(errOut, "  optOuts: Too big") {
		t.Fatalf("issues of text: exit %d, err %q", code, errOut)
	}
	// JSON entries keep the paths of the server, which index the file's entries.
	entries := filepath.Join(dir, "entries.json")
	if err := os.WriteFile(entries, []byte(`["example.org", "10.0.0.1"]`), 0o600); err != nil {
		t.Fatal(err)
	}
	code, _, errOut = f.exec("opt-outs", "import", entries, "-o", "json")
	if code != ExitValidation || !strings.Contains(errOut, `"path":"optOuts.1.value"`) || !strings.Contains(errOut, `"issueCount":150`) {
		t.Fatalf("issues of JSON: exit %d, err %q", code, errOut)
	}

	f.fail("POST", "/api/opt-outs/import", 422, "confirmationRequired", "the selection adds broad coverage", map[string]any{"ipv4Addresses": 0, "ipv6Prefixes": 0, "asns": 1})
	code, _, errOut = f.exec("opt-outs", "import", text)
	if code != ExitValidation || !strings.Contains(errOut, "the selection adds broad coverage; it adds 1 AS number; re-run with --yes to confirm it") {
		t.Fatalf("confirmation: exit %d, err %q", code, errOut)
	}
	f.fail("POST", "/api/opt-outs/import", 413, "payloadTooLarge", "request body exceeds 16777216 bytes", map[string]any{"limit": 16777216})
	if code, _, errOut = f.exec("opt-outs", "import", text); code != ExitValidation || !strings.Contains(errOut, "; split the file") {
		t.Fatalf("too large: exit %d, err %q", code, errOut)
	}
}

// optOutsPartsInput is a file of 20001 targets, sent in three parts: d0 … d9999 (lines 2 to 10001 after a
// comment), d0 again and e1 … e9999, then f0.
func optOutsPartsInput() (text string, values []string) {
	values = make([]string, 0, 2*api.OptOutImportMaxEntries+1)
	for i := range api.OptOutImportMaxEntries {
		values = append(values, fmt.Sprintf("d%d.example", i))
	}
	values = append(values, "d0.example")
	for i := 1; i < api.OptOutImportMaxEntries; i++ {
		values = append(values, fmt.Sprintf("e%d.example", i))
	}
	values = append(values, "f0.example")
	return "# parts\n" + strings.Join(values, "\n") + "\n", values
}

// optOutsPartsServer answers every import like the orchestrator would for new targets: created the first time a
// value is sent, unchanged after that. fail, when set, refuses the call with that number (1 = the first).
func optOutsPartsServer(t *testing.T, f *apiFake, fail func(w http.ResponseWriter, call int) bool) {
	var mu sync.Mutex
	seen := map[string]bool{}
	call := 0
	f.on("POST", "/api/opt-outs/import", func(w http.ResponseWriter, r *http.Request) {
		var body api.ImportOptOuts
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("import body: %v", err)
		}
		mu.Lock()
		defer mu.Unlock()
		call++
		if fail != nil && fail(w, call) {
			return
		}
		result := api.OptOutImportResult{Items: []api.OptOutImportItem{}}
		for _, entry := range body.OptOuts {
			outcome := api.OptOutImportCreated
			if seen[entry.Value] {
				outcome = api.OptOutImportUnchanged
				result.Unchanged++
			} else {
				result.Created++
			}
			seen[entry.Value] = true
			result.Items = append(result.Items, api.OptOutImportItem{ID: "id-" + entry.Value, Kind: api.OptOutKindDomain, Value: entry.Value, Outcome: outcome})
		}
		apiFakeJSON(w, http.StatusOK, result)
	})
}

func TestOptOutsImportParts(t *testing.T) {
	text, values := optOutsPartsInput()
	path := filepath.Join(t.TempDir(), "targets.txt")
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}

	// One part after another, each with --yes; the result is that of one import of every entry.
	f := newAPIFake(t)
	optOutsPartsServer(t, f, nil)
	code, out, errOut := f.exec("opt-outs", "import", path, "--yes", "-o", "json")
	calls := f.calls("POST", "/api/opt-outs/import")
	if code != 0 || len(calls) != 3 {
		t.Fatalf("parts: exit %d, %d calls, err %q", code, len(calls), errOut)
	}
	for i, want := range []int{10000, 10000, 1} {
		body := apiDecode[api.ImportOptOuts](t, calls[i].Body)
		if len(body.OptOuts) != want || !body.Confirm || body.OptOuts[0].Value != values[i*api.OptOutImportMaxEntries] {
			t.Errorf("part %d: %d entries, confirm %v", i+1, len(body.OptOuts), body.Confirm)
		}
	}
	result := apiDecode[api.OptOutImportResult](t, []byte(out))
	if result.Created != 20000 || result.Updated != 0 || result.Unchanged != 0 || len(result.Items) != 20000 ||
		result.Items[0] != (api.OptOutImportItem{ID: "id-d0.example", Kind: api.OptOutKindDomain, Value: "d0.example", Outcome: api.OptOutImportCreated}) ||
		result.Items[10000].Value != "e1.example" || result.Items[19999].Value != "f0.example" {
		t.Fatalf("merged result: %d created, %d unchanged, %d items", result.Created, result.Unchanged, len(result.Items))
	}
	for _, line := range []string{
		"imported entries 1 to 10000 (part 1 of 3): created 10000, updated 0, unchanged 0\n",
		"imported entries 10001 to 20000 (part 2 of 3): created 9999, updated 0, unchanged 1\n",
		"imported entries 20001 to 20001 (part 3 of 3): created 1, updated 0, unchanged 0\n",
	} {
		if !strings.Contains(errOut, line) {
			t.Errorf("progress %q missing in %q", line, errOut)
		}
	}

	// A refused second part names its entries, the lines of its issues and that the first part was added.
	refuseSecond := func() *apiFake {
		f := newAPIFake(t)
		optOutsPartsServer(t, f, func(w http.ResponseWriter, call int) bool {
			if call != 2 {
				return false
			}
			apiFakeError(w, 400, "validationFailed", "request validation failed", map[string]any{
				"issues":     []any{map[string]any{"path": "optOuts.5.value", "message": "covers a host of this master (scantor.example.com)"}},
				"issueCount": 1,
			})
			return true
		})
		return f
	}
	f = refuseSecond()
	code, _, errOut = f.exec("opt-outs", "import", path)
	if code != ExitValidation || len(f.calls("POST", "/api/opt-outs/import")) != 2 ||
		!strings.Contains(errOut, "imported entries 1 to 10000 (part 1 of 3)") ||
		!strings.Contains(errOut, "Error: entries 10001 to 20000 (part 2 of 3): request validation failed; the parts before it were "+
			"imported, and importing the file again leaves them unchanged\n") ||
		!strings.Contains(errOut, "  line 10007: covers a host of this master") {
		t.Fatalf("refused part of text: exit %d, err %q", code, errOut)
	}
	// JSON entries are named by their index in the file.
	entries, err := json.Marshal(values)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, entries, 0o600); err != nil {
		t.Fatal(err)
	}
	f = refuseSecond()
	if code, _, errOut = f.exec("opt-outs", "import", path); code != ExitValidation || !strings.Contains(errOut, "  optOuts.10005.value: covers a host") {
		t.Fatalf("refused part of JSON: exit %d, err %q", code, errOut)
	}

	// A first part that needs a confirmation adds nothing.
	f = newAPIFake(t)
	optOutsPartsServer(t, f, func(w http.ResponseWriter, _ int) bool {
		apiFakeError(w, 422, "confirmationRequired", "the selection adds broad coverage", map[string]any{"ipv4Addresses": 0, "ipv6Prefixes": 0, "asns": 1})
		return true
	})
	code, _, errOut = f.exec("opt-outs", "import", path)
	if code != ExitValidation || len(f.calls("POST", "/api/opt-outs/import")) != 1 || strings.Contains(errOut, "imported entries") ||
		!strings.Contains(errOut, "Error: entries 1 to 10000 (part 1 of 3): the selection adds broad coverage; it adds 1 AS number; re-run with --yes to confirm it\n") {
		t.Fatalf("confirmation of the first part: exit %d, err %q", code, errOut)
	}
}

func TestOptOutsImportMerge(t *testing.T) {
	item := func(id, outcome string) api.OptOutImportItem {
		return api.OptOutImportItem{ID: id, Kind: api.OptOutKindDomain, Value: id + ".example", Outcome: outcome}
	}
	total := &api.OptOutImportResult{Items: []api.OptOutImportItem{}}
	positions := map[string]int{}
	optOutsImportMerge(total, &api.OptOutImportResult{Items: []api.OptOutImportItem{
		item("a", api.OptOutImportCreated), item("b", api.OptOutImportUnchanged), item("c", api.OptOutImportUpdated),
	}}, positions)
	optOutsImportMerge(total, &api.OptOutImportResult{Items: []api.OptOutImportItem{
		item("c", api.OptOutImportUnchanged), item("a", api.OptOutImportUpdated), item("d", api.OptOutImportUnchanged), item("b", api.OptOutImportUpdated),
	}}, positions)
	want := []api.OptOutImportItem{
		item("a", api.OptOutImportCreated), item("b", api.OptOutImportUpdated), item("c", api.OptOutImportUpdated), item("d", api.OptOutImportUnchanged),
	}
	if !reflect.DeepEqual(total.Items, want) || total.Created != 1 || total.Updated != 2 || total.Unchanged != 1 {
		t.Fatalf("merged: %+v", total)
	}
}
