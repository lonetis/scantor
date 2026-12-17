package exporttables

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/parquet-go/parquet-go"
	"github.com/parquet-go/parquet-go/encoding/thrift"
	"github.com/parquet-go/parquet-go/format"

	"github.com/lonetis/scantor/internal/schema"
)

// filesResultSchema is the result schema of tasks/files (pydantic, output mode).
const filesResultSchema = `{"$defs":{"Attachments":{"properties":{"data":{"$ref":"#/$defs/FileRef"},"image":{"$ref":"#/$defs/FileRef"}},"required":["data","image"],"title":"Attachments","type":"object"},
"FileRef":{"additionalProperties":false,"properties":{"id":{"type":"string"},"name":{"type":"string"},"size":{"type":"integer"},"sha256":{"type":"string"},"contentType":{"type":"string"}},"required":["id","name","size","sha256","contentType"],"title":"FileRef","type":"object","x-scantor":"file"}},
"properties":{"item":{"title":"Item","type":"string"},"length":{"title":"Length","type":"integer"},"data":{"$ref":"#/$defs/FileRef"},"image":{"$ref":"#/$defs/FileRef"},"notes":{"$ref":"#/$defs/FileRef"},"nested":{"$ref":"#/$defs/Attachments"},"gallery":{"items":{"$ref":"#/$defs/FileRef"},"title":"Gallery","type":"array"}},
"required":["item","length","data","image","notes","nested","gallery"],"title":"Result","type":"object"}`

// listConfigSchema is the analysis config of the list template.
const listConfigSchema = `{"type":"object","additionalProperties":false,"properties":{"item":{"type":"string"},"index":{"type":"integer"}},"required":["item","index"]}`

func fileRef(seq, n int, name string) map[string]any {
	return map[string]any{"id": fileID(seq, n), "name": name, "size": 3, "sha256": strings.Repeat("0f", 32), "contentType": "image/png"}
}

func filesResult(seq int) map[string]any {
	return map[string]any{
		"item": fmt.Sprintf("item-%d", seq), "length": 6,
		"data": fileRef(seq, 0, "data.json"), "image": fileRef(seq, 1, "image.png"), "notes": fileRef(seq, 2, "notes.txt"),
		"nested":  map[string]any{"data": fileRef(seq, 3, "nested.json"), "image": fileRef(seq, 4, "nested.png")},
		"gallery": []any{fileRef(seq, 5, "gallery-0.png"), fileRef(seq, 6, "gallery-1.png")},
	}
}

func filesLines(n int) []string {
	lines := make([]string, n)
	for i := range n {
		lines[i] = analysisRow(i*2, map[string]any{"item": fmt.Sprintf("item-%d", i*2), "index": i * 2}, filesResult(i*2), nil)
	}
	return lines
}

