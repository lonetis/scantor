package exporttables

import (
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"

	"github.com/parquet-go/parquet-go"
)

// leafValues returns, per row, the values of the leaf column at path.
func leafValues(t testing.TB, data []byte, path ...string) [][]parquet.Value {
	t.Helper()
	f := openParquet(t, data)
	leaf, ok := f.Schema().Lookup(path...)
	if !ok {
		t.Fatalf("no column %v", path)
	}
	var out [][]parquet.Value
	buf := make([]parquet.Row, 16)
	for _, rg := range f.RowGroups() {
		rows := rg.Rows()
		for {
			n, err := rows.ReadRows(buf)
			for _, row := range buf[:n] {
				var vs []parquet.Value
				for _, v := range row {
					if v.Column() == leaf.ColumnIndex {
						vs = append(vs, v.Clone())
					}
				}
				out = append(out, vs)
			}
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				t.Fatal(err)
			}
		}
		_ = rows.Close()
	}
	return out
}

// texts returns the first value of each row of a leaf column as text, "NULL" for null.
func texts(t testing.TB, data []byte, path ...string) []string {
	t.Helper()
	var out []string
	for _, vs := range leafValues(t, data, path...) {
		switch {
		case len(vs) == 0:
			out = append(out, "<none>")
		case vs[0].IsNull():
			out = append(out, "NULL")
		default:
			out = append(out, vs[0].String())
		}
	}
	return out
}

const typedResultSchema = `{"type":"object","properties":{
	"item":{"type":"string"},"length":{"type":"integer"},"score":{"type":"number"},"ok":{"type":"boolean"},
	"kind":{"enum":["a","b"]},"tags":{"type":"array","items":{"type":"string"}},
	"headers":{"type":"object","additionalProperties":{"type":"integer"}},
	"details":{"type":"object","additionalProperties":{}},
	"auth":{"type":"object","properties":{"password":{"type":"integer"},"user":{"type":"string"}}}}}`

