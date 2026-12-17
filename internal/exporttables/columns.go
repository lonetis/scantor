package exporttables

import (
	"fmt"
	"reflect"
	"slices"
	"strings"

	"github.com/parquet-go/parquet-go"
	"github.com/parquet-go/parquet-go/compress"
	"github.com/parquet-go/parquet-go/encoding"
)

// The column trees of the two export tables (docs/data-model.md §4.14.1): the envelope columns of the analyses and
// files tables, the config and result trees that Plan maps from the schema snapshot, their Parquet nodes and their
// ColumnNode description (schemas/export-writer.schema.json $defs/columnNode).

// ColumnType is the logical type of a column (ColumnNode.type).
type ColumnType string

// Column types: int32 and timestamp (TIMESTAMP(MILLIS, UTC)) occur only in envelope columns; json is a BYTE_ARRAY
// with the Parquet JSON logical type holding raw JSON text.
const (
	TypeString    ColumnType = "string"
	TypeInt32     ColumnType = "int32"
	TypeInt64     ColumnType = "int64"
	TypeDouble    ColumnType = "double"
	TypeBoolean   ColumnType = "boolean"
	TypeTimestamp ColumnType = "timestamp"
	TypeJSON      ColumnType = "json"
	TypeStruct    ColumnType = "struct"
	TypeList      ColumnType = "list"
	TypeMap       ColumnType = "map"
)

// Source says where a column comes from (ColumnNode.source).
type Source string

// Column sources.
const (
	// SourceEnvelope is a platform column of a table, the overflow columns configJson and resultJson included.
	SourceEnvelope Source = "envelope"
	// SourceSchema is a node mapped from the revision's schema.
	SourceSchema Source = "schema"
	// SourceSecret is a node at a secret pointer (rule R0): a string column holding "***".
	SourceSecret Source = "secret"
	// SourceFallback is a schema node that became JSON; Reason says why.
	SourceFallback Source = "fallback"
)

// Reason says why a schema node became JSON (ColumnNode.reason, the rules of docs/data-model.md §4.14.2).
type Reason string

// Reasons of JSON nodes.
const (
	ReasonSecretRoot    Reason = "secretRoot"
	ReasonNullOnly      Reason = "nullOnly"
	ReasonMixedEnum     Reason = "mixedEnum"
	ReasonOpenObject    Reason = "openObject"
	ReasonTuple         Reason = "tuple"
	ReasonMixedUnion    Reason = "mixedUnion"
	ReasonUnsupported   Reason = "unsupported"
	ReasonRecursive     Reason = "recursive"
	ReasonRemoteRef     Reason = "remoteRef"
	ReasonTooDeep       Reason = "tooDeep"
	ReasonTooManyLeaves Reason = "tooManyLeaves"
	ReasonEmptyStruct   Reason = "emptyStruct"
	ReasonCaseCollision Reason = "caseCollision"
	ReasonEmptyName     Reason = "emptyName"
	ReasonNoSchema      Reason = "noSchema"
)

// StructFieldOrder is the order of the fields of schema-derived structs: their declaration order (this writer keeps
// it with an ordered group node), or alphabetical where a Parquet library cannot keep it.
const StructFieldOrder = "schema"

// Column is one node of a table's column tree. Plan and the envelope tables build it; layout fixes its leaf column
// indexes and levels, which the row conversion writes values with.
type Column struct {
	Name     string
	Type     ColumnType
	Nullable bool
	Source   Source
	// Pointer is the path of a config or result node relative to its root, `*` for array items and map values; nil
	// for envelope columns.
	Pointer *string
	// Reason is set on JSON nodes mapped from a schema.
	Reason Reason
	// FileRef marks the fixed FileRef struct (rule R1).
	FileRef bool
	// Dictionary writes a string column dictionary-encoded.
	Dictionary bool
	// Text marks a string column of free text (R3 strings, messages, stacks, log tails): like a JSON column, its
	// values have any length and no useful order, so the writer keeps no min/max of it (boundless).
	Text    bool
	Fields  []*Column
	Element *Column
	Value   *Column

	// Set by layout: the leaf columns [first, end) of the node (a map's key column is first), the definition level of
	// a present value and, for lists and maps, the repetition level of their repeated group.
	first, end int
	def, rep   int
	// fieldIndex maps the field names of a struct to their position.
	fieldIndex map[string]int
}