// TestRoundTrip writes the tasks/files example and reads it back with parquet-go: the Parquet schema (ordered fields,
// logical types, levels), the values, statistics, sorting columns, bloom filters and the footer metadata.
func TestRoundTrip(t *testing.T) {
	h := testHeader(t, listConfigSchema, filesResultSchema, nil, nil, testLimits())
	w := writeLines(t, h, filesLines(4)...)
	if w.err != nil || !w.res.OK || w.res.Rows != 4 || w.res.Files != 4 || len(w.res.Errors) != 0 {
		t.Fatalf("%v %+v", w.err, w.res)
	}
	if len(w.res.Warnings) != 0 || w.res.Nonconforming != (Nonconforming{}) || w.res.DurationsMs["write"] < 0 {
		t.Fatalf("%+v", w.res)
	}

	f := openParquet(t, w.analyses)
	var top []string
	for _, field := range f.Schema().Fields() {
		top = append(top, field.Name())
	}
	want := []string{"id", "seq", "scanId", "status", "round", "attempt", "config", "configJson", "result", "resultJson", "error",
		"attempts", "files", "logTail", "timings", "workerId", "nodeId", "executionId", "createdAt", "updatedAt"}
	if !reflect.DeepEqual(top, want) {
		t.Fatalf("columns %q", top)
	}
	s := f.Schema().String()
	for _, part := range []string{
		"required int64 seq (INT(64,true));",
		"required int32 round (INT(32,true));",
		"optional binary configJson (JSON);",
		"optional group gallery (LIST) {\n\t\t\trepeated group list {\n\t\t\t\toptional group element {\n\t\t\t\t\toptional binary id (STRING);",
		"optional group nested {\n\t\t\toptional group data {",
		"required int64 createdAt (TIMESTAMP(isAdjustedToUTC=true,unit=MILLIS));",
		"optional binary details (JSON);",
		"optional boolean retryable;",
	} {
		if !strings.Contains(s, part) {
			t.Errorf("schema lacks %q:\n%s", part, s)
		}
	}
	// The result struct keeps the declaration order of the schema (item, length, data, …), not alphabetical order.
	if !strings.Contains(s, "optional group result {\n\t\toptional binary item (STRING);\n\t\toptional int64 length") {
		t.Errorf("result fields out of order:\n%s", s)
	}

	rows := readMaps(t, w.analyses)
	if len(rows) != 4 || rows[3]["seq"] != int64(6) || rows[1]["status"] != "succeeded" {
		t.Fatalf("rows %v", rows)
	}
	gallery := rows[2]["result"].(map[string]any)["gallery"].([]any)
	if len(gallery) != 2 || gallery[1].(map[string]any)["name"] != "gallery-1.png" {
		t.Fatalf("gallery %#v", gallery)
	}

	md := f.Metadata()
	if len(md.RowGroups) != 1 || len(md.RowGroups[0].SortingColumns) != 1 || md.RowGroups[0].SortingColumns[0] != (format.SortingColumn{ColumnIdx: 1}) {
		t.Fatalf("sorting columns %+v", md.RowGroups[0].SortingColumns)
	}
	seq := md.RowGroups[0].Columns[1].MetaData
	if seq.Codec != format.Zstd || string(seq.Statistics.MinValue) != string([]byte{0, 0, 0, 0, 0, 0, 0, 0}) ||
		string(seq.Statistics.MaxValue) != string([]byte{6, 0, 0, 0, 0, 0, 0, 0}) {
		t.Fatalf("seq chunk %+v", seq)
	}
	if md.RowGroups[0].Columns[1].ColumnIndexOffset == 0 {
		t.Fatal("no page index")
	}
	var meta exportMetadata
	raw, _ := f.Lookup("scantor.export")
	if err := json.Unmarshal([]byte(raw), &meta); err != nil || meta != (exportMetadata{FormatVersion: 1, ExportID: testExportID, ScanID: testScanID, Table: "analyses", Part: 3, WriteID: "3f2a9c1e"}) {
		t.Fatalf("scantor.export %s", raw)
	}
	if raw, _ := f.Lookup("scantor.columns"); raw != mustJSON(t, w.res.Tree.Analyses) {
		t.Fatalf("scantor.columns %s", raw)
	}
	if !strings.HasPrefix(raw, `{"formatVersion":1,"exportId":`) {
		t.Fatalf("key order of scantor.export: %s", raw)
	}

	ff := openParquet(t, w.files)
	if raw, _ := ff.Lookup("scantor.columns"); raw != mustJSON(t, w.res.Tree.Files) {
		t.Fatalf("files scantor.columns %s", raw)
	}
	for i, cc := range ff.RowGroups()[0].ColumnChunks() {
		name := ff.Schema().Fields()[i].Name()
		bf := cc.BloomFilter()
		if (bf != nil) != (name == "fileId" || name == "sha256") {
			t.Errorf("bloom filter of %s: %v", name, bf != nil)
		}
		if name == "fileId" {
			if ok, _ := bf.Check(parquet.ValueOf(fileID(2, 0))); !ok {
				t.Error("bloom filter misses a file id")
			}
		}
	}
}

