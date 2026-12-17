package exporttables

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/parquet-go/parquet-go"

	"github.com/lonetis/scantor/internal/schema"
)

const (
	testExportID = "0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"
	testScanID   = "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f"
	testExecID   = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
)

func testLimits() Limits {
	return Limits{RowGroupRows: 65536, RowGroupInputBytes: 32 << 20, FilesRowGroupRows: 262144, MaxLeafColumns: 1024, MaxDepth: 16, MaxLineBytes: 8 << 20}
}

// headerLine renders a header with the given schemas (raw JSON, "" for null) and secret pointers.
func headerLine(t testing.TB, analysisConfig, result string, configSecrets, resultSecrets []string, limits Limits) []byte {
	t.Helper()
	orNull := func(s string) json.RawMessage {
		if s == "" {
			return json.RawMessage("null")
		}
		return json.RawMessage(s)
	}
	if configSecrets == nil {
		configSecrets = []string{}
	}
	if resultSecrets == nil {
		resultSecrets = []string{}
	}
	b, err := json.Marshal(map[string]any{
		"v": 1, "exportId": testExportID, "scanId": testScanID, "part": 3, "writeId": "3f2a9c1e",
		"schemas":     map[string]any{"analysisConfig": orNull(analysisConfig), "result": orNull(result)},
		"secretPaths": map[string]any{"analysisConfig": configSecrets, "result": resultSecrets},
		"limits":      limits,
		"metadata":    map[string]any{"formatVersion": 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func testHeader(t testing.TB, analysisConfig, result string, configSecrets, resultSecrets []string, limits Limits) Header {
	t.Helper()
	h, err := ParseHeader(headerLine(t, analysisConfig, result, configSecrets, resultSecrets, limits))
	if err != nil {
		t.Fatal(err)
	}
	return h
}

// fileID returns a lowercase uuid v4 for seq and index n.
func fileID(seq, n int) string {
	return fmt.Sprintf("%08x-0000-4000-8000-%012x", seq, n)
}

// analysisRow returns the row line of an analysis as the orchestrator sends it: the masked API representation
// without userId, `files[]` with `path`. mod changes the decoded row before it is encoded.
func analysisRow(seq int, config, result any, mod func(map[string]any)) string {
	row := map[string]any{
		"id":      fmt.Sprintf("%s-%d", testScanID, seq),
		"scanId":  testScanID,
		"seq":     seq,
		"round":   1,
		"status":  "succeeded",
		"attempt": 1,
		"attempts": []any{map[string]any{
			"attempt": 1, "round": 1, "executionId": testExecID, "workerId": "w-1", "nodeId": "builtin",
			"startedAt": "2026-12-17T10:00:00.000Z", "finishedAt": "2026-12-17T10:00:01.250Z", "durationMs": 1250,
			"error": nil, "logTail": "",
		}},
		"files": []any{map[string]any{
			"id": fileID(seq, 0), "name": "report.json", "size": 12, "sha256": strings.Repeat("ab", 32),
			"contentType": "application/json", "path": fmt.Sprintf("files/%d/%s/report.json", seq, fileID(seq, 0)),
		}},
		"logTail": "done\n",
		"timings": map[string]any{
			"scheduledAt": "2026-12-17T09:59:59.000Z", "startedAt": "2026-12-17T10:00:00.000Z",
			"finishedAt": "2026-12-17T10:00:01.250Z", "durationMs": 1250,
		},
		"workerId":    "w-1",
		"nodeId":      "builtin",
		"executionId": testExecID,
		"createdAt":   "2026-12-17T09:59:58.000Z",
		"updatedAt":   "2026-12-17T10:00:01.300Z",
	}
	if config != nil {
		row["config"] = config
	}
	if result != nil {
		row["result"] = result
	}
	if mod != nil {
		mod(row)
	}
	b, err := json.Marshal(row)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// written is the output of one WritePart run.
type written struct {
	analyses, files []byte
	res             Result
	err             error
	events          []Event
}

func writeLines(t testing.TB, h Header, lines ...string) written {
	t.Helper()
	var a, f bytes.Buffer
	var w written
	in := strings.Join(lines, "\n")
	if len(lines) > 0 {
		in += "\n"
	}
	w.res, w.err = WritePart(context.Background(), h, strings.NewReader(in), &a, &f, func(e Event) { w.events = append(w.events, e) })
	w.analyses, w.files = a.Bytes(), f.Bytes()
	return w
}

func openParquet(t testing.TB, data []byte) *parquet.File {
	t.Helper()
	f, err := parquet.OpenFile(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	return f
}

// readMaps reads every row of a Parquet file as a map.
func readMaps(t testing.TB, data []byte) []map[string]any {
	t.Helper()
	r := parquet.NewReader(bytes.NewReader(data))
	defer r.Close()
	var out []map[string]any
	for {
		m := map[string]any{}
		if err := r.Read(&m); err != nil {
			break
		}
		out = append(out, m)
	}
	return out
}

// schemaString prints the Parquet schema of a file.
func schemaString(t testing.TB, data []byte) string {
	t.Helper()
	return openParquet(t, data).Schema().String()
}

func readTestdata(t testing.TB, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func mustJSON(t testing.TB, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// readRepoFile reads a file of the repository (path relative to its root).
func readRepoFile(t testing.TB, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", filepath.FromSlash(path)))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// writerSchemaDef compiles $defs/<def> of schemas/export-writer.schema.json.
func writerSchemaDef(t testing.TB, def string) *schema.Schema {
	t.Helper()
	doc, err := schema.ParseJSON(readRepoFile(t, WriterSchemaPath))
	if err != nil {
		t.Fatal(err)
	}
	doc.(map[string]any)["$ref"] = "#/$defs/" + def
	s, err := schema.CompileValue(doc)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// validate validates the JSON encoding of v against s.
func validate(t testing.TB, s *schema.Schema, v any) []schema.Issue {
	t.Helper()
	instance, err := schema.ParseJSON([]byte(mustJSON(t, v)))
	if err != nil {
		t.Fatal(err)
	}
	return s.Validate(instance)
}
