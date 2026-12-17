package exporttables

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lonetis/scantor/internal/schema"
)

var update = flag.Bool("update", false, "rewrite the golden files of testdata/plan")

// render prints a column tree compactly: scalars by type (`string*` is dictionary-encoded), `secret`, `json(reason)`,
// `fileref`, `struct{a:T,b:T}`, `list<T>`, `map<T>`.
func render(c *Column) string {
	switch {
	case c.Source == SourceSecret:
		return "secret"
	case c.FileRef:
		return "fileref"
	}
	switch c.Type {
	case TypeJSON:
		if c.Reason != "" {
			return "json(" + string(c.Reason) + ")"
		}
		return "json"
	case TypeStruct:
		parts := make([]string, len(c.Fields))
		for i, f := range c.Fields {
			parts[i] = f.Name + ":" + render(f)
		}
		return "struct{" + strings.Join(parts, ",") + "}"
	case TypeList:
		return "list<" + render(c.Element) + ">"
	case TypeMap:
		return "map<" + render(c.Value) + ">"
	case TypeString:
		if c.Dictionary {
			return "string*"
		}
	}
	return string(c.Type)
}

func mustSchema(t testing.TB, raw string) *Schema {
	t.Helper()
	s, err := ParseSchema([]byte(raw))
	if err != nil {
		t.Fatalf("%s: %v", raw, err)
	}
	return s
}