func TestRowGroups(t *testing.T) {
	limits := testLimits()
	limits.RowGroupRows, limits.FilesRowGroupRows = 2, 3
	h := testHeader(t, listConfigSchema, "", nil, nil, limits)
	w := writeLines(t, h, filesLines(5)...)
	if w.err != nil {
		t.Fatal(w.err)
	}
	groups := func(data []byte) []int64 {
		var out []int64
		for _, rg := range openParquet(t, data).RowGroups() {
			out = append(out, rg.NumRows())
		}
		return out
	}
	if got := groups(w.analyses); !reflect.DeepEqual(got, []int64{2, 2, 1}) {
		t.Errorf("analyses groups %v", got)
	}
	if got := groups(w.files); !reflect.DeepEqual(got, []int64{3, 2}) {
		t.Errorf("files groups %v", got)
	}

	// Files rows of one analysis that cross the bound split exactly at it: no short group after each bound.
	two := make([]string, 6)
	for seq := range two {
		two[seq] = analysisRow(seq, nil, nil, func(r map[string]any) {
			r["files"] = []any{fileRef(seq, 0, "a.txt"), fileRef(seq, 1, "b.txt")}
		})
	}
	w = writeLines(t, h, two...)
	if got := groups(w.files); w.err != nil || w.res.Files != 12 || !reflect.DeepEqual(got, []int64{3, 3, 3, 3}) {
		t.Errorf("files groups of two files per analysis %v %v", got, w.err)
	}

	// The input bytes close a group too: every line is longer than the bound.
	limits = testLimits()
	limits.RowGroupInputBytes = 100
	w = writeLines(t, testHeader(t, "", "", nil, nil, limits), filesLines(3)...)
	if got := groups(w.analyses); w.err != nil || !reflect.DeepEqual(got, []int64{1, 1, 1}) {
		t.Errorf("groups by bytes %v %v", got, w.err)
	}
}

// TestStatistics checks where the writer keeps min/max: in the footer for ordered and short columns (seq, ids,
// timestamps, enums, FileRef fields), never for JSON, free text and map keys, and never in page headers. Large values
// therefore cost about their compressed size instead of several uncompressed copies per page and row group.
func TestStatistics(t *testing.T) {
	result := `{"type":"object","properties":{"title":{"type":"string"},"kind":{"enum":["a","b"]},"body":{"type":"object"},
		"headers":{"type":"object","additionalProperties":{"type":"string"}},"shot":{"type":"object","x-scantor":"file"}}}`
	h := testHeader(t, "", result, nil, nil, testLimits())
	page := strings.Repeat("<div class=\"row\">lorem ipsum dolor sit amet</div>\n", 5_000) // 250 KB
	var lines []string
	input := 0
	for seq := range 3 {
		n := strconv.Itoa(seq)
		lines = append(lines, analysisRow(seq, map[string]any{"html": page + n}, map[string]any{
			"title": page + n, "kind": "a", "body": map[string]any{"html": page},
			"headers": map[string]any{"x-" + n + page: page}, "shot": fileRef(seq, 0, "shot.png"),
		}, func(r map[string]any) {
			r["logTail"] = page + n
			r["error"] = map[string]any{"type": "taskError", "message": page + n, "stack": page, "details": map[string]any{"p": page}}
		}))
		input += len(lines[seq])
	}
	w := writeLines(t, h, lines...)
	if w.err != nil {
		t.Fatal(w.err)
	}
	if len(w.analyses) > input/20 {
		t.Fatalf("the analyses table has %d bytes for %d bytes of input", len(w.analyses), input)
	}
	f := openParquet(t, w.analyses)
	bounded := map[string]bool{}
	for i, leaf := range f.Schema().Columns() {
		stats := f.Metadata().RowGroups[0].Columns[i].MetaData.Statistics
		bounded[strings.Join(leaf, ".")] = stats.MinValue != nil || stats.MaxValue != nil
	}
	for path, want := range map[string]bool{
		"id": true, "seq": true, "status": true, "createdAt": true, "result.kind": true, "result.shot.id": true,
		"files.list.element.sha256": true, "attempts.list.element.executionId": true, "error.type": true,
		"config": false, "result.title": false, "result.body": false, "result.headers.key_value.key": false,
		"result.headers.key_value.value": false, "logTail": false, "error.message": false, "error.stack": false,
		"error.details": false, "attempts.list.element.logTail": false,
	} {
		if got, ok := bounded[path]; !ok || got != want {
			t.Errorf("%s: bounds %v (column found %v), want %v", path, got, ok, want)
		}
	}
	// No page header carries statistics.
	for i, cc := range f.RowGroups()[0].ColumnChunks() {
		index, err := cc.OffsetIndex()
		if err != nil {
			t.Fatal(err)
		}
		for p := range index.NumPages() {
			var header format.PageHeader
			r := (&thrift.CompactProtocol{}).NewReader(bytes.NewReader(w.analyses[index.Offset(p):]))
			if err := thrift.NewDecoder(r).Decode(&header); err != nil {
				t.Fatal(err)
			}
			for _, stats := range []format.Statistics{header.DataPageHeader.V.Statistics, header.DataPageHeaderV2.V.Statistics} {
				if stats.MinValue != nil || stats.MaxValue != nil || stats.Min != nil || stats.Max != nil {
					t.Fatalf("page %d of %v has statistics", p, f.Schema().Columns()[i])
				}
			}
		}
	}
}

