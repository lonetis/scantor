package exporttables

import (
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io"
	"math/big"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/lonetis/scantor/internal/schema"
)

// Column mapping from JSON Schema (docs/data-model.md §4.14.2). Plan maps the analysis config schema (input mode) and
// the result schema (output mode) of the export's schema snapshot to typed Parquet column trees, rule by rule (R0–R14
// below); any node it cannot type becomes a JSON column with the reason of its rule, so Plan never fails. The tree
// depends only on the schema document, its key order and the secret pointers, so every part of an export gets the
// same Parquet schema.

// Mode is how a config or result root maps: a typed tree (plus its overflow column) or one JSON column.
type Mode string

// Column modes.
const (
	ModeTyped Mode = "typed"
	ModeJSON  Mode = "json"
)

// Limits are the bounds of one writer run, all from the header (schemas/export-writer.schema.json): the writer has no
// defaults of its own.
type Limits struct {
	// RowGroupRows closes an analyses row group after this many rows.
	RowGroupRows int64 `json:"rowGroupRows"`
	// RowGroupInputBytes closes an analyses row group after this many bytes of input row lines.
	RowGroupInputBytes int64 `json:"rowGroupInputBytes"`
	// FilesRowGroupRows closes a files row group after this many rows.
	FilesRowGroupRows int64 `json:"filesRowGroupRows"`
	// MaxLeafColumns is the most leaf columns one root may map to (R14 tooManyLeaves).
	MaxLeafColumns int `json:"maxLeafColumns"`
	// MaxDepth is the deepest node below a root that is typed (R14 tooDeep).
	MaxDepth int `json:"maxDepth"`
	// MaxLineBytes is the longest input line, the newline excluded.
	MaxLineBytes int `json:"maxLineBytes"`
}

// Warning names a schema node that became JSON.
type Warning struct {
	Pointer string `json:"pointer"`
	Reason  Reason `json:"reason"`
}

// PlanInfo is the mode of a root, the sorted paths of the JSON nodes inside a typed root and the warnings of every
// JSON node (the root included when the whole root is JSON).
type PlanInfo struct {
	Mode      Mode
	JSONPaths []string
	Warnings  []Warning
}

// Schema is a decoded JSON Schema document plus the key order of each of its objects: Go maps forget it, and struct
// fields follow the declaration order of `properties` (StructFieldOrder).
type Schema struct {
	Root map[string]any
	// order maps every non-empty object of the document (objectID) to its keys in document order.
	order map[uintptr][]string
}

// ParseSchema decodes a schema document as schema.ParseJSON does (numbers as json.Number, the last of duplicate names
// wins, invalid UTF-8 replaced) and records the key order of its objects in the same pass, keyed by the decoded
// objects themselves, so memory stays linear in len(raw) however long the paths are. raw must be a JSON object.
func ParseSchema(raw []byte) (*Schema, error) {
	d := orderDecoder{dec: jsontext.NewDecoder(bytes.NewReader(raw), decoderOptions...), order: map[uintptr][]string{}}
	v, err := d.value()
	if err != nil {
		return nil, err
	}
	if _, err := d.dec.ReadToken(); !errors.Is(err, io.EOF) {
		return nil, errors.New("unexpected data after the JSON value")
	}
	root, ok := v.(map[string]any)
	if !ok {
		return nil, errors.New("the schema must be a JSON object")
	}
	return &Schema{Root: root, order: d.order}, nil
}

// objectID identifies a decoded object: a Go map is a pointer to a header that never moves. An object that a later
// duplicate name replaced may be collected and its address reused, but every non-empty object records its keys when
// it is complete, after it was allocated, so the entry of a live one is always its own (keys skips empty objects).
func objectID(m map[string]any) uintptr { return reflect.ValueOf(m).Pointer() }

// orderDecoder decodes JSON values and records the key order of every object.
type orderDecoder struct {
	dec   *jsontext.Decoder
	order map[uintptr][]string
}