// ColumnNode describes one column of an export table (schemas/export-writer.schema.json $defs/columnNode); it is
// written to the footer key-value `scantor.columns` and reported in the writer result.
type ColumnNode struct {
	Name     string       `json:"name"`
	Type     ColumnType   `json:"type"`
	Nullable bool         `json:"nullable"`
	Source   Source       `json:"source"`
	Pointer  *string      `json:"pointer,omitempty"`
	Reason   Reason       `json:"reason,omitempty"`
	FileRef  bool         `json:"fileRef,omitempty"`
	Fields   []ColumnNode `json:"fields,omitempty"`
	Element  *ColumnNode  `json:"element,omitempty"`
	Value    *ColumnNode  `json:"value,omitempty"`
}

// Node returns the ColumnNode of c and its children.
func (c *Column) Node() ColumnNode {
	n := ColumnNode{Name: c.Name, Type: c.Type, Nullable: c.Nullable, Source: c.Source, Pointer: c.Pointer, Reason: c.Reason, FileRef: c.FileRef}
	for _, f := range c.Fields {
		n.Fields = append(n.Fields, f.Node())
	}
	if c.Element != nil {
		e := c.Element.Node()
		n.Element = &e
	}
	if c.Value != nil {
		v := c.Value.Node()
		n.Value = &v
	}
	return n
}

// Nodes returns the ColumnNodes of a table's top-level columns.
func Nodes(cols []*Column) []ColumnNode {
	out := make([]ColumnNode, len(cols))
	for i, c := range cols {
		out[i] = c.Node()
	}
	return out
}

// leaves counts the leaf columns of c (a map's key column included).
func (c *Column) leaves() int {
	switch c.Type {
	case TypeStruct:
		n := 0
		for _, f := range c.Fields {
			n += f.leaves()
		}
		return n
	case TypeList:
		return c.Element.leaves()
	case TypeMap:
		return 1 + c.Value.leaves()
	default:
		return 1
	}
}

// parquetNode returns the Parquet node of c: a leaf of its type, an ordered group for a struct, a 3-level LIST or
// MAP (string keys) for a list or a map, optional when c is nullable.
func (c *Column) parquetNode() parquet.Node {
	var n parquet.Node
	switch c.Type {
	case TypeString:
		n = parquet.String()
		if c.Dictionary {
			n = parquet.Encoded(n, &parquet.RLEDictionary)
		}
	case TypeInt32:
		n = parquet.Int(32)
	case TypeInt64:
		n = parquet.Int(64)
	case TypeDouble:
		n = parquet.Leaf(parquet.DoubleType)
	case TypeBoolean:
		n = parquet.Leaf(parquet.BooleanType)
	case TypeTimestamp:
		n = parquet.Timestamp(parquet.Millisecond)
	case TypeJSON:
		n = parquet.JSON()
	case TypeStruct:
		g := &orderedGroup{fields: make([]parquet.Field, len(c.Fields))}
		for i, f := range c.Fields {
			g.fields[i] = &orderedField{Node: f.parquetNode(), name: f.Name}
		}
		n = g
	case TypeList:
		n = parquet.List(c.Element.parquetNode())
	case TypeMap:
		n = parquet.Map(parquet.String(), c.Value.parquetNode())
	default:
		panic(fmt.Sprintf("exporttables: unknown column type %q", c.Type))
	}
	if c.Nullable {
		return parquet.Optional(n)
	}
	return n
}

// layout numbers the leaf columns of c from *next and sets its levels: parentDef and parentRep are the definition
// and repetition levels of its parent.
func (c *Column) layout(next *int, parentDef, parentRep int) {
	c.def, c.first = parentDef, *next
	if c.Nullable {
		c.def++
	}
	switch c.Type {
	case TypeStruct:
		c.fieldIndex = make(map[string]int, len(c.Fields))
		for i, f := range c.Fields {
			c.fieldIndex[f.Name] = i
			f.layout(next, c.def, parentRep)
		}
	case TypeList:
		// LIST: the optional or required list group, the repeated group `list`, then the element.
		c.rep = parentRep + 1
		c.Element.layout(next, c.def+1, c.rep)
	case TypeMap:
		// MAP: the repeated group `key_value` with the required key column, then the value.
		c.rep = parentRep + 1
		*next++
		c.Value.layout(next, c.def+1, c.rep)
	default:
		*next++
	}
	c.end = *next
}