func TestPlanRules(t *testing.T) {
	obj := func(props string) string { return `{"type":"object","properties":{` + props + `}}` }
	// name returns a property name of n bytes; long names test the pointer bound (MaxPointerBytes).
	name := func(c string, n int) string { return strings.Repeat(c, n) }
	a600, b600 := name("a", 600), name("b", 600)
	for _, tc := range []struct {
		rule, schema string
		secrets      []string
		limits       func(*Limits)
		want         string
		paths        []string
	}{
		// R0: secret pointers, `*` for map values and items; "" makes the root JSON.
		{rule: "R0", schema: obj(`"token":{"type":"integer"},"auth":{"type":"object","additionalProperties":{"type":"object","properties":{"password":{"type":"integer"}}}}`),
			secrets: []string{"/token", "/auth/*/password"}, want: "struct{token:secret,auth:map<struct{password:secret}>}"},
		{rule: "R0", schema: obj(`"keys":{"type":"array","items":{"type":"object","properties":{"k":{"type":"string"}}}}`),
			secrets: []string{"/keys/*"}, want: "struct{keys:list<secret>}"},
		{rule: "R0", schema: obj(`"a":{"type":"integer"}`), secrets: []string{"/b", "not a pointer"}, want: "struct{a:int64}"},
		{rule: "R0", schema: obj(`"a":{"type":"integer"}`), secrets: []string{""}, want: "json(secretRoot)"},
		// R1: FileRef directly and through $ref.
		{rule: "R1", schema: `{"$defs":{"F":{"type":"object","x-scantor":"file","properties":{"other":{"type":"boolean"}}}},"type":"object","properties":{"a":{"$ref":"#/$defs/F"},"b":{"type":["object","null"],"x-scantor":"file"},"c":{"type":"array","items":{"$ref":"#/$defs/F"}}}}`,
			want: "struct{a:fileref,b:fileref,c:list<fileref>}"},
		// R2: nullable forms; null alone is JSON.
		{rule: "R2", schema: obj(`"a":{"type":["string","null"]},"b":{"anyOf":[{"type":"integer"},{"type":"null"}]},"c":{"oneOf":[{"type":"null"},{"$ref":"#/properties/a"}]},"d":{"type":"null"},"e":{"anyOf":[{"type":"null"}]},"f":{"type":["null"]}`),
			want: "struct{a:string,b:int64,c:string,d:json(nullOnly),e:json(nullOnly),f:json(nullOnly)}", paths: []string{"/d", "/e", "/f"}},
		// R3: scalars; date-time stays text; integer or number is double.
		{rule: "R3", schema: obj(`"s":{"type":"string","format":"date-time"},"i":{"type":"integer"},"n":{"type":"number"},"b":{"type":"boolean"},"x":{"type":["integer","number"]}`),
			want: "struct{s:string,i:int64,n:double,b:boolean,x:double}"},
		// R4: enum and const by their members.
		{rule: "R4", schema: obj(`"s":{"enum":["a","b",null]},"i":{"type":"integer","enum":[1,2]},"d":{"enum":[1,2.5]},"b":{"enum":[true]},"c":{"type":"string","const":"goto"},"m":{"enum":["a",1]},"o":{"enum":[{"a":1}]},"big":{"enum":[9223372036854775808]},"e":{"enum":"x"},"n":{"const":null}`),
			want:  "struct{s:string*,i:int64,d:double,b:boolean,c:string*,m:json(mixedEnum),o:json(mixedEnum),big:double,e:json(unsupported),n:json(nullOnly)}",
			paths: []string{"/e", "/m", "/n", "/o"}},
		// R5: properties in declaration order, whatever additionalProperties is (absent, true, false).
		{rule: "R5", schema: `{"type":"object","properties":{"zeta":{"type":"string"},"alpha":{"type":"object","additionalProperties":false,"properties":{"y":{"type":"string"},"x":{"type":"integer"}}},"mid":{"type":"object","additionalProperties":true,"properties":{"q":{"type":"boolean"}}}}}`,
			want: "struct{zeta:string,alpha:struct{y:string,x:int64},mid:struct{q:boolean}}"},
		{rule: "R5", schema: `{"properties":{"a~b/c":{"type":"string"}}}`, want: "struct{a~b/c:string}"},
		// R6: properties next to an additionalProperties schema or other property keywords.
		{rule: "R6", schema: obj(`"a":{"type":"object","properties":{"x":{"type":"string"}},"additionalProperties":{"type":"string"}},"b":{"type":"object","properties":{"x":{"type":"string"}},"patternProperties":{"^y":{"type":"string"}}},"c":{"properties":{"x":{"type":"string"}},"propertyNames":{"maxLength":3}},"d":{"properties":{"x":{"type":"string"}},"unevaluatedProperties":false}`),
			want: "struct{a:json(openObject),b:json(openObject),c:json(openObject),d:json(openObject)}", paths: []string{"/a", "/b", "/c", "/d"}},
		// R7: maps of additionalProperties (also zod records with propertyNames); JSON values make the map open.
		{rule: "R7", schema: obj(`"h":{"type":"object","additionalProperties":{"type":"string"}},"z":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":"string"}},"s":{"additionalProperties":{"type":"object","properties":{"x":{"type":"integer"}}}},"u":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{}},"p":{"type":"object","patternProperties":{"^a":{"type":"string"}},"additionalProperties":{"type":"string"}}`),
			want: "struct{h:map<string>,z:map<string>,s:map<struct{x:int64}>,u:json(openObject),p:json(openObject)}", paths: []string{"/p", "/u"}},
		// R8: open objects.
		{rule: "R8", schema: obj(`"a":{"type":"object"},"b":{"type":"object","additionalProperties":true},"c":{"type":"object","properties":{},"additionalProperties":false}`),
			want: "struct{a:json(openObject),b:json(openObject),c:json(openObject)}", paths: []string{"/a", "/b", "/c"}},
		// R9: arrays of items; tuples and arrays without an items schema are JSON.
		{rule: "R9", schema: obj(`"l":{"type":"array","items":{"type":"integer"}},"t":{"type":"array","prefixItems":[{"type":"string"}],"items":false},"f":{"type":"array","items":false},"m":{"type":"array"},"c":{"contains":{"type":"string"}},"a":{"items":{}}`),
			want:  "struct{l:list<int64>,t:json(tuple),f:json(tuple),m:json(tuple),c:json(tuple),a:list<json(unsupported)>}",
			paths: []string{"/a/*", "/c", "/f", "/m", "/t"}},
		// R10: unions merge structs and numbers; anything else is JSON.
		{rule: "R10", schema: obj(`"steps":{"type":"array","items":{"oneOf":[{"type":"object","properties":{"action":{"type":"string","const":"goto"},"url":{"type":"string"}}},{"type":"object","properties":{"action":{"type":"string","const":"click"},"locator":{"type":"object","properties":{"role":{"type":"string"}}}}}]}},"n":{"anyOf":[{"type":"integer"},{"type":"number"}]},"s":{"anyOf":[{"type":"string"},{"enum":["a"]}]},"v":{"anyOf":[{"type":"string"},{"type":"integer"}]},"w":{"anyOf":[{"properties":{"a":{"type":"string"}}},{"properties":{"a":{"type":"integer"},"b":{"type":"integer"}}}]},"x":{"anyOf":[{"properties":{"a":{"type":"integer"}}},{"properties":{"a":{"type":"number"}}}]},"y":{"anyOf":[{"properties":{"a":{"type":"string"}}},{"type":"string"}]},"z":{"anyOf":[{"properties":{"a":{"type":"string"}}},{"properties":{"A":{"type":"string"}}}]},"l":{"anyOf":[{"type":"array","items":{"type":"integer"}},{"type":"array","items":{"type":"number"}},{"type":"null"}]}`),
			want:  "struct{steps:list<struct{action:string*,url:string,locator:struct{role:string}}>,n:double,s:string,v:json(mixedUnion),w:struct{a:json(mixedUnion),b:int64},x:struct{a:double},y:json(mixedUnion),z:json(mixedUnion),l:list<double>}",
			paths: []string{"/v", "/w/a", "/y", "/z"}},
		// R10: branches that map a field to JSON for the same rule keep it (its reason too); other reasons differ.
		{rule: "R10", schema: obj(`"m":{"anyOf":[{"properties":{"k":{"const":"a"},"meta":{"type":"object"}}},{"properties":{"k":{"const":"b"},"meta":{"type":"object"},"tags":{"type":"array","items":{}}}},{"properties":{"tags":{"type":"array","items":{}}}}]},"o":{"oneOf":[{"type":"object"},{"type":"object","additionalProperties":true}]},"r":{"anyOf":[{"type":"object"},{"type":"array"}]},"s":{"anyOf":[{"properties":{"a":{}}},{"properties":{"a":{"type":"object"}}}]}`),
			want:  "struct{m:struct{k:string*,meta:json(openObject),tags:list<json(unsupported)>},o:json(openObject),r:json(mixedUnion),s:struct{a:json(mixedUnion)}}",
			paths: []string{"/m/meta", "/m/tags/*", "/o", "/r", "/s/a"}},
		// R11: allOf of one schema is that schema; more is JSON; not and if/then next to a type are ignored.
		{rule: "R11", schema: `{"$defs":{"A":{"type":"object","properties":{"x":{"type":"string"}}}},"type":"object","properties":{"a":{"allOf":[{"$ref":"#/$defs/A"}],"description":"wrapped"},"b":{"allOf":[{"type":"string"},{"minLength":1}]},"c":{"type":"string","not":{"const":"x"}},"d":{"not":{"type":"string"}},"e":{"type":"integer","if":{"minimum":0},"then":{"maximum":9}},"f":{"if":{"type":"string"},"then":{"minLength":1}}}}`,
			want: "struct{a:struct{x:string},b:json(unsupported),c:string,d:json(unsupported),e:int64,f:json(unsupported)}", paths: []string{"/b", "/d", "/f"}},
		// R12: local references; recursion, remote and dangling references are JSON.
		{rule: "R12", schema: `{"$defs":{"Node":{"type":"object","properties":{"v":{"type":"string"},"next":{"$ref":"#/$defs/Node"},"kids":{"type":"array","items":{"$ref":"#/$defs/Node"}}}},"a b":{"type":"boolean"}},"$ref":"#/$defs/Node"}`,
			want: "struct{v:string,next:json(recursive),kids:list<json(recursive)>}", paths: []string{"/kids/*", "/next"}},
		{rule: "R12", schema: `{"$defs":{"a b":{"type":"boolean"},"x/y":{"type":"integer"}},"type":"object","properties":{"r":{"$ref":"https://example.com/s.json"},"d":{"$ref":"#/$defs/Missing"},"s":{"$ref":"#/$defs/a%20b"},"t":{"$ref":"#/$defs/x~1y"},"u":{"$ref":"other.json#/x"}}}`,
			want: "struct{r:json(remoteRef),d:json(unsupported),s:boolean,t:int64,u:json(remoteRef)}", paths: []string{"/d", "/r", "/u"}},
		// R13: anything else.
		{rule: "R13", schema: obj(`"a":{},"b":true,"c":false,"d":{"type":["string","integer"]},"e":{"description":"x"},"f":{"type":"widget"}`),
			want:  "struct{a:json(unsupported),b:json(unsupported),c:json(unsupported),d:json(unsupported),e:json(unsupported),f:json(unsupported)}",
			paths: []string{"/a", "/b", "/c", "/d", "/e", "/f"}},
		// R14: depth, leaves, names.
		{rule: "R14", schema: obj(`"a":{"type":"object","properties":{"b":{"type":"object","properties":{"c":{"type":"object","properties":{"d":{"type":"string"}}}}}}}`),
			limits: func(l *Limits) { l.MaxDepth = 2 }, want: "struct{a:struct{b:struct{c:json(tooDeep)}}}", paths: []string{"/a/b/c"}},
		{rule: "R14", schema: obj(`"a":{"type":"string"},"b":{"type":"object","additionalProperties":{"type":"string"}}`),
			limits: func(l *Limits) { l.MaxLeafColumns = 2 }, want: "json(tooManyLeaves)"},
		{rule: "R14", schema: obj(`"a":{"type":"string"},"b":{"type":"object","additionalProperties":{"type":"string"}}`),
			limits: func(l *Limits) { l.MaxLeafColumns = 3 }, want: "struct{a:string,b:map<string>}"},
		{rule: "R14", schema: obj(`"x":{"type":"object","properties":{"a":{"type":"string"},"A":{"type":"string"}}},"y":{"type":"object","properties":{"":{"type":"string"}}}`),
			want: "struct{x:json(caseCollision),y:json(emptyName)}", paths: []string{"/x", "/y"}},
		// R14: a property, item or map value whose pointer would pass MaxPointerBytes makes its object, list or map JSON;
		// `~` and `/` count escaped.
		{rule: "R14", schema: obj(`"` + a600 + `":{"type":"object","properties":{"` + b600 + `":{"type":"string"}}},"c":{"type":"string"}`),
			want: "struct{" + a600 + ":json(tooDeep),c:string}", paths: []string{"/" + a600}},
		{rule: "R14", schema: obj(`"` + name("n", 1023) + `":{"type":"string"}`), want: "struct{" + name("n", 1023) + ":string}"},
		{rule: "R14", schema: obj(`"` + name("n", 1024) + `":{"type":"string"}`), want: "json(tooDeep)"},
		{rule: "R14", schema: obj(`"` + name("~/", 256) + `":{"type":"string"}`), want: "json(tooDeep)"},
		{rule: "R14", schema: obj(`"` + name("l", 1021) + `":{"type":"array","items":{"type":"string"}},"` + name("L", 1022) + `":{"type":"array","items":{"type":"string"}},` +
			`"` + name("m", 1021) + `":{"additionalProperties":{"type":"string"}},"` + name("M", 1022) + `":{"additionalProperties":{"type":"string"}},` +
			`"` + name("f", 1011) + `":{"x-scantor":"file"},"` + name("F", 1012) + `":{"x-scantor":"file"}`),
			want: "struct{" + name("l", 1021) + ":list<string>," + name("L", 1022) + ":json(tooDeep)," + name("m", 1021) + ":map<string>," +
				name("M", 1022) + ":json(tooDeep)," + name("f", 1011) + ":fileref," + name("F", 1012) + ":json(tooDeep)}",
			paths: []string{"/" + name("F", 1012), "/" + name("L", 1022), "/" + name("M", 1022)}},
		// The root maps like any node.
		{rule: "root", schema: `{"type":"object","additionalProperties":{"type":"integer"}}`, want: "map<int64>"},
		{rule: "root", schema: `{"type":"object","properties":{},"additionalProperties":false}`, want: "json(openObject)"},
	} {
		limits := testLimits()
		if tc.limits != nil {
			tc.limits(&limits)
		}
		c, info := Plan(mustSchema(t, tc.schema), tc.secrets, limits)
		if got := render(c); got != tc.want {
			t.Errorf("%s %s:\n got %s\nwant %s", tc.rule, tc.schema, got, tc.want)
			continue
		}
		wantMode := ModeTyped
		if c.Type == TypeJSON {
			wantMode = ModeJSON
		}
		paths := tc.paths
		if paths == nil {
			paths = []string{}
		}
		if info.Mode != wantMode || !reflect.DeepEqual(info.JSONPaths, paths) {
			t.Errorf("%s %s: mode %s paths %q, want %s %q", tc.rule, tc.want, info.Mode, info.JSONPaths, wantMode, paths)
		}
		if wantMode == ModeJSON && (len(info.Warnings) != 1 || info.Warnings[0] != (Warning{Pointer: "", Reason: c.Reason})) {
			t.Errorf("%s %s: warnings %+v", tc.rule, tc.want, info.Warnings)
		}
		if wantMode == ModeTyped && len(info.Warnings) != len(slices.Compact(slices.Clone(info.JSONPaths))) {
			t.Errorf("%s %s: warnings %+v", tc.rule, tc.want, info.Warnings)
		}
	}
}

