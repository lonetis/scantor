package cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/lonetis/scantor/internal/exporttables"
	"github.com/lonetis/scantor/internal/taskpipe"
)

const (
	writerExportID = "0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"
	writerScanID   = "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f"
)

func writerHeader(result string) string {
	return `{"v":1,"exportId":"` + writerExportID + `","scanId":"` + writerScanID + `","part":0,"writeId":"3f2a9c1e",` +
		`"schemas":{"analysisConfig":null,"result":` + result + `},"secretPaths":{"analysisConfig":[],"result":["/token"]},` +
		`"limits":{"rowGroupRows":4096,"rowGroupInputBytes":33554432,"filesRowGroupRows":262144,"maxLeafColumns":1024,"maxDepth":16,"maxLineBytes":8388608},` +
		`"metadata":{"formatVersion":1}}`
}

func writerRow(seq int, result string) string {
	fileID := fmt.Sprintf("%08x-0000-4000-8000-000000000000", seq)
	return fmt.Sprintf(`{"id":"%s-%d","seq":%d,"scanId":"%s","status":"succeeded","round":1,"attempt":1,"result":%s,`+
		`"attempts":[],"files":[{"id":"%s","name":"a.txt","size":1,"sha256":"%s","contentType":"text/plain","path":"files/%d/%s/a.txt"}],`+
		`"createdAt":"2026-12-17T10:00:00.000Z","updatedAt":"2026-12-17T10:00:01.000Z"}`,
		writerScanID, seq, seq, writerScanID, result, fileID, strings.Repeat("0", 64), seq, fileID)
}

// inheritedFile returns a temporary file and a duplicate of its descriptor, as a parent process would pass it.
func inheritedFile(t *testing.T) (*os.File, int) {
	t.Helper()
	f, err := os.CreateTemp(t.TempDir(), "part-*.parquet")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.Close() })
	fd, err := syscall.Dup(int(f.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	return f, fd
}

func writerEvents(t *testing.T, stdout string) []exportWriterEvent {
	t.Helper()
	var events []exportWriterEvent
	for _, line := range strings.Split(strings.TrimSpace(stdout), "\n") {
		var ev exportWriterEvent
		dec := json.NewDecoder(strings.NewReader(line))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&ev); err != nil {
			t.Fatalf("event %q: %v", line, err)
		}
		if ev.V != taskpipe.EventVersion || ev.Phase != "platform" {
			t.Fatalf("event %q", line)
		}
		events = append(events, ev)
	}
	for i, ev := range events {
		if ev.Seq != int64(i) {
			t.Fatalf("event %d has seq %d", i, ev.Seq)
		}
	}
	return events
}

func TestExportsWriteParquetUsage(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"x", "--output-fd", "3", "--files-fd", "4"}, "use -"},
		{[]string{"-", "--output-fd", "3"}, "--output-fd and --files-fd are required"},
		{[]string{"-", "--output-fd", "3", "--files-fd", "3"}, "must differ"},
		{[]string{"-", "--output-fd", "1", "--files-fd", "4"}, "--output-fd 1: the output must be an inherited file descriptor ≥ 3"},
		{[]string{"-", "--output-fd", "998", "--files-fd", "999"}, "--output-fd 998"},
		{[]string{"-", "--output-fd", "3", "--files-fd", "4", "--events", "json"}, "invalid event format"},
		{[]string{"--output-fd", "3", "--files-fd", "4"}, "accepts 1 arg"},
	} {
		app, _, errOut := testApp(nil)
		if code := run(app, append([]string{"exports", "write-parquet"}, tc.args...)...); code != 2 || !strings.Contains(errOut.String(), tc.want) {
			t.Errorf("%v: exit %d, want 2 with %q (%s)", tc.args, code, tc.want, errOut)
		}
	}
	app, out, _ := testApp(nil)
	if code := run(app, "exports", "--help"); code != 0 || strings.Contains(out.String(), "write-parquet") {
		t.Fatalf("write-parquet must be hidden:\n%s", out)
	}
}

// TestExportsWriteParquet runs the command end to end: header and rows on stdin, the tables on two inherited
// descriptors, NDJSON events on stdout.
func TestExportsWriteParquet(t *testing.T) {
	result := `{"type":"object","properties":{"item":{"type":"string"},"length":{"type":"integer"},"token":{"type":"string"}}}`
	lines := []string{writerHeader(result)}
	for seq := range exporttables.ProgressRows + 1 {
		r := fmt.Sprintf(`{"item":"i%d","length":%d,"token":"***"}`, seq, seq)
		if seq == 7 {
			r = `{"item":"x","length":"12","extra":1}`
		}
		lines = append(lines, writerRow(seq, r))
	}
	analyses, afd := inheritedFile(t)
	files, ffd := inheritedFile(t)
	app, stdout, errOut := testApp(nil)
	app.Stdin = strings.NewReader(strings.Join(lines, "\n") + "\n")
	if code := run(app, "exports", "write-parquet", "-", "--output-fd", strconv.Itoa(afd), "--files-fd", strconv.Itoa(ffd), "--events", "ndjson"); code != 0 {
		t.Fatalf("exit %d: %s\n%s", code, errOut, stdout)
	}
	events := writerEvents(t, stdout.String())
	if len(events) != 2 || events[0].Type != taskpipe.EventLog || *events[0].Text != "wrote 10000 rows" {
		t.Fatalf("events %+v", events)
	}
	res := events[1].Result
	rows := int64(exporttables.ProgressRows + 1)
	if events[1].Type != taskpipe.EventResult || res == nil || !res.OK || res.Rows != rows || res.Files != rows ||
		res.Nonconforming != (exporttables.Nonconforming{Result: 1}) || len(res.Errors) != 0 || res.Tree == nil ||
		res.Columns.Config.Mode != exporttables.ModeJSON || res.Columns.Result.Mode != exporttables.ModeTyped {
		t.Fatalf("result %+v", res)
	}
	if !strings.Contains(stdout.String(), `"columns":{"config":{"mode":"json","jsonPaths":[]},"result":{"mode":"typed","jsonPaths":[]}}`) {
		t.Fatalf("result columns:\n%s", stdout)
	}

	data, err := os.ReadFile(analyses.Name())
	if err != nil || len(data) < 8 || string(data[:4]) != "PAR1" || string(data[len(data)-4:]) != "PAR1" {
		t.Fatalf("analyses table: %d bytes %v", len(data), err)
	}
	info, err := files.Stat()
	if err != nil {
		t.Fatal(err)
	}
	var n int64
	err = exporttables.ReadFiles(files, info.Size(), func(r exporttables.FileRow) error {
		if r.Seq != n || r.AnalysisID != fmt.Sprintf("%s-%d", writerScanID, n) || !strings.HasSuffix(r.Path, "/a.txt") {
			return fmt.Errorf("row %d: %+v", n, r)
		}
		n++
		return nil
	})
	if err != nil || n != rows {
		t.Fatalf("files table: %d rows %v", n, err)
	}
}