// boundless reports whether the leaf c has no min/max in the file: parquet-go copies the bounds of a column chunk
// whole into the footer, for every row group, and a JSON or free-text value may be as long as the row. Null counts
// stay, and so do the bounds of every other column.
func (c *Column) boundless() bool { return c.Type == TypeJSON || c.Text }

// boundlessPaths returns the Parquet paths of the boundless leaves of the table (parquet.SkipPageBounds): JSON and
// free text, and the keys of every map (property names of the data).
func (t *table) boundlessPaths() [][]string {
	var out [][]string
	var walk func(c *Column, path []string)
	walk = func(c *Column, parent []string) {
		path := append(slices.Clone(parent), c.Name)
		switch c.Type {
		case TypeStruct:
			for _, f := range c.Fields {
				walk(f, path)
			}
		case TypeList:
			walk(c.Element, append(path, "list"))
		case TypeMap:
			out = append(out, append(slices.Clone(path), "key_value", "key"))
			walk(c.Value, append(path, "key_value"))
		default:
			if c.boundless() {
				out = append(out, path)
			}
		}
	}
	for _, c := range t.cols {
		walk(c, nil)
	}
	return out
}

// table is the column tree of one export table with its Parquet schema.
type table struct {
	name   string
	cols   []*Column
	byName map[string]int
	schema *parquet.Schema
	// leafCount is the number of leaf columns, the length of every row's value buckets.
	leafCount int
}

func newTable(name string, cols []*Column) *table {
	t := &table{name: name, cols: cols, byName: make(map[string]int, len(cols))}
	root := &orderedGroup{fields: make([]parquet.Field, len(cols))}
	next := 0
	for i, c := range cols {
		t.byName[c.Name] = i
		c.layout(&next, 0, 0)
		root.fields[i] = &orderedField{Node: c.parquetNode(), name: c.Name}
	}
	t.leafCount = next
	t.schema = parquet.NewSchema(name, root)
	return t
}

// column returns the top-level column name.
func (t *table) column(name string) *Column { return t.cols[t.byName[name]] }

// Envelope columns. Names are scantor's camelCase JSON keys, so `error.type` or `timings.durationMs` are the same
// paths in DuckDB, the query API, CSV fields and JSONL.

func leaf(name string, typ ColumnType, nullable bool) *Column {
	return &Column{Name: name, Type: typ, Nullable: nullable, Source: SourceEnvelope}
}

func dict(c *Column) *Column {
	c.Dictionary = true
	return c
}

func text(c *Column) *Column {
	c.Text = true
	return c
}

func group(name string, nullable bool, fields ...*Column) *Column {
	return &Column{Name: name, Type: TypeStruct, Nullable: nullable, Source: SourceEnvelope, Fields: fields}
}

func list(name string, element *Column) *Column {
	element.Name = "element"
	return &Column{Name: name, Type: TypeList, Nullable: true, Source: SourceEnvelope, Element: element}
}

// errorColumn is the ScantorError struct of `error` and `attempts[].error`.
func errorColumn() *Column {
	return group("error", true,
		dict(leaf("type", TypeString, true)),
		text(leaf("message", TypeString, true)),
		leaf("retryable", TypeBoolean, true),
		dict(leaf("phase", TypeString, true)),
		leaf("attempt", TypeInt32, true),
		text(leaf("stack", TypeString, true)),
		leaf("details", TypeJSON, true),
		leaf("at", TypeTimestamp, true),
	)
}

