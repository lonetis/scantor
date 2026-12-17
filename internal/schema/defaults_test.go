package schema

import (
	"reflect"
	"testing"
)

func TestResolveLocalRef(t *testing.T) {
	doc, err := ParseJSON([]byte(`{
		"$defs": {
			"FileRef": {"type": "object", "x-scantor": "file"},
			"a/b": {"type": "string"},
			"t~n": {"type": "integer"},
			"sp ace": {"type": "boolean"}
		},
		"properties": {"list": {"prefixItems": [{"type": "null"}, {"type": "number"}]}}
	}`))
	if err != nil {
		t.Fatal(err)
	}
	root := doc.(map[string]any)
	defs := root["$defs"].(map[string]any)
	for _, tc := range []struct {
		ref  string
		want any
	}{
		{"#", root},
		{"#/$defs/FileRef", defs["FileRef"]},
		{"#/$defs/a~1b", defs["a/b"]},
		{"#/$defs/t~0n", defs["t~n"]},
		{"#/$defs/sp%20ace", defs["sp ace"]},
		{"#/properties/list/prefixItems/1", map[string]any{"type": "number"}},
	} {
		got, ok := ResolveLocalRef(root, tc.ref)
		if !ok || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: %v %v, want %v", tc.ref, got, ok, tc.want)
		}
	}
	for _, ref := range []string{
		"", "https://example.com/schema.json", "other.json#/$defs/FileRef", "#anchor", "#/$defs/Missing",
		"#/properties/list/prefixItems/2", "#/properties/list/prefixItems/-1", "#/properties/list/prefixItems/x",
		"#/$defs/FileRef/type/deeper", "#/$defs/%zz",
	} {
		if got, ok := ResolveLocalRef(root, ref); ok {
			t.Errorf("%q resolved to %v", ref, got)
		}
	}
}