// TestEmptyPart writes no rows: both tables are valid Parquet files without rows (part 0 of an empty export).
func TestEmptyPart(t *testing.T) {
	w := writeLines(t, testHeader(t, listConfigSchema, filesResultSchema, nil, nil, testLimits()))
	if w.err != nil || !w.res.OK || w.res.Rows != 0 || w.res.Files != 0 {
		t.Fatalf("%v %+v", w.err, w.res)
	}
	for _, data := range [][]byte{w.analyses, w.files} {
		if f := openParquet(t, data); f.NumRows() != 0 || len(f.Schema().Fields()) == 0 {
			t.Fatalf("rows %d", f.NumRows())
		}
	}
	if !strings.Contains(schemaString(t, w.analyses), "optional group gallery (LIST)") {
		t.Fatal("an empty part must have the export's schema")
	}
}

// TestDeterministic writes the same header twice: identical bytes; another part and write id keep the schema.
func TestDeterministic(t *testing.T) {
	line := headerLine(t, listConfigSchema, filesResultSchema, nil, nil, testLimits())
	h1, _ := ParseHeader(line)
	h2, _ := ParseHeader(line)
	a, b := writeLines(t, h1, filesLines(3)...), writeLines(t, h2, filesLines(3)...)
	if !bytes.Equal(a.analyses, b.analyses) || !bytes.Equal(a.files, b.files) {
		t.Fatal("the same input gave different bytes")
	}
	h3 := h1
	h3.Part, h3.WriteID = 7, "00000000"
	c := writeLines(t, h3, filesLines(1)...)
	if bytes.Equal(a.analyses, c.analyses) || schemaString(t, a.analyses) != schemaString(t, c.analyses) ||
		schemaString(t, a.files) != schemaString(t, c.files) {
		t.Fatal("another part must keep the schema")
	}
	if mustJSON(t, a.res.Tree) != mustJSON(t, c.res.Tree) || mustJSON(t, a.res.Columns) != mustJSON(t, c.res.Columns) {
		t.Fatal("another part must keep the column tree")
	}
}

func TestProgressEvents(t *testing.T) {
	h := testHeader(t, "", "", nil, nil, testLimits())
	lines := make([]string, ProgressRows+5)
	for i := range lines {
		lines[i] = fmt.Sprintf(`{"id":"%s-%d","seq":%d,"scanId":"%s","status":"pending","round":1,"attempt":0,"createdAt":"2026-12-17T10:00:00.000Z","updatedAt":"2026-12-17T10:00:00.000Z"}`,
			testScanID, i, i, testScanID)
	}
	w := writeLines(t, h, lines...)
	if w.err != nil || w.res.Rows != int64(len(lines)) || !reflect.DeepEqual(w.events, []Event{{Rows: ProgressRows}}) {
		t.Fatalf("%v rows %d events %+v", w.err, w.res.Rows, w.events)
	}
}