func (d *orderDecoder) value() (any, error) {
	tok, err := d.dec.ReadToken()
	if err != nil {
		return nil, err
	}
	switch tok.Kind() {
	case 'n':
		return nil, nil
	case 't', 'f':
		return tok.Bool(), nil
	case '"':
		return tok.String(), nil
	case '0':
		return json.Number(tok.String()), nil
	case '{':
		m := map[string]any{}
		var keys []string
		for {
			tok, err := d.dec.ReadToken()
			if err != nil {
				return nil, err
			}
			if tok.Kind() == '}' {
				break
			}
			key := tok.String()
			v, err := d.value()
			if err != nil {
				return nil, err
			}
			if _, dup := m[key]; !dup {
				keys = append(keys, key)
			}
			m[key] = v
		}
		if len(keys) > 0 {
			d.order[objectID(m)] = keys
		}
		return m, nil
	case '[':
		out := []any{}
		for d.dec.PeekKind() != ']' {
			v, err := d.value()
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		}
		if _, err := d.dec.ReadToken(); err != nil {
			return nil, err
		}
		return out, nil
	}
	return nil, fmt.Errorf("unexpected JSON token %s", tok.Kind())
}

// keys returns the keys of the object m in document order; keys the order does not know (a document built in Go)
// follow sorted.
func (s *Schema) keys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	seen := make(map[string]bool, len(m))
	if s != nil && len(m) > 0 {
		for _, k := range s.order[objectID(m)] {
			if _, ok := m[k]; ok && !seen[k] {
				out, seen[k] = append(out, k), true
			}
		}
	}
	rest := make([]string, 0, len(m)-len(out))
	for k := range m {
		if !seen[k] {
			rest = append(rest, k)
		}
	}
	sort.Strings(rest)
	return append(out, rest...)
}

func escapeToken(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "~", "~0"), "/", "~1")
}

func unescapeToken(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "~1", "/"), "~0", "~")
}

// tokenBytes is the length of the escaped reference token of seg (`~` and `/` take two bytes).
func tokenBytes(seg string) int {
	return len(seg) + strings.Count(seg, "~") + strings.Count(seg, "/")
}

// pointerBytes is the length of the JSON pointer of path.
func pointerBytes(path []string) int {
	n := 0
	for _, seg := range path {
		n += 1 + tokenBytes(seg)
	}
	return n
}

// parsePointer splits a JSON pointer into unescaped segments; ok is false for a string that is not a pointer.
func parsePointer(p string) ([]string, bool) {
	if p == "" {
		return []string{}, true
	}
	if !strings.HasPrefix(p, "/") {
		return nil, false
	}
	segs := strings.Split(p[1:], "/")
	for i, s := range segs {
		segs[i] = unescapeToken(s)
	}
	return segs, true
}

// MaxPointerBytes bounds the pointer of a column (ColumnNode.pointer, jsonPaths, warnings): the maxLength of $defs/pointer
// in schemas/export-writer.schema.json and export-manifest.schema.json. An object, list or map whose property, item or
// value would get a longer pointer is JSON (R14, reason tooDeep), so a long property name never reaches the tree.
const MaxPointerBytes = 1024

// MaxReportBytes bounds what one root adds to the writer result: its column tree (also in the footer's
// scantor.columns), and the warning and jsonPaths entry of each JSON node, JSON-encoded. Both roots stay well below
// the 4 MiB event line of the orchestrator; a root that needs more is JSON as a whole (R14, reason tooManyLeaves).
const MaxReportBytes = 1 << 20