// TestPlanWorkBound maps references that fan out without recursion: the root becomes JSON quickly instead of
// expanding 10^8 nodes.
func TestPlanWorkBound(t *testing.T) {
	var defs []string
	for i := range 8 {
		var props []string
		for j := range 10 {
			props = append(props, fmt.Sprintf(`"p%d":{"$ref":"#/$defs/d%d"}`, j, i+1))
		}
		defs = append(defs, fmt.Sprintf(`"d%d":{"type":"object","properties":{%s}}`, i, strings.Join(props, ",")))
	}
	defs = append(defs, `"d8":{"type":"string"}`)
	start := time.Now()
	c, info := Plan(mustSchema(t, `{"$defs":{`+strings.Join(defs, ",")+`},"$ref":"#/$defs/d0"}`), nil, testLimits())
	if render(c) != "json(tooManyLeaves)" || info.Mode != ModeJSON || time.Since(start) > 5*time.Second {
		t.Fatalf("%s %+v after %s", render(c), info, time.Since(start))
	}
}

// TestPlanReportBound maps a tree whose report (tree, warnings and jsonPaths, JSON-encoded) would pass
// MaxReportBytes: the root is JSON as a whole. Below the bound the estimate is never smaller than the encoding.
func TestPlanReportBound(t *testing.T) {
	doc := func(fields int) string {
		var props, leaves []string
		for i := range fields {
			props = append(props, fmt.Sprintf(`"%s%d":{"$ref":"#/$defs/D"}`, strings.Repeat("n", 1000), i))
		}
		for i := range 100 {
			leaves = append(leaves, fmt.Sprintf(`"p%d":{"type":"string"}`, i))
		}
		return `{"$defs":{"D":{"type":"object","properties":{` + strings.Join(leaves, ",") + `}}},"type":"object","properties":{` + strings.Join(props, ",") + `}}`
	}
	c, info := Plan(mustSchema(t, doc(10)), nil, testLimits())
	if render(c) != "json(tooManyLeaves)" || info.Mode != ModeJSON {
		t.Fatalf("1000 leaves with long pointers: %.80s", render(c))
	}
	c, info = Plan(mustSchema(t, doc(8)), nil, testLimits())
	if c.Type != TypeStruct || c.leaves() != 800 {
		t.Fatalf("800 leaves: %.80s", render(c))
	}
	got := len(mustJSON(t, c.Node())) + len(mustJSON(t, info.Warnings)) + len(mustJSON(t, info.JSONPaths))
	if bound := reportBytes(c, 0); got > bound || bound > MaxReportBytes {
		t.Fatalf("encoded %d, estimated %d", got, bound)
	}
	// The estimate counts the escapes of encoding/json at their longest.
	for s, want := range map[string]int{"ab": 2, `"\`: 4, "<>&": 18, "\x00\n": 12, "é": 2, "\u2028": 6, "\xff": 6} {
		if got := jsonStringBytes(s); got != want {
			t.Errorf("jsonStringBytes(%q) = %d, want %d", s, got, want)
		}
	}
}

// TestPlanMemory parses and maps schemas with long paths: memory stays linear in the document. It used to keep a
// pointer string per object and per node, quadratic in the length of a property name.
func TestPlanMemory(t *testing.T) {
	object := func(props []string) string {
		return `{"type":"object","properties":{` + strings.Join(props, ",") + `}}`
	}
	strs := func(n int, name func(i int) string) []string {
		props := make([]string, n)
		for i := range props {
			props[i] = `"` + name(i) + `":{"type":"string"}`
		}
		return props
	}
	short := func(i int) string { return fmt.Sprintf("s%d", i) }
	below := func(parent string, n int) string {
		return object([]string{`"` + parent + `":` + object(strs(n, short))})
	}
	chain := `{"type":"string"}`
	for range 2000 {
		chain = object([]string{`"` + strings.Repeat("k", 250) + `":` + chain})
	}
	for name, raw := range map[string]string{
		"a long name over many fields": below(strings.Repeat("x", 120_000), 5_900),
		"a name within the bound":      below(strings.Repeat("x", 1_000), 5_900),
		"a deep chain of long names":   chain,
		"many long names":              object(strs(500, func(i int) string { return fmt.Sprintf("%d%s", i, strings.Repeat("z", 2_000)) })),
		"fan-out below a long name": `{"$defs":{"D":` + object(strs(1_000, short)) + `},"type":"object","properties":{"` +
			strings.Repeat("x", 1_000) + `":{"type":"array","items":{"$ref":"#/$defs/D"}}}}`,
	} {
		var before, after runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&before)
		s, err := ParseSchema([]byte(raw))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		Plan(s, nil, testLimits())
		runtime.ReadMemStats(&after)
		if alloc, bound := after.TotalAlloc-before.TotalAlloc, 100*uint64(len(raw))+16<<20; alloc > bound {
			t.Errorf("%s: %d bytes allocated for a schema of %d bytes", name, alloc, len(raw))
		}
	}
}

// TestParseSchema decodes like schema.ParseJSON (numbers as json.Number, the last duplicate wins, invalid UTF-8
// replaced) and keeps the first position of a duplicate key.
func TestParseSchema(t *testing.T) {
	docs := []string{`{"a":1,"b":{"x":[1.50,true,null,"\u00e9\ud800` + "\xff" + `"]},"a":{"y":1e400,"x":-0},"c":[],"d":{}}`}
	files, _ := filepath.Glob(filepath.Join("testdata", "plan", "*.json"))
	for _, file := range files {
		var gc goldenCase
		if err := json.Unmarshal(readTestdata(t, filepath.Join("plan", filepath.Base(file))), &gc); err != nil {
			t.Fatal(err)
		}
		if string(gc.Schema) != "null" {
			docs = append(docs, string(gc.Schema))
		}
	}
	for _, raw := range docs {
		s, err := ParseSchema([]byte(raw))
		if err != nil {
			t.Fatalf("%.60s: %v", raw, err)
		}
		want, err := schema.ParseJSON([]byte(raw))
		if err != nil || !reflect.DeepEqual(any(s.Root), want) {
			t.Fatalf("%.60s:\n got %#v\nwant %#v (%v)", raw, s.Root, want, err)
		}
	}
	s := mustSchema(t, docs[0])
	if got := s.keys(s.Root); !reflect.DeepEqual(got, []string{"a", "b", "c", "d"}) {
		t.Fatalf("keys %q", got)
	}
	for _, raw := range []string{``, `[]`, `"x"`, `{"a":1} {}`, `{"a":}`, `{"a":1`} {
		if _, err := ParseSchema([]byte(raw)); err == nil {
			t.Errorf("%q must fail", raw)
		}
	}
}

func TestPlanNoSchema(t *testing.T) {
	c, info := Plan(nil, []string{"/a"}, testLimits())
	if render(c) != "json(noSchema)" || info.Mode != ModeJSON || !reflect.DeepEqual(info.Warnings, []Warning{{Pointer: "", Reason: ReasonNoSchema}}) {
		t.Fatalf("%s %+v", render(c), info)
	}
}

// TestPlanPointers checks the pointers of the tree: escaped names, `*` for items and map values, the root "".
func TestPlanPointers(t *testing.T) {
	c, _ := Plan(mustSchema(t, `{"type":"object","properties":{"a/b":{"type":"array","items":{"type":"object","additionalProperties":{"type":"object","properties":{"x~":{}}}}}}}`), nil, testLimits())
	var got []string
	var walk func(*Column)
	walk = func(c *Column) {
		got = append(got, *c.Pointer+" "+string(c.Type))
		for _, f := range c.Fields {
			walk(f)
		}
		if c.Element != nil {
			walk(c.Element)
		}
		if c.Value != nil {
			walk(c.Value)
		}
	}
	walk(c)
	want := []string{" struct", "/a~1b list", "/a~1b/* map", "/a~1b/*/* struct", "/a~1b/*/*/x~0 json"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%q", got)
	}
}

// TestPlanKeyOrder checks that struct fields follow the document's key order, through $ref and anyOf, and fall back
// to sorted names for a document built in Go.
func TestPlanKeyOrder(t *testing.T) {
	s := mustSchema(t, `{"$defs":{"D":{"properties":{"z":{"type":"string"},"y":{"type":"string"}}}},"properties":{"b":{"$ref":"#/$defs/D"},"a":{"anyOf":[{"properties":{"q":{"type":"string"},"p":{"type":"string"}}},{"type":"null"}]}}}`)
	c, _ := Plan(s, nil, testLimits())
	if got := render(c); got != "struct{b:struct{z:string,y:string},a:struct{q:string,p:string}}" {
		t.Fatal(got)
	}
	c, _ = Plan(&Schema{Root: s.Root}, nil, testLimits())
	if got := render(c); got != "struct{a:struct{p:string,q:string},b:struct{y:string,z:string}}" {
		t.Fatal(got)
	}
}

// TestPlanDeterministic plans the same document twice.
func TestPlanDeterministic(t *testing.T) {
	raw := readTestdata(t, "plan/login-monitor-result.json")
	var gc goldenCase
	if err := json.Unmarshal(raw, &gc); err != nil {
		t.Fatal(err)
	}
	a, _ := Plan(mustSchema(t, string(gc.Schema)), gc.SecretPaths, testLimits())
	b, _ := Plan(mustSchema(t, string(gc.Schema)), gc.SecretPaths, testLimits())
	if mustJSON(t, a.Node()) != mustJSON(t, b.Node()) {
		t.Fatal("two plans of one schema differ")
	}
}

// goldenCase is one file of testdata/plan: a schema with its secret pointers and the planned tree.
type goldenCase struct {
	Comment     string          `json:"$comment,omitempty"`
	Schema      json.RawMessage `json:"schema"`
	SecretPaths []string        `json:"secretPaths"`
	Expected    goldenExpected  `json:"expected"`
}

type goldenExpected struct {
	Mode      Mode       `json:"mode"`
	JSONPaths []string   `json:"jsonPaths"`
	Warnings  []Warning  `json:"warnings"`
	Tree      ColumnNode `json:"tree"`
}

// TestPlanGolden plans every schema of testdata/plan and compares the ColumnNode trees (go test -update rewrites
// them). Its schemas are the result and analysis config schemas of the example tasks files, origins and power, of the
// fixture schema-zoo and of a login-monitor-like task, as their connectors export them, plus one schema per rule.
func TestPlanGolden(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("testdata", "plan", "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no golden files: %v", err)
	}
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var gc goldenCase
		if err := json.Unmarshal(raw, &gc); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		var s *Schema
		if string(gc.Schema) != "null" {
			s = mustSchema(t, string(gc.Schema))
		}
		c, info := Plan(s, gc.SecretPaths, testLimits())
		got := goldenExpected{Mode: info.Mode, JSONPaths: info.JSONPaths, Warnings: info.Warnings, Tree: c.Node()}
		if *update {
			gc.Expected = got
			out, err := json.MarshalIndent(gc, "", "  ")
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(file, append(out, '\n'), 0o644); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if mustJSON(t, got) != mustJSON(t, gc.Expected) {
			t.Errorf("%s:\n got %s\nwant %s", file, mustJSON(t, got), mustJSON(t, gc.Expected))
		}
	}
}

func TestParseInt64(t *testing.T) {
	for text, want := range map[string]int64{
		"0": 0, "-0": 0, "1.0": 1, "1e3": 1000, "1E3": 1000, "-9223372036854775808": -9223372036854775808,
		"9223372036854775807": 9223372036854775807, "9007199254740993.0": 9007199254740993, "12.50e1": 125,
	} {
		if got, ok := parseInt64(text); !ok || got != want {
			t.Errorf("%s: %d %v", text, got, ok)
		}
	}
	for _, text := range []string{"1.5", "9223372036854775808", "-9223372036854775809", "1e1000000000", "1e-1000000000", "x", ""} {
		if got, ok := parseInt64(text); ok {
			t.Errorf("%s: %d", text, got)
		}
	}
}