func TestInputLines(t *testing.T) {
	limits := testLimits()
	limits.MaxLineBytes = 600
	h := testHeader(t, "", "", nil, nil, limits)
	short := func(seq int) string {
		return fmt.Sprintf(`{"id":"%s-%d","seq":%d,"scanId":"%s","status":"pending","round":1,"attempt":0,"createdAt":"2026-12-17T10:00:00.000Z","updatedAt":"2026-12-17T10:00:00.000Z"}`,
			testScanID, seq, seq, testScanID)
	}
	long := short(1)[:len(short(1))-1] + `,"logTail":"` + strings.Repeat("x", 600) + `"}`
	for _, tc := range []struct {
		in   string
		line int
		want string
	}{
		{short(0) + "\n" + long + "\n", 3, "longer than 600 bytes"},
		{short(0) + "\n" + long, 3, "longer than 600 bytes"},
		{short(0) + "\n\n" + short(1) + "\n", 3, "empty line"},
		{short(0) + "\n" + short(0) + "\n", 3, "seq 0 does not increase"},
	} {
		var a, f bytes.Buffer
		res, err := WritePart(context.Background(), h, strings.NewReader(tc.in), &a, &f, nil)
		var ie *InputError
		if !errors.As(err, &ie) || ie.Line != tc.line || !strings.Contains(ie.Msg, tc.want) || res.OK {
			t.Errorf("%.40q: %v", tc.in, err)
		}
	}
	// A final line without a newline is a row.
	var a, f bytes.Buffer
	res, err := WritePart(context.Background(), h, strings.NewReader(short(0)+"\n"+short(1)), &a, &f, nil)
	if err != nil || res.Rows != 2 {
		t.Fatalf("%v %+v", err, res)
	}
}

type failingWriter struct{ after int }

func (w *failingWriter) Write(p []byte) (int, error) {
	if w.after -= len(p); w.after < 0 {
		return 0, errors.New("broken pipe")
	}
	return len(p), nil
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) { return 0, errors.New("stdin closed") }

// TestPlatformErrors checks failures that are not the input's fault: an output, the input stream, the context.
func TestPlatformErrors(t *testing.T) {
	h := testHeader(t, "", "", nil, nil, testLimits())
	in := strings.Join(filesLines(3), "\n") + "\n"
	var buf bytes.Buffer
	for name, run := range map[string]func() (Result, error){
		"analyses output": func() (Result, error) {
			return WritePart(context.Background(), h, strings.NewReader(in), &failingWriter{after: 10}, &buf, nil)
		},
		"files output": func() (Result, error) {
			return WritePart(context.Background(), h, strings.NewReader(in), &buf, &failingWriter{after: 10}, nil)
		},
		"input": func() (Result, error) {
			return WritePart(context.Background(), h, failingReader{}, &buf, &buf, nil)
		},
		"context": func() (Result, error) {
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			return WritePart(ctx, h, strings.NewReader(in), &buf, &buf, nil)
		},
	} {
		res, err := run()
		var ie *InputError
		if err == nil || errors.As(err, &ie) || res.OK || len(res.Errors) != 1 || res.Errors[0].Line != 0 {
			t.Errorf("%s: %v %+v", name, err, res)
		}
	}
}