// Plan maps the root schema s (nil: the snapshot has none) to the column tree of a config or result root, with the
// secret pointers of that root (rule R0). The returned root is nullable and unnamed; it is never nil. Its work and
// memory are bounded by the limits whatever the schema: pointers are built only for the final tree.
func Plan(s *Schema, secretPointers []string, limits Limits) (*Column, PlanInfo) {
	if s == nil || s.Root == nil {
		return planJSON(ReasonNoSchema)
	}
	p := &planner{schema: s, limits: limits}
	for _, sp := range secretPointers {
		segs, ok := parsePointer(sp)
		if !ok {
			continue
		}
		if len(segs) == 0 {
			return planJSON(ReasonSecretRoot)
		}
		p.secrets = append(p.secrets, segs)
	}
	p.maxWork = max(limits.MaxLeafColumns, 1) * planWorkFactor
	c := p.node(s.Root, nil, 0)
	if p.work > p.maxWork || (limits.MaxLeafColumns > 0 && c.leaves() > limits.MaxLeafColumns) {
		return planJSON(ReasonTooManyLeaves)
	}
	if c.Type == TypeJSON {
		return planJSON(c.Reason)
	}
	if reportBytes(c, 0) > MaxReportBytes {
		return planJSON(ReasonTooManyLeaves)
	}
	setPointers(c, "")
	info := PlanInfo{Mode: ModeTyped, JSONPaths: []string{}, Warnings: []Warning{}}
	collectJSON(c, &info)
	sort.Strings(info.JSONPaths)
	info.JSONPaths = slices.Compact(info.JSONPaths)
	return c, info
}

// planJSON is a root that is JSON as a whole.
func planJSON(reason Reason) (*Column, PlanInfo) {
	root := ""
	c := &Column{Type: TypeJSON, Nullable: true, Source: SourceFallback, Pointer: &root, Reason: reason}
	return c, PlanInfo{Mode: ModeJSON, JSONPaths: []string{}, Warnings: []Warning{{Pointer: "", Reason: reason}}}
}

// setPointers sets the pointer of c to ptr and those of its children: a field adds its escaped name, an element or a
// map value `*`. A node's pointer is its instance path, so the tree alone determines it.
func setPointers(c *Column, ptr string) {
	c.Pointer = &ptr
	for _, f := range c.Fields {
		setPointers(f, ptr+"/"+escapeToken(f.Name))
	}
	if c.Element != nil {
		setPointers(c.Element, ptr+"/*")
	}
	if c.Value != nil {
		setPointers(c.Value, ptr+"/*")
	}
}

// Upper bounds of the JSON encoding of a ColumnNode and of a warning without their strings (keys, the longest type,
// source and reason, flags, brackets and separators).
const (
	nodeReportBytes    = 160
	warningReportBytes = 64
)

// reportBytes bounds the JSON encoding of c and its subtree in the writer result (MaxReportBytes) without building
// any pointer: ptr is the encoded length of c's pointer.
func reportBytes(c *Column, ptr int) int {
	n := nodeReportBytes + jsonStringBytes(c.Name) + ptr
	if c.Type == TypeJSON {
		n += warningReportBytes + 2*ptr // its warning and its jsonPaths entry
	}
	for _, f := range c.Fields {
		n += reportBytes(f, ptr+1+jsonStringBytes(f.Name)+tokenBytes(f.Name)-len(f.Name))
	}
	if c.Element != nil {
		n += reportBytes(c.Element, ptr+2)
	}
	if c.Value != nil {
		n += reportBytes(c.Value, ptr+2)
	}
	return n
}

// jsonStringBytes bounds the length of s as the content of a JSON string encoded by encoding/json: control characters,
// the HTML characters <, > and &, U+2028, U+2029 and invalid bytes (U+FFFD) take six bytes, quotes and backslashes two.
func jsonStringBytes(s string) int {
	n := 0
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		switch {
		case r == utf8.RuneError && size == 1, r < 0x20, r == '<', r == '>', r == '&', r == '\u2028', r == '\u2029':
			n += 6
		case r == '"', r == '\\':
			n += 2
		default:
			n += size
		}
		i += size
	}
	return n
}

