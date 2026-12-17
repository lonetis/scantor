package exporttables

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestParseHeader(t *testing.T) {
	h := testHeader(t, listConfigSchema, "", []string{"/token"}, nil, testLimits())
	if h.V != 1 || h.ExportID != testExportID || h.ScanID != testScanID || h.Part != 3 || h.WriteID != "3f2a9c1e" ||
		h.Metadata.FormatVersion != 1 || h.Limits != testLimits() {
		t.Fatalf("%+v", h)
	}
	if h.Schemas.Result != nil || h.Schemas.AnalysisConfig == nil || h.Schemas.AnalysisConfig.Root["type"] != "object" {
		t.Fatalf("schemas %+v", h.Schemas)
	}
	if !reflect.DeepEqual(h.SecretPaths, HeaderSecretPaths{AnalysisConfig: []string{"/token"}, Result: []string{}}) {
		t.Fatalf("secret paths %+v", h.SecretPaths)
	}
	// The schema's key order survives the header.
	if got := h.Schemas.AnalysisConfig.keys(h.Schemas.AnalysisConfig.Root["properties"].(map[string]any)); !reflect.DeepEqual(got, []string{"item", "index"}) {
		t.Fatalf("key order %q", got)
	}

	// The example of the writer schema is a valid header.
	raw := readRepoFile(t, WriterSchemaPath)
	var doc struct{ Examples []json.RawMessage }
	if err := json.Unmarshal(raw, &doc); err != nil || len(doc.Examples) == 0 {
		t.Fatal(err)
	}
	if _, err := ParseHeader(doc.Examples[0]); err != nil {
		t.Fatal(err)
	}

	valid := string(headerLine(t, listConfigSchema, "", nil, nil, testLimits()))
	for _, tc := range []struct {
		line, want string
	}{
		{"", "not valid JSON"},
		{"[]", "invalid header"},
		{strings.Replace(valid, `"v":1`, `"v":2`, 1), "invalid header"},
		{strings.Replace(valid, `"writeId":"3f2a9c1e"`, `"writeId":"3F2A9C1E"`, 1), "writeId"},
		{strings.Replace(valid, `"part":3`, `"part":10000`, 1), "part"},
		{strings.Replace(valid, `"maxDepth":16`, `"maxDepth":0`, 1), "maxDepth"},
		{strings.Replace(valid, `"v":1`, `"v":1,"extra":true`, 1), "extra"},
		{strings.Replace(valid, `"result":null`, `"result":[]`, 1), "result"},
		{strings.Replace(valid, `"secretPaths":{"analysisConfig":[]`, `"secretPaths":{"analysisConfig":["token"]`, 1), "secretPaths"},
		{strings.Replace(valid, `"exportId":"`+testExportID+`"`, `"exportId":"x"`, 1), "exportId"},
		{valid + " {}", "not valid JSON"},
		{strings.Repeat(" ", MaxHeaderBytes+1), "limit"},
	} {
		if _, err := ParseHeader([]byte(tc.line)); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%.60s: %v, want %q", tc.line, err, tc.want)
		}
	}
}