func TestExportsWriteParquetInvalidInput(t *testing.T) {
	for _, tc := range []struct {
		name, stdin string
		line        int
		want        string
		planned     bool
	}{
		{"empty stdin", "", 1, "stdin is empty", false},
		{"bad header", `{"v":2}` + "\n", 1, "invalid header", false},
		{"bad row", writerHeader("null") + "\n" + writerRow(0, "null") + "\n" + writerRow(0, "null") + "\n", 3, "seq 0 does not increase", true},
	} {
		_, afd := inheritedFile(t)
		_, ffd := inheritedFile(t)
		app, stdout, _ := testApp(nil)
		app.Stdin = strings.NewReader(tc.stdin)
		if code := run(app, "exports", "write-parquet", "-", "--output-fd", strconv.Itoa(afd), "--files-fd", strconv.Itoa(ffd), "--events", "ndjson"); code != 2 {
			t.Errorf("%s: exit %d, want 2", tc.name, code)
			continue
		}
		events := writerEvents(t, stdout.String())
		last := events[len(events)-1]
		if len(events) != 2 || events[0].Type != taskpipe.EventError || events[0].Error.Line != tc.line ||
			!strings.Contains(events[0].Error.Message, tc.want) || last.Result.OK || len(last.Result.Errors) != 1 {
			t.Errorf("%s: events %s", tc.name, stdout)
		}
		if unplanned := strings.Contains(stdout.String(), `"columns":null,"tree":null`); unplanned == tc.planned {
			t.Errorf("%s: planned %v: %s", tc.name, tc.planned, stdout)
		}
	}
}

// TestExportsWriteParquetBrokenOutput writes to a pipe nobody reads: a platform failure (exit 3), reported as text.
func TestExportsWriteParquetBrokenOutput(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	fd, err := syscall.Dup(int(w.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	_ = w.Close()
	_ = r.Close()
	_, ffd := inheritedFile(t)
	var rows bytes.Buffer
	rows.WriteString(writerHeader("null") + "\n")
	for seq := range 3 {
		rows.WriteString(writerRow(seq, `{"a":1}`) + "\n")
	}
	app, stdout, _ := testApp(nil)
	app.Stdin = &rows
	if code := run(app, "exports", "write-parquet", "-", "--output-fd", strconv.Itoa(fd), "--files-fd", strconv.Itoa(ffd), "--events", "text"); code != 3 {
		t.Fatalf("exit %d, want 3:\n%s", code, stdout)
	}
	if !strings.Contains(stdout.String(), "[platform] error: write the analyses table") || !strings.Contains(stdout.String(), "[result] failed with 1 error(s)") {
		t.Fatalf("text events:\n%s", stdout)
	}
}

// panicReader yields data, then panics like a bug of the writer would.
type panicReader struct{ data *strings.Reader }

func (r panicReader) Read(p []byte) (int, error) {
	if r.data.Len() == 0 {
		panic("boom")
	}
	return r.data.Read(p)
}

// TestExportsWriteParquetPanic recovers a panic of the writer: a platform failure (exit 3, retried by the job) with
// its stack on stderr, never exit 2, which would fail the export as invalid input.
func TestExportsWriteParquetPanic(t *testing.T) {
	for name, stdin := range map[string]string{
		"while reading the header": `{"v":1`,
		"while writing rows":       writerHeader("null") + "\n" + writerRow(0, `{"a":1}`) + "\n",
	} {
		_, afd := inheritedFile(t)
		_, ffd := inheritedFile(t)
		app, stdout, errOut := testApp(nil)
		app.Stdin = panicReader{data: strings.NewReader(stdin)}
		if code := run(app, "exports", "write-parquet", "-", "--output-fd", strconv.Itoa(afd), "--files-fd", strconv.Itoa(ffd), "--events", "ndjson"); code != 3 {
			t.Errorf("%s: exit %d, want 3", name, code)
			continue
		}
		events := writerEvents(t, stdout.String())
		last := events[len(events)-1]
		if last.Type != taskpipe.EventResult || last.Result.OK || len(last.Result.Errors) != 1 ||
			last.Result.Errors[0].Message != "the Parquet writer failed: boom" || last.Result.Errors[0].Line != 0 {
			t.Errorf("%s: events %s", name, stdout)
		}
		if !strings.Contains(errOut.String(), "panic: boom") || !strings.Contains(errOut.String(), "goroutine") {
			t.Errorf("%s: stderr %q", name, errOut)
		}
	}
}