// collectJSON records the JSON nodes below a typed root in tree order.
func collectJSON(c *Column, info *PlanInfo) {
	if c.Type == TypeJSON && c.Pointer != nil {
		info.JSONPaths = append(info.JSONPaths, *c.Pointer)
		info.Warnings = append(info.Warnings, Warning{Pointer: *c.Pointer, Reason: c.Reason})
	}
	for _, f := range c.Fields {
		collectJSON(f, info)
	}
	if c.Element != nil {
		collectJSON(c.Element, info)
	}
	if c.Value != nil {
		collectJSON(c.Value, info)
	}
}

// planWorkFactor bounds the work of one Plan call: schema nodes mapped per allowed leaf column. References that fan
// out without recursion (each definition using the next one ten times) would otherwise expand exponentially within
// MaxDepth before the leaf count is known; a root that needs more work maps to JSON (tooManyLeaves).
const planWorkFactor = 64

type planner struct {
	schema  *Schema
	limits  Limits
	secrets [][]string
	// refs are the references being resolved on the way to the current node (R12 recursion).
	refs []string
	// work counts the nodes mapped so far; past maxWork every node is JSON.
	work, maxWork int
}

// structural keywords that give a schema node a kind without `type` (R13: a node with neither is JSON).
var (
	objectKeywords = []string{"properties", "additionalProperties", "patternProperties", "propertyNames", "dependentSchemas", "unevaluatedProperties"}
	arrayKeywords  = []string{"items", "prefixItems", "contains"}
	// openKeywords make an object with properties open (R6).
	openKeywords = []string{"patternProperties", "propertyNames", "dependentSchemas", "unevaluatedProperties"}
)

func hasAny(m map[string]any, keys []string) bool {
	for _, k := range keys {
		if _, ok := m[k]; ok {
			return true
		}
	}
	return false
}

// fallback is a schema node that became JSON. Plan sets the pointers of the final tree (setPointers).
func fallback(reason Reason) *Column {
	return &Column{Type: TypeJSON, Nullable: true, Source: SourceFallback, Reason: reason}
}

func typed(typ ColumnType) *Column {
	return &Column{Type: typ, Nullable: true, Source: SourceSchema}
}