// analysesColumns returns the top-level columns of the analyses table around the config and result trees; the
// overflow columns configJson and resultJson exist only for typed roots.
func analysesColumns(config, result *Column) []*Column {
	cols := []*Column{
		leaf("id", TypeString, false),
		leaf("seq", TypeInt64, false),
		dict(leaf("scanId", TypeString, false)),
		dict(leaf("status", TypeString, false)),
		leaf("round", TypeInt32, false),
		leaf("attempt", TypeInt32, false),
		config,
	}
	if config.Type != TypeJSON {
		cols = append(cols, leaf("configJson", TypeJSON, true))
	}
	cols = append(cols, result)
	if result.Type != TypeJSON {
		cols = append(cols, leaf("resultJson", TypeJSON, true))
	}
	return append(cols,
		errorColumn(),
		list("attempts", group("", false,
			leaf("attempt", TypeInt32, true),
			leaf("round", TypeInt32, true),
			leaf("executionId", TypeString, true),
			leaf("workerId", TypeString, true),
			leaf("nodeId", TypeString, true),
			leaf("startedAt", TypeTimestamp, true),
			leaf("finishedAt", TypeTimestamp, true),
			leaf("durationMs", TypeInt64, true),
			errorColumn(),
			text(leaf("logTail", TypeString, true)),
		)),
		list("files", group("", false,
			leaf("id", TypeString, false),
			leaf("name", TypeString, false),
			leaf("size", TypeInt64, false),
			leaf("sha256", TypeString, false),
			dict(leaf("contentType", TypeString, false)),
			leaf("path", TypeString, true),
		)),
		text(leaf("logTail", TypeString, true)),
		group("timings", true,
			leaf("scheduledAt", TypeTimestamp, true),
			leaf("startedAt", TypeTimestamp, true),
			leaf("finishedAt", TypeTimestamp, true),
			leaf("durationMs", TypeInt64, true),
		),
		dict(leaf("workerId", TypeString, true)),
		dict(leaf("nodeId", TypeString, true)),
		leaf("executionId", TypeString, true),
		leaf("createdAt", TypeTimestamp, false),
		leaf("updatedAt", TypeTimestamp, false),
	)
}

// filesColumns returns the columns of the files table: one row per `files[]` entry, `path` null when unlisted.
func filesColumns() []*Column {
	return []*Column{
		leaf("seq", TypeInt64, false),
		leaf("analysisId", TypeString, false),
		leaf("fileId", TypeString, false),
		leaf("name", TypeString, false),
		leaf("size", TypeInt64, false),
		leaf("sha256", TypeString, false),
		dict(leaf("contentType", TypeString, false)),
		leaf("path", TypeString, true),
	}
}

// orderedGroup is a Parquet group node whose fields keep the order they were given in. parquet.Group is a map and
// sorts its fields by name; the export tables keep the column order of docs/data-model.md §4.14.1 and the declaration
// order of schema properties (StructFieldOrder).
type orderedGroup struct{ fields []parquet.Field }

// groupType is the Type of every Parquet group node.
var groupType = parquet.Group{}.Type()

func (g *orderedGroup) ID() int                     { return 0 }
func (g *orderedGroup) Type() parquet.Type          { return groupType }
func (g *orderedGroup) Optional() bool              { return false }
func (g *orderedGroup) Repeated() bool              { return false }
func (g *orderedGroup) Required() bool              { return true }
func (g *orderedGroup) Leaf() bool                  { return false }
func (g *orderedGroup) Fields() []parquet.Field     { return g.fields }
func (g *orderedGroup) Encoding() encoding.Encoding { return nil }
func (g *orderedGroup) Compression() compress.Codec { return nil }

func (g *orderedGroup) String() string {
	var b strings.Builder
	_ = parquet.PrintSchema(&b, "", g)
	return b.String()
}

// GoType returns a struct type with one field per Parquet field, as parquet.Group does; the writer writes rows built
// from the column tree and never converts Go values with it.
func (g *orderedGroup) GoType() reflect.Type {
	fields := make([]reflect.StructField, len(g.fields))
	for i, f := range g.fields {
		fields[i] = reflect.StructField{
			Name: fmt.Sprintf("F%d", i),
			Type: f.GoType(),
			Tag:  reflect.StructTag(fmt.Sprintf("parquet:%q", f.Name())),
		}
	}
	return reflect.StructOf(fields)
}

type orderedField struct {
	parquet.Node
	name string
}

func (f *orderedField) Name() string { return f.name }

// Value is not used: rows are built from the column tree, never deconstructed from Go values.
func (f *orderedField) Value(reflect.Value) reflect.Value { return reflect.Value{} }