// TestConformance writes typed values that fit and values that do not: a nonconforming value keeps its fitting
// leaves typed and its whole text in the overflow column; JSON nodes keep the raw text of the input.
func TestConformance(t *testing.T) {
	h := testHeader(t, "", typedResultSchema, nil, []string{"/auth/password"}, testLimits())
	results := []string{
		// 0: conforms; null and absent leaves are null; JSON keeps key order and number text.
		`{"item":"a\"b\u00e9","length":1.0,"score":7,"ok":true,"kind":"b","tags":["x","y"],"headers":{"h1":1,"h2":2},"details":{"b":1,"a":[1.50,"x"]},"auth":{"password":"***","user":null}}`,
		// 1: spec example 4: length is a string and an unknown key → typed with length null, whole value in resultJson.
		`{"item":"x","length":"12","extra":1}`,
		// 2: a fraction in an integer column, an object where a list belongs, a map value of another type.
		`{"length":1.5,"tags":{"a":1},"headers":{"h":"x"},"ok":true}`,
		// 3: the root is not an object.
		`"just text"`,
		// 4: empty containers and an integer written with an exponent.
		`{"tags":[],"headers":{},"length":1e3,"score":9223372036854775808}`,
		// 5: integers beyond int64 do not fit INT64.
		`{"length":9223372036854775808}`,
		// 6: null result.
		`null`,
	}
	var lines []string
	for i, r := range results {
		line := analysisRow(i, nil, nil, func(m map[string]any) { m["config"] = map[string]any{"q": i} })
		lines = append(lines, strings.Replace(line, `"config":`, `"result":`+r+`,"config":`, 1))
	}
	lines = append(lines, analysisRow(len(results), nil, nil, nil)) // 7: absent result
	w := writeLines(t, h, lines...)
	if w.err != nil {
		t.Fatal(w.err)
	}
	if w.res.Nonconforming != (Nonconforming{Config: 0, Result: 4}) {
		t.Fatalf("nonconforming %+v", w.res.Nonconforming)
	}
	if w.res.Columns.Config.Mode != ModeJSON || w.res.Columns.Result.Mode != ModeTyped ||
		!reflect.DeepEqual(w.res.Columns.Result.JSONPaths, []string{"/details"}) {
		t.Fatalf("columns %+v", w.res.Columns)
	}
	check := func(path string, want ...string) {
		t.Helper()
		if got := texts(t, w.analyses, strings.Split(path, ".")...); !reflect.DeepEqual(got, want) {
			t.Errorf("%s:\n got %q\nwant %q", path, got, want)
		}
	}
	check("result.item", `a"bé`, "x", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL")
	check("result.length", "1", "NULL", "NULL", "NULL", "1000", "NULL", "NULL", "NULL")
	check("result.score", "7", "NULL", "NULL", "NULL", "9.223372036854776e+18", "NULL", "NULL", "NULL")
	check("result.ok", "true", "NULL", "true", "NULL", "NULL", "NULL", "NULL", "NULL")
	check("result.kind", "b", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL")
	check("result.details", `{"b":1,"a":[1.50,"x"]}`, "NULL", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL")
	check("result.auth.password", "***", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL")
	check("result.auth.user", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL")
	check("resultJson", "NULL", `{"item":"x","length":"12","extra":1}`, `{"length":1.5,"tags":{"a":1},"headers":{"h":"x"},"ok":true}`,
		`"just text"`, "NULL", `{"length":9223372036854775808}`, "NULL", "NULL")
	check("config", `{"q":0}`, `{"q":1}`, `{"q":2}`, `{"q":3}`, `{"q":4}`, `{"q":5}`, `{"q":6}`, "NULL")

	// Lists and maps: present, empty and null are three different things.
	rows := readMaps(t, w.analyses)
	result := func(i int) map[string]any {
		r, _ := rows[i]["result"].(map[string]any)
		return r
	}
	if tags := result(0)["tags"]; !reflect.DeepEqual(tags, []any{"x", "y"}) {
		t.Errorf("tags %#v", tags)
	}
	if tags := result(4)["tags"]; tags == nil || reflect.ValueOf(tags).Len() != 0 {
		t.Errorf("empty tags %#v", tags)
	}
	if tags := result(1)["tags"]; tags != nil {
		t.Errorf("absent tags %#v", tags)
	}
	if result(6) != nil || result(7) != nil {
		t.Errorf("null and absent results: %v %v", result(6), result(7))
	}
	check("result.headers.key_value.key", "h1", "NULL", "h", "NULL", "NULL", "NULL", "NULL", "NULL")
	check("result.headers.key_value.value", "1", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL", "NULL")
}

// TestEnvelope checks the envelope columns: typed timestamps, the error struct, attempts and files, null and absent
// optional fields, unknown keys ignored, and the files rows with listed and unlisted files.
func TestEnvelope(t *testing.T) {
	h := testHeader(t, "", "", nil, nil, testLimits())
	lines := []string{
		analysisRow(3, map[string]any{"a": 1}, map[string]any{"r": true}, func(r map[string]any) {
			r["userId"] = "ignored"
			r["future"] = map[string]any{"x": []any{1}}
			r["error"] = map[string]any{"type": "taskError", "message": "boom", "retryable": true, "phase": "run", "attempt": 2,
				"details": map[string]any{"k": "v"}, "at": "2026-12-17T10:00:01.123Z", "code": "ignored"}
			r["files"] = []any{
				map[string]any{"id": fileID(3, 0), "name": "a b.txt", "size": 5, "sha256": "zz", "contentType": "text/plain", "path": "files/3/" + fileID(3, 0) + "/a_b.txt"},
				map[string]any{"id": "FORGED", "name": "../x", "size": 1, "sha256": "", "contentType": "x/y", "path": nil},
				map[string]any{"id": fileID(3, 2), "name": "c", "size": 0, "sha256": "", "contentType": "x/y"},
			}
		}),
		analysisRow(4, nil, nil, func(r map[string]any) {
			delete(r, "attempts")
			delete(r, "files")
			delete(r, "logTail")
			r["timings"] = map[string]any{"scheduledAt": nil, "startedAt": nil, "finishedAt": nil, "durationMs": nil}
		}),
	}
	w := writeLines(t, h, lines...)
	if w.err != nil {
		t.Fatal(w.err)
	}
	if w.res.Rows != 2 || w.res.Files != 3 {
		t.Fatalf("%+v", w.res)
	}
	check := func(data []byte, path string, want ...string) {
		t.Helper()
		if got := texts(t, data, strings.Split(path, ".")...); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %q, want %q", path, got, want)
		}
	}
	check(w.analyses, "seq", "3", "4")
	check(w.analyses, "error.at", "1797501601123", "NULL")
	check(w.analyses, "error.details", `{"k":"v"}`, "NULL")
	check(w.analyses, "error.stack", "NULL", "NULL")
	check(w.analyses, "createdAt", "1797501598000", "1797501598000")
	check(w.analyses, "timings.scheduledAt", "1797501599000", "NULL")
	check(w.analyses, "attempts.list.element.durationMs", "1250", "NULL")
	check(w.analyses, "files.list.element.path", "files/3/"+fileID(3, 0)+"/a_b.txt", "NULL")
	check(w.analyses, "logTail", "done\n", "NULL")
	check(w.analyses, "config", `{"a":1}`, "NULL")
	check(w.files, "seq", "3", "3", "3")
	check(w.files, "analysisId", testScanID+"-3", testScanID+"-3", testScanID+"-3")
	check(w.files, "fileId", fileID(3, 0), "FORGED", fileID(3, 2))
	check(w.files, "name", "a b.txt", "../x", "c")
	check(w.files, "path", "files/3/"+fileID(3, 0)+"/a_b.txt", "NULL", "NULL")
	rows := readMaps(t, w.analyses)
	if files, _ := rows[0]["files"].([]any); len(files) != 3 {
		t.Fatalf("files %#v", rows[0]["files"])
	}
	if rows[1]["files"] != nil || rows[1]["attempts"] != nil {
		t.Fatalf("absent lists %#v %#v", rows[1]["files"], rows[1]["attempts"])
	}

	// files: null is a row without files, as an absent list is.
	w = writeLines(t, h, analysisRow(5, nil, nil, func(r map[string]any) { r["files"] = nil }))
	if w.err != nil || w.res.Rows != 1 || w.res.Files != 0 {
		t.Fatalf("files null: %v %+v", w.err, w.res)
	}
	if rows := readMaps(t, w.analyses); rows[0]["files"] != nil || len(readMaps(t, w.files)) != 0 {
		t.Fatalf("files null: %#v", rows[0]["files"])
	}
}

// TestInvalidRows checks that a row breaking the contract stops the part with an InputError naming its line.
func TestInvalidRows(t *testing.T) {
	h := testHeader(t, listConfigSchema, "", nil, nil, testLimits())
	good := analysisRow(0, map[string]any{"item": "a", "index": 0}, nil, nil)
	mod := func(f func(map[string]any)) string {
		return analysisRow(1, map[string]any{"item": "b", "index": 1}, nil, f)
	}
	for _, tc := range []struct {
		line, want string
	}{
		{`{"id":`, "malformed JSON"},
		{`[1]`, "a row must be a JSON object"},
		{good[:len(good)-1] + `} {}`, "unexpected data after the row object"},
		{mod(func(r map[string]any) { r["seq"] = "1" }), "seq: not an integer"},
		{mod(func(r map[string]any) { r["seq"] = 0 }), "seq 0 does not increase"},
		{mod(func(r map[string]any) { delete(r, "createdAt") }), "createdAt is missing"},
		{mod(func(r map[string]any) { r["createdAt"] = "yesterday" }), "createdAt: not an ISO timestamp"},
		{mod(func(r map[string]any) { r["round"] = 1 << 40 }), "round: not a 32-bit integer"},
		{mod(func(r map[string]any) { r["status"] = nil }), "status: must not be null"},
		{mod(func(r map[string]any) { r["scanId"] = "x" }), `scanId "x" is not the scan of the export`},
		{mod(func(r map[string]any) { r["id"] = "x" }), `id "x" is not`},
		{mod(func(r map[string]any) { r["error"] = "boom" }), "error: not an object"},
		{mod(func(r map[string]any) { r["attempts"] = []any{nil} }), "attempts: [0]: must not be null"},
		{mod(func(r map[string]any) { r["timings"] = map[string]any{"durationMs": "1"} }), "timings: durationMs: not an integer"},
		{mod(func(r map[string]any) {
			r["files"] = []any{map[string]any{"id": "x", "name": "y", "sha256": "", "contentType": ""}}
		}), "files[0]: size is missing"},
		{mod(func(r map[string]any) { r["files"] = []any{map[string]any{"id": 1}} }), "files[0]: id has the wrong type"},
		{mod(func(r map[string]any) { r["files"] = map[string]any{} }), "files is not a list"},
		{strings.Replace(mod(nil), `"attempt":1,`, `"attempt":1,"attempt":1,`, 1), `duplicate key "attempt"`},
	} {
		w := writeLines(t, h, good, tc.line)
		var ie *InputError
		if !errors.As(w.err, &ie) || ie.Line != 3 || !strings.Contains(ie.Msg, tc.want) {
			t.Errorf("%s: %v, want line 3: %s", tc.line, w.err, tc.want)
			continue
		}
		if w.res.OK || len(w.res.Errors) != 1 || w.res.Errors[0].Line != 3 || w.res.Errors[0].Phase != "platform" || w.res.Columns == nil {
			t.Errorf("%s: result %+v", tc.line, w.res)
		}
	}
}