// isSecret reports whether path is at a secret pointer; `*` in a pointer matches any property, item or map value.
func (p *planner) isSecret(path []string) bool {
	for _, sp := range p.secrets {
		if len(sp) != len(path) {
			continue
		}
		match := true
		for i, seg := range sp {
			if seg != "*" && seg != path[i] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

// node maps the schema node sch; path is the instance path of the node (its pointer, at most MaxPointerBytes) and
// depth its nesting below the root. The rules apply in order after $ref resolution.
func (p *planner) node(sch any, path []string, depth int) *Column {
	if p.work++; p.work > p.maxWork {
		return fallback(ReasonTooManyLeaves)
	}
	if depth > p.limits.MaxDepth {
		return fallback(ReasonTooDeep)
	}
	// R0: a node at a secret pointer holds "***".
	if len(path) > 0 && p.isSecret(path) {
		return &Column{Type: TypeString, Nullable: true, Source: SourceSecret}
	}
	refs := len(p.refs)
	defer func() { p.refs = p.refs[:refs] }()
	for {
		m, ok := sch.(map[string]any)
		if !ok {
			return fallback(ReasonUnsupported) // true, false
		}
		// R1: a FileRef, directly or through $ref.
		if m["x-scantor"] == "file" {
			return fileRefStruct(path)
		}
		// R12: follow a local $ref; recursion and remote references are JSON.
		if ref, ok := m["$ref"].(string); ok {
			if !strings.HasPrefix(ref, "#") {
				return fallback(ReasonRemoteRef)
			}
			if slices.Contains(p.refs, ref) {
				return fallback(ReasonRecursive)
			}
			target, ok := schema.ResolveLocalRef(p.schema.Root, ref)
			if !ok {
				return fallback(ReasonUnsupported)
			}
			p.refs = append(p.refs, ref)
			sch = target
			continue
		}
		// R11: allOf with one element is that element; more is JSON.
		if all, ok := m["allOf"].([]any); ok {
			if len(all) != 1 {
				return fallback(ReasonUnsupported)
			}
			sch = all[0]
			continue
		}
		return p.resolved(m, path, depth)
	}
}

// resolved applies R2–R11 and R13 to a node without $ref and allOf.
func (p *planner) resolved(m map[string]any, path []string, depth int) *Column {
	// R2, R10: unions without their null branches.
	for _, kw := range []string{"anyOf", "oneOf"} {
		branches, ok := m[kw].([]any)
		if !ok {
			continue
		}
		var rest []int
		for i, b := range branches {
			if !isNullSchema(b) {
				rest = append(rest, i)
			}
		}
		switch len(rest) {
		case 0:
			return fallback(ReasonNullOnly)
		case 1:
			return p.node(branches[rest[0]], path, depth)
		default:
			cols := make([]*Column, len(rest))
			for i, b := range rest {
				cols[i] = p.node(branches[b], path, depth)
			}
			return union(cols)
		}
	}
	// R4: enum and const type by their members (a null member is ignored).
	if c, ok := enum(m); ok {
		return c
	}
	typ, ok := typeOf(m)
	if !ok {
		return fallback(ReasonUnsupported) // multi-type
	}
	if typ == "" {
		switch {
		case hasAny(m, objectKeywords):
			typ = "object"
		case hasAny(m, arrayKeywords):
			typ = "array"
		}
	}
	switch typ {
	case "null":
		return fallback(ReasonNullOnly)
	case "string":
		c := typed(TypeString)
		c.Text = true
		return c
	case "integer":
		return typed(TypeInt64)
	case "number":
		return typed(TypeDouble)
	case "boolean":
		return typed(TypeBoolean)
	case "object":
		return p.object(m, path, depth)
	case "array":
		return p.array(m, path, depth)
	}
	return fallback(ReasonUnsupported)
}

// typeOf returns the type of m without "null" (R2); `[integer, number]` is number. ok is false for several types.
func typeOf(m map[string]any) (string, bool) {
	switch t := m["type"].(type) {
	case string:
		return t, true
	case []any:
		var types []string
		for _, v := range t {
			if s, _ := v.(string); s != "null" {
				types = append(types, s)
			}
		}
		slices.Sort(types)
		switch {
		case len(types) == 0:
			return "null", true
		case len(types) == 1:
			return types[0], true
		case len(types) == 2 && types[0] == "integer" && types[1] == "number":
			return "number", true
		}
		return "", false
	}
	return "", true
}

// isNullSchema reports whether b is a schema of the null type only (`{type: null}`, annotations allowed).
func isNullSchema(b any) bool {
	m, ok := b.(map[string]any)
	if !ok {
		return false
	}
	if m["type"] == "null" {
		return true
	}
	if c, ok := m["const"]; ok && c == nil {
		return true
	}
	return false
}

// enum applies R4 to a node with `enum` or `const`; ok is false when it has neither.
func enum(m map[string]any) (*Column, bool) {
	enum, hasEnum := m["enum"]
	constant, hasConst := m["const"]
	if !hasEnum && !hasConst {
		return nil, false
	}
	var members []any
	if hasEnum {
		values, ok := enum.([]any)
		if !ok {
			return fallback(ReasonUnsupported), true
		}
		members = values
	}
	if hasConst {
		members = append(slices.Clone(members), constant)
	}
	var str, boolean, integer, number, other bool
	for _, v := range members {
		switch t := v.(type) {
		case nil:
		case string:
			str = true
		case bool:
			boolean = true
		case json.Number:
			if isInt64(t) {
				integer = true
			} else {
				number = true
			}
		default:
			other = true
		}
	}
	switch {
	case other:
	case str && !boolean && !integer && !number:
		c := typed(TypeString)
		c.Dictionary = true
		return c, true
	case boolean && !str && !integer && !number:
		return typed(TypeBoolean), true
	case integer && !str && !boolean && !number:
		return typed(TypeInt64), true
	case number && !str && !boolean:
		return typed(TypeDouble), true
	case !str && !boolean && !integer && !number:
		return fallback(ReasonNullOnly), true
	}
	return fallback(ReasonMixedEnum), true
}

// isInt64 reports whether a JSON number is an integer within the int64 range (±2^63).
func isInt64(n json.Number) bool {
	_, ok := parseInt64(string(n))
	return ok
}

// itemFits reports whether a list element or a map value below path keeps its pointer within MaxPointerBytes.
func itemFits(path []string) bool { return pointerBytes(path)+len("/*") <= MaxPointerBytes }

// object applies R5–R8 and the R14 name rules.
func (p *planner) object(m map[string]any, path []string, depth int) *Column {
	props, _ := m["properties"].(map[string]any)
	additional, hasAdditional := m["additionalProperties"]
	_, additionalIsSchema := additional.(map[string]any)
	if len(props) == 0 {
		// R7: a map of additionalProperties (propertyNames may only restrict its string keys); R8 otherwise.
		if hasAdditional && additionalIsSchema && !hasAny(m, []string{"patternProperties", "dependentSchemas", "unevaluatedProperties"}) {
			if !itemFits(path) {
				return fallback(ReasonTooDeep)
			}
			value := p.node(additional, append(slices.Clone(path), "*"), depth+1)
			if value.Type != TypeJSON {
				value.Name = "value"
				c := typed(TypeMap)
				c.Value = value
				return c
			}
		}
		return fallback(ReasonOpenObject)
	}
	// R6: properties next to an additionalProperties schema or other property keywords.
	if (hasAdditional && additionalIsSchema) || hasAny(m, openKeywords) {
		return fallback(ReasonOpenObject)
	}
	names := p.schema.keys(props)
	base := pointerBytes(path)
	folded := make(map[string]bool, len(names))
	for _, name := range names {
		if name == "" {
			return fallback(ReasonEmptyName)
		}
		// R14: the field's pointer must fit (MaxPointerBytes).
		if base+1+tokenBytes(name) > MaxPointerBytes {
			return fallback(ReasonTooDeep)
		}
		key := strings.ToLower(name)
		if folded[key] {
			return fallback(ReasonCaseCollision)
		}
		folded[key] = true
	}
	// R5: a struct of the properties in declaration order.
	c := typed(TypeStruct)
	for _, name := range names {
		f := p.node(props[name], append(slices.Clone(path), name), depth+1)
		f.Name = name
		c.Fields = append(c.Fields, f)
	}
	return c
}

// array applies R9: `items: S` is a list; tuples, `items: true|false`, a missing `items` and `contains` are JSON.
func (p *planner) array(m map[string]any, path []string, depth int) *Column {
	items, ok := m["items"].(map[string]any)
	if !ok || hasAny(m, []string{"prefixItems"}) {
		return fallback(ReasonTuple)
	}
	if !itemFits(path) {
		return fallback(ReasonTooDeep)
	}
	element := p.node(items, append(slices.Clone(path), "*"), depth+1)
	element.Name = "element"
	c := typed(TypeList)
	c.Element = element
	return c
}

// fileRefFields are the fields of the fixed FileRef struct (R1).
var fileRefFields = []struct {
	name string
	typ  ColumnType
}{{"id", TypeString}, {"name", TypeString}, {"size", TypeInt64}, {"sha256", TypeString}, {"contentType", TypeString}}

// fileRefStruct is the fixed FileRef struct (R1), JSON when its fields' pointers would be too long (R14).
func fileRefStruct(path []string) *Column {
	base := pointerBytes(path)
	c := typed(TypeStruct)
	c.FileRef = true
	for _, f := range fileRefFields {
		if base+1+len(f.name) > MaxPointerBytes {
			return fallback(ReasonTooDeep)
		}
		field := typed(f.typ)
		field.Name = f.name
		c.Fields = append(c.Fields, field)
	}
	return c
}

// union applies R10 to the mapped non-null branches of anyOf or oneOf.
func union(cols []*Column) *Column {
	merged := cols[0]
	for _, c := range cols[1:] {
		var ok bool
		if merged, ok = mergeColumns(merged, c); !ok {
			return fallback(ReasonMixedUnion)
		}
	}
	return merged
}

// mergeColumns merges two mapped branches of a union: equal scalars stay, INT64 and DOUBLE become DOUBLE, two JSON
// nodes of the same reason stay that node, structs merge their fields in first-seen order (a field whose types differ
// becomes JSON), lists and maps merge their elements and values. ok is false for anything else.
func mergeColumns(a, b *Column) (*Column, bool) {
	switch {
	case a.Type == TypeJSON || b.Type == TypeJSON:
		// Both branches map the node to JSON for the same rule: its type agrees, and so does the reason.
		if a.Type == b.Type && a.Source == b.Source && a.Reason == b.Reason {
			out := *a
			return &out, true
		}
		return nil, false
	case a.Type == TypeStruct && b.Type == TypeStruct:
		out := *a
		out.FileRef = a.FileRef && b.FileRef
		out.Fields = slices.Clone(a.Fields)
		for _, bf := range b.Fields {
			i := slices.IndexFunc(out.Fields, func(f *Column) bool { return f.Name == bf.Name })
			if i < 0 {
				if slices.ContainsFunc(out.Fields, func(f *Column) bool { return strings.EqualFold(f.Name, bf.Name) }) {
					return nil, false // the merged struct would have names that collide ignoring case
				}
				out.Fields = append(out.Fields, bf)
				continue
			}
			f, ok := mergeColumns(out.Fields[i], bf)
			if !ok {
				f = fallback(ReasonMixedUnion)
			}
			f.Name = bf.Name
			out.Fields[i] = f
		}
		return &out, true
	case a.Type == TypeList && b.Type == TypeList:
		e, ok := mergeColumns(a.Element, b.Element)
		if !ok {
			return nil, false
		}
		out := *a
		out.Element = e
		e.Name = "element"
		return &out, true
	case a.Type == TypeMap && b.Type == TypeMap:
		v, ok := mergeColumns(a.Value, b.Value)
		if !ok {
			return nil, false
		}
		out := *a
		out.Value = v
		v.Name = "value"
		return &out, true
	case a.Type == b.Type && isScalar(a.Type):
		out := *a
		out.Dictionary = a.Dictionary && b.Dictionary
		out.Text = a.Text || b.Text
		return &out, true
	case (a.Type == TypeInt64 || a.Type == TypeDouble) && (b.Type == TypeInt64 || b.Type == TypeDouble):
		out := *a
		out.Type = TypeDouble
		return &out, true
	}
	return nil, false
}

func isScalar(t ColumnType) bool {
	switch t {
	case TypeString, TypeInt64, TypeDouble, TypeBoolean:
		return true
	}
	return false
}

// maxIntExponent bounds the decimal exponent parseInt64 evaluates exactly; a number with a larger one is not taken
// for an int64 (JSON.stringify never writes integers that way).
const maxIntExponent = 1000

// parseInt64 parses an integral JSON number within int64: plain integers, and integral values written with a
// fraction or an exponent (`1.0`, `1e3`), exactly.
func parseInt64(text string) (int64, bool) {
	if v, err := strconv.ParseInt(text, 10, 64); err == nil {
		return v, true
	}
	if i := strings.IndexAny(text, "eE"); i >= 0 {
		exp, err := strconv.Atoi(strings.TrimPrefix(text[i+1:], "+"))
		if err != nil || exp > maxIntExponent || exp < -maxIntExponent {
			return 0, false
		}
	}
	r, ok := new(big.Rat).SetString(text)
	if !ok || !r.IsInt() || !r.Num().IsInt64() {
		return 0, false
	}
	return r.Num().Int64(), true
}
