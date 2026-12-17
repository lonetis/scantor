package exporttables

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FuzzPlan maps arbitrary schemas: Plan never panics, its tree respects the limits, is deterministic, validates
// against the writer result's schema, stays within its report estimate and has a Parquet schema.
func FuzzPlan(f *testing.F) {
	files, _ := filepath.Glob(filepath.Join("testdata", "plan", "*.json"))
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			f.Fatal(err)
		}
		var gc goldenCase
		if err := json.Unmarshal(raw, &gc); err != nil {
			f.Fatal(err)
		}
		f.Add(string(gc.Schema), strings.Join(gc.SecretPaths, "\n"))
	}
	for _, s := range []string{`{}`, `{"$ref":"#"}`, `{"anyOf":[{"$ref":"#"},{"$ref":"#/anyOf/0"}]}`, `{"items":{"items":{"items":{"items":{"items":{"items":{}}}}}}}`,
		`{"properties":{"a":{"properties":{"b":{"additionalProperties":{"oneOf":[{"type":"integer"},{"type":"number"},{"type":"null"}]}}}}}}`,
		`{"allOf":[{"allOf":[{"$ref":"#/allOf/0"}]}]}`, `{"enum":[]}`, `{"type":[]}`, `{"properties":{"a":{"$ref":"#/properties"}}}`,
		`{"properties":{"` + strings.Repeat("a~/", 200) + `":{"properties":{"` + strings.Repeat("<\u2028", 100) + `":{"items":{"type":"string"}}}}}}`,
		`{"anyOf":[{"properties":{"d":{"type":"object"}}},{"properties":{"d":{"type":"object"},"e":{"items":{}}}}]}`} {
		f.Add(s, "")
	}
	nodeSchema, pointerSchema, reasonSchema := writerSchemaDef(f, "columnNode"), writerSchemaDef(f, "pointer"), writerSchemaDef(f, "jsonReason")
	f.Fuzz(func(t *testing.T, raw, secrets string) {
		s, err := ParseSchema([]byte(raw))
		if err != nil {
			return
		}
		limits := testLimits()
		limits.MaxDepth, limits.MaxLeafColumns = 4, 32
		pointers := strings.Split(secrets, "\n")
		c, info := Plan(s, pointers, limits)
		again, _ := Plan(s, pointers, limits)
		if mustJSON(t, c.Node()) != mustJSON(t, again.Node()) {
			t.Fatal("not deterministic")
		}
		// The tree and the warnings are valid parts of the writer result: names, pointers within MaxPointerBytes.
		c.Name = "result"
		if issues := validate(t, nodeSchema, c.Node()); len(issues) > 0 {
			t.Fatalf("%v: %s", issues, mustJSON(t, c.Node()))
		}
		for _, w := range info.Warnings {
			if issues := append(validate(t, pointerSchema, w.Pointer), validate(t, reasonSchema, w.Reason)...); len(issues) > 0 {
				t.Fatalf("%v: %+v", issues, w)
			}
		}
		if c.Type == TypeJSON {
			if info.Mode != ModeJSON {
				t.Fatal("mode")
			}
			return
		}
		if got, bound := len(mustJSON(t, c.Node()))+len(mustJSON(t, resultWarnings("result", info.Warnings)))+len(mustJSON(t, info.JSONPaths)), reportBytes(c, 0); got > bound || bound > MaxReportBytes {
			t.Fatalf("report of %d bytes, estimated %d", got, bound)
		}
		if c.leaves() > limits.MaxLeafColumns {
			t.Fatalf("%d leaves", c.leaves())
		}
		// A node below MaxDepth is JSON (tooDeep), except the fixed fields of a FileRef at MaxDepth.
		var walk func(c *Column, depth int, inFileRef bool)
		walk = func(c *Column, depth int, inFileRef bool) {
			if depth > limits.MaxDepth+1 || (depth > limits.MaxDepth && c.Type != TypeJSON && !inFileRef) {
				t.Fatalf("%s at depth %d", render(c), depth)
			}
			for _, f := range c.Fields {
				walk(f, depth+1, c.FileRef)
			}
			if c.Element != nil {
				walk(c.Element, depth+1, false)
			}
			if c.Value != nil {
				walk(c.Value, depth+1, false)
			}
		}
		walk(c, 0, false)
		root, _ := Plan(nil, nil, limits)
		root.Name = "config"
		newTable("analyses", analysesColumns(root, c))
	})
}

// fuzzResultSchema types the result of FuzzConvert with every kind of node.
const fuzzResultSchema = `{"type":"object","properties":{
	"s":{"type":"string"},"i":{"type":"integer"},"d":{"type":"number"},"b":{"type":"boolean"},"e":{"enum":["a","b"]},
	"o":{"type":"object","properties":{"x":{"type":"string"},"y":{"type":"array","items":{"type":"integer"}}}},
	"l":{"type":"array","items":{"type":"object","properties":{"k":{"type":"string"},"m":{"type":"object","additionalProperties":{"type":"array","items":{"type":"number"}}}}}},
	"m":{"type":"object","additionalProperties":{"type":"object","properties":{"z":{"type":"boolean"}}}},
	"j":{"type":"object"},"f":{"type":"object","x-scantor":"file"},"t":{"type":"string"}}}`

// FuzzConvert writes arbitrary row lines: WritePart never panics, fails only with an InputError, and every part it
// accepts reads back with the rows it reported.
func FuzzConvert(f *testing.F) {
	for _, line := range []string{
		analysisRow(0, map[string]any{"a": 1}, map[string]any{"s": "x", "i": 1, "l": []any{map[string]any{"k": "v", "m": map[string]any{"q": []any{1.5, nil}}}}}, nil),
		analysisRow(0, nil, map[string]any{"o": map[string]any{"y": []any{}}, "m": map[string]any{"a": nil, "b": map[string]any{"z": true}}, "t": "***"}, nil),
		analysisRow(0, nil, map[string]any{"i": "x", "l": "y", "m": []any{1}, "f": map[string]any{"id": 1}}, nil),
		analysisRow(0, nil, "text", nil),
		`{"id":`, `{}`, `[]`, `null`, "\x00", `{"seq":1e400}`,
	} {
		f.Add(line)
	}
	h := testHeader(f, "", fuzzResultSchema, nil, []string{"/t"}, testLimits())
	f.Fuzz(func(t *testing.T, line string) {
		if strings.ContainsAny(line, "\n") {
			return
		}
		var a, fl bytes.Buffer
		res, err := WritePart(context.Background(), h, strings.NewReader(line+"\n"), &a, &fl, nil)
		var ie *InputError
		if err != nil {
			if !errors.As(err, &ie) {
				t.Fatalf("%q: %v", line, err)
			}
			return
		}
		if got := int64(len(readMaps(t, a.Bytes()))); got != res.Rows || res.Rows != 1 {
			t.Fatalf("%q: read %d rows, wrote %d", line, got, res.Rows)
		}
		if got := int64(len(readMaps(t, fl.Bytes()))); got != res.Files {
			t.Fatalf("%q: read %d files rows, wrote %d", line, got, res.Files)
		}
	})
}