func TestReadFiles(t *testing.T) {
	h := testHeader(t, "", "", nil, nil, testLimits())
	limits := h.Limits
	limits.FilesRowGroupRows = 2
	h.Limits = limits
	lines := []string{
		analysisRow(1, nil, nil, nil),
		analysisRow(2, nil, nil, func(r map[string]any) {
			r["files"] = []any{
				map[string]any{"id": fileID(2, 0), "name": "a", "size": 1, "sha256": "x", "contentType": "t", "path": "files/2/" + fileID(2, 0) + "/a"},
				map[string]any{"id": "forged", "name": "../b", "size": 2, "sha256": "y", "contentType": "t", "path": nil},
			}
		}),
		analysisRow(3, nil, nil, func(r map[string]any) { r["files"] = []any{} }),
	}
	w := writeLines(t, h, lines...)
	if w.err != nil {
		t.Fatal(w.err)
	}
	var got []FileRow
	if err := ReadFiles(bytes.NewReader(w.files), int64(len(w.files)), func(r FileRow) error { got = append(got, r); return nil }); err != nil {
		t.Fatal(err)
	}
	want := []FileRow{
		{Seq: 1, AnalysisID: testScanID + "-1", FileID: fileID(1, 0), Name: "report.json", Size: 12, SHA256: strings.Repeat("ab", 32), ContentType: "application/json", Path: "files/1/" + fileID(1, 0) + "/report.json"},
		{Seq: 2, AnalysisID: testScanID + "-2", FileID: fileID(2, 0), Name: "a", Size: 1, SHA256: "x", ContentType: "t", Path: "files/2/" + fileID(2, 0) + "/a"},
		{Seq: 2, AnalysisID: testScanID + "-2", FileID: "forged", Name: "../b", Size: 2, SHA256: "y", ContentType: "t"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v", got)
	}
	stop := errors.New("stop")
	n := 0
	if err := ReadFiles(bytes.NewReader(w.files), int64(len(w.files)), func(FileRow) error { n++; return stop }); !errors.Is(err, stop) || n != 1 {
		t.Fatalf("%v %d", err, n)
	}
	if err := ReadFiles(bytes.NewReader(w.analyses), int64(len(w.analyses)), func(FileRow) error { return nil }); err == nil || !strings.Contains(err.Error(), "not a files table") {
		t.Fatalf("analyses table: %v", err)
	}
	if err := ReadFiles(bytes.NewReader([]byte("PAR1nope")), 8, func(FileRow) error { return nil }); err == nil {
		t.Fatal("garbage must fail")
	}
	if err := ReadFiles(bytes.NewReader(w.files), int64(len(w.files))-1, func(FileRow) error { return io.EOF }); err == nil {
		t.Fatal("a truncated file must fail")
	}
}

// TestResultSchema validates results against $defs/result of schemas/export-writer.schema.json: a success, a failure
// after planning and a failure before it.
func TestResultSchema(t *testing.T) {
	s := writerSchemaDef(t, "result")
	doc, err := schema.ParseJSON(readRepoFile(t, WriterSchemaPath))
	if err != nil {
		t.Fatal(err)
	}
	if got := doc.(map[string]any)["$defs"].(map[string]any)["pointer"].(map[string]any)["maxLength"]; got != json.Number(strconv.Itoa(MaxPointerBytes)) {
		t.Fatalf("$defs/pointer maxLength %v, MaxPointerBytes %d", got, MaxPointerBytes)
	}
	h := testHeader(t, listConfigSchema, filesResultSchema, nil, []string{"/nested/data"}, testLimits())
	ok := writeLines(t, h, filesLines(2)...)
	login := readTestdata(t, "plan/login-monitor-result.json")
	var gc goldenCase
	if err := json.Unmarshal(login, &gc); err != nil {
		t.Fatal(err)
	}
	warned := writeLines(t, testHeader(t, "", string(gc.Schema), nil, nil, testLimits()), analysisRow(0, nil, map[string]any{"value": 1}, nil))
	failed := writeLines(t, h, filesLines(1)[0], filesLines(1)[0])
	unplanned := NewResult()
	unplanned.AddError(&InputError{Line: 1, Msg: "invalid header"})
	// Long property names: the pointers stay within the schema's maxLength, the result far below the 4 MiB event line.
	var props []string
	for i := range 1000 {
		props = append(props, fmt.Sprintf(`"%d%s":{"type":"object"}`, i, strings.Repeat("n", 600)))
	}
	nested := func(n int) string {
		return `{"type":"object","properties":{"` + strings.Repeat("a", 600) + `":{"type":"object","properties":{` + strings.Join(props, ",") +
			`}},"b":{"type":"object","properties":{` + strings.Join(props[:n], ",") + `}}}}`
	}
	long := writeLines(t, testHeader(t, nested(300), nested(900), nil, nil, testLimits()), analysisRow(0, nil, nil, nil))
	if long.err != nil || len(mustJSON(t, long.res)) > 2<<20 || long.res.Columns.Config.Mode != ModeTyped || len(long.res.Warnings) != 302 ||
		long.res.Warnings[0] != (ResultWarning{Column: "config", Pointer: "/" + strings.Repeat("a", 600), Reason: ReasonTooDeep}) ||
		long.res.Warnings[301] != (ResultWarning{Column: "result", Pointer: "", Reason: ReasonTooManyLeaves}) {
		t.Fatalf("long names: %v, %d bytes, %+v", long.err, len(mustJSON(t, long.res)), long.res.Columns)
	}
	for name, res := range map[string]Result{"ok": ok.res, "warnings": warned.res, "failed": failed.res, "unplanned": unplanned, "long names": long.res} {
		instance, err := schema.ParseJSON([]byte(mustJSON(t, res)))
		if err != nil {
			t.Fatal(err)
		}
		if issues := s.Validate(instance); len(issues) > 0 {
			t.Errorf("%s: %v\n%s", name, issues, mustJSON(t, res))
		}
	}
	if !strings.Contains(mustJSON(t, unplanned), `"columns":null,"tree":null`) || len(warned.res.Warnings) != 3 {
		t.Fatalf("%s %+v", mustJSON(t, unplanned), warned.res.Warnings)
	}
	// Each warning names its root column: the config without a schema, then the JSON nodes of the result.
	if w := warned.res.Warnings[0]; w != (ResultWarning{Column: "config", Pointer: "", Reason: ReasonNoSchema}) {
		t.Errorf("config warning %+v", w)
	}
	for _, w := range warned.res.Warnings[1:] {
		if w.Column != "result" || w.Pointer == "" {
			t.Errorf("result warning %+v", w)
		}
	}
}

// BenchmarkWritePart writes rows of about 16 KB (a login-monitor-like result and a log tail) and reports rows and
// input megabytes per second.
func BenchmarkWritePart(b *testing.B) {
	var gc goldenCase
	if err := json.Unmarshal(readTestdata(b, "plan/login-monitor-result.json"), &gc); err != nil {
		b.Fatal(err)
	}
	h := testHeader(b, listConfigSchema, string(gc.Schema), nil, nil, testLimits())
	methods := make([]any, 5)
	for i := range methods {
		methods[i] = map[string]any{"kind": "password", "confidence": 0.5, "details": map[string]any{"form": strings.Repeat("f", 200), "n": i}}
	}
	attributes := map[string]any{}
	steps := make([]any, 20)
	for i := range 20 {
		attributes[fmt.Sprintf("attr-%d", i)] = strings.Repeat("v", 40)
		steps[i] = map[string]any{"action": "click", "locator": map[string]any{"role": "button", "name": strings.Repeat("n", 30)}}
	}
	var in bytes.Buffer
	for seq := range b.N {
		in.WriteString(analysisRow(seq, map[string]any{"item": "https://example.org", "index": seq}, map[string]any{
			"url": "https://example.org/login", "methods": methods, "attributes": attributes, "steps": steps,
			"status": 200, "value": "x", "screenshot": fileRef(seq, 1, "shot.png"), "checkedAt": "2026-12-17T10:00:00.000Z",
		}, func(r map[string]any) { r["logTail"] = strings.Repeat("log line\n", 1000) }))
		in.WriteByte('\n')
	}
	size := in.Len()
	b.SetBytes(int64(size / max(b.N, 1)))
	b.ResetTimer()
	res, err := WritePart(context.Background(), h, &in, io.Discard, io.Discard, nil)
	if err != nil || res.Rows != int64(b.N) {
		b.Fatal(err, res.Rows)
	}
	b.ReportMetric(float64(b.N)/b.Elapsed().Seconds(), "rows/s")
}
