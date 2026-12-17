package exporttables

import (
	"bytes"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/parquet-go/parquet-go"
)

// Row conversion (docs/data-model.md §4.14.1–§4.14.2): one input line is one masked analysis in its API
// representation without userId, `files[]` entries carrying `path`. It becomes one row of the analyses table and one
// row of the files table per `files[]` entry. The conversion follows the column trees (no reflection over decoded
// maps): envelope columns are strict (a value of another type is invalid input), config and result values that do not
// fit their typed tree are written with the non-fitting leaves null and kept whole in configJson or resultJson.

// decoderOptions keep the input as it is: duplicate names never stop a part (a duplicate of a typed field does not
// conform) and invalid UTF-8 is replaced instead of failing.
var decoderOptions = []jsontext.Options{jsontext.AllowDuplicateNames(true), jsontext.AllowInvalidUTF8(true)}

// errInvalid marks a row that breaks the input contract (exit 2).
type errInvalid struct{ msg string }

func (e *errInvalid) Error() string { return e.msg }

func invalidf(format string, args ...any) error {
	return &errInvalid{msg: fmt.Sprintf(format, args...)}
}

// converted is what one row line produced.
type converted struct {
	seq int64
	// config and result report whether the config and result value fit their typed trees.
	config, result bool
	// files is the number of files rows.
	files int
}

// converter turns row lines into rows. It reuses its buffers: the rows it returns are valid until the next convert.
type converter struct {
	scanID         string
	analyses       *table
	files          *table
	config, result *Column
	// configJSON and resultJSON are the overflow columns of typed roots; nil in JSON mode.
	configJSON, resultJSON *Column

	dec, sub       *jsontext.Decoder
	line, raw      bytes.Reader
	buckets        [][]parquet.Value
	row            parquet.Row
	fileRows       []parquet.Row
	fileValues     []parquet.Value
	entries        []fileEntry
	arena          []byte
	seen           []bool
	lastSeq        int64
	hasLastSeq     bool
	configRaw      []byte
	resultRaw      []byte
	hasConfig      bool
	hasResult      bool
	topSeen        []bool
	envelope       []*Column
	envelopeByName map[string]int
}

// envelopeNames are the top-level keys of a row with a column of their own; any other key is ignored.
var envelopeNames = []string{
	"id", "seq", "scanId", "status", "round", "attempt", "config", "result", "error", "attempts", "files",
	"logTail", "timings", "workerId", "nodeId", "executionId", "createdAt", "updatedAt",
}

func newConverter(scanID string, analyses, files *table) *converter {
	c := &converter{
		scanID:   scanID,
		analyses: analyses,
		files:    files,
		config:   analyses.column("config"),
		result:   analyses.column("result"),
		dec:      jsontext.NewDecoder(bytes.NewReader(nil), decoderOptions...),
		sub:      jsontext.NewDecoder(bytes.NewReader(nil), decoderOptions...),
		buckets:  make([][]parquet.Value, analyses.leafCount),
	}
	if _, ok := analyses.byName["configJson"]; ok {
		c.configJSON = analyses.column("configJson")
	}
	if _, ok := analyses.byName["resultJson"]; ok {
		c.resultJSON = analyses.column("resultJson")
	}
	c.envelopeByName = make(map[string]int, len(envelopeNames))
	for i, name := range envelopeNames {
		c.envelopeByName[name] = i
		if name != "config" && name != "result" {
			c.envelope = append(c.envelope, analyses.column(name))
		} else {
			c.envelope = append(c.envelope, nil)
		}
	}
	c.topSeen = make([]bool, len(envelopeNames))
	return c
}

// fileEntry is one `files[]` entry of a row; its byte slices point into the arena.
type fileEntry struct {
	id, name, sha256, contentType, path []byte
	size                                int64
	hasPath                             bool
}

// convert parses one row line into c.row (the analyses row) and c.fileRows.
func (c *converter) convert(line []byte) (converted, error) {
	var out converted
	for i := range c.buckets {
		c.buckets[i] = c.buckets[i][:0]
	}
	clear(c.topSeen)
	c.arena, c.entries, c.fileRows, c.fileValues = c.arena[:0], c.entries[:0], c.fileRows[:0], c.fileValues[:0]
	c.configRaw, c.resultRaw, c.hasConfig, c.hasResult = nil, nil, false, false
	var id []byte
	var seq int64
	var scanID []byte

	c.line.Reset(line)
	c.dec.Reset(&c.line, decoderOptions...)
	if k, err := peek(c.dec); err != nil {
		return out, syntaxError(err)
	} else if k != '{' {
		return out, invalidf("a row must be a JSON object")
	}
	if _, err := c.dec.ReadToken(); err != nil {
		return out, syntaxError(err)
	}
	for {
		k, err := peek(c.dec)
		if err != nil {
			return out, syntaxError(err)
		}
		if k == '}' {
			break
		}
		name, err := c.readName(c.dec)
		if err != nil {
			return out, syntaxError(err)
		}
		i, known := c.envelopeByName[string(name)]
		if !known {
			if err := c.dec.SkipValue(); err != nil {
				return out, syntaxError(err)
			}
			continue
		}
		if c.topSeen[i] {
			return out, invalidf("duplicate key %q", envelopeNames[i])
		}
		c.topSeen[i] = true
		switch envelopeNames[i] {
		case "config", "result":
			raw, err := c.dec.ReadValue()
			if err != nil {
				return out, syntaxError(err)
			}
			kept := c.keep(raw)
			if envelopeNames[i] == "config" {
				c.configRaw, c.hasConfig = kept, true
			} else {
				c.resultRaw, c.hasResult = kept, true
			}
			continue
		case "files":
			if err := c.readFiles(); err != nil {
				return out, err
			}
			continue
		}
		col := c.envelope[i]
		if _, err := c.value(col, c.dec, 0, 0, true); err != nil {
			return out, fieldError(envelopeNames[i], err)
		}
		switch envelopeNames[i] {
		case "id":
			id = c.buckets[col.first][0].ByteArray()
		case "seq":
			seq = c.buckets[col.first][0].Int64()
		case "scanId":
			scanID = c.buckets[col.first][0].ByteArray()
		}
	}
	if _, err := c.dec.ReadToken(); err != nil {
		return out, syntaxError(err)
	}
	if _, err := c.dec.ReadToken(); !errors.Is(err, io.EOF) {
		return out, invalidf("unexpected data after the row object")
	}
	for i, name := range envelopeNames {
		if c.topSeen[i] {
			continue
		}
		switch name {
		case "config", "result":
		case "files":
			c.filesNulls()
		default:
			col := c.envelope[i]
			if !col.Nullable {
				return out, invalidf("%s is missing", name)
			}
			c.nulls(col, 0, 0)
		}
	}
	if string(scanID) != c.scanID {
		return out, invalidf("scanId %q is not the scan of the export", scanID)
	}
	if seq < 0 {
		return out, invalidf("seq %d is negative", seq)
	}
	if c.hasLastSeq && seq <= c.lastSeq {
		return out, invalidf("seq %d does not increase (previous %d)", seq, c.lastSeq)
	}
	if want := c.scanID + "-" + strconv.FormatInt(seq, 10); string(id) != want {
		return out, invalidf("id %q is not %q", id, want)
	}
	c.lastSeq, c.hasLastSeq, out.seq = seq, true, seq

	var err error
	if out.config, err = c.root(c.config, c.configJSON, c.configRaw, c.hasConfig); err != nil {
		return out, fieldError("config", err)
	}
	if out.result, err = c.root(c.result, c.resultJSON, c.resultRaw, c.hasResult); err != nil {
		return out, fieldError("result", err)
	}
	c.writeFiles(id, seq)
	out.files = len(c.entries)

	c.row = c.row[:0]
	for _, values := range c.buckets {
		c.row = append(c.row, values...)
	}
	return out, nil
}

func syntaxError(err error) error {
	var inv *errInvalid
	if errors.As(err, &inv) {
		return err
	}
	return invalidf("malformed JSON: %v", err)
}

func fieldError(name string, err error) error {
	var inv *errInvalid
	if errors.As(err, &inv) {
		return invalidf("%s: %s", name, inv.msg)
	}
	return syntaxError(err)
}

// peek returns the kind of the next token; the read error (io.ErrUnexpectedEOF at the end of the input) is
// returned instead of KindInvalid.
func peek(dec *jsontext.Decoder) (jsontext.Kind, error) {
	if k := dec.PeekKind(); k != 0 {
		return k, nil
	}
	if _, err := dec.ReadToken(); err != nil && !errors.Is(err, io.EOF) {
		return 0, err
	}
	return 0, io.ErrUnexpectedEOF
}

// root writes a config or result value: a JSON root as its text; a typed root through its tree, with the whole value
// in the overflow column when it does not conform. An absent or null value is null. It reports conformance.
func (c *converter) root(col, overflow *Column, raw []byte, present bool) (bool, error) {
	if !present || isNullValue(raw) {
		c.nulls(col, 0, 0)
		if overflow != nil {
			c.nulls(overflow, 0, 0)
		}
		return true, nil
	}
	if col.Type == TypeJSON {
		c.put(col.first, parquet.ByteArrayValue(raw).Level(0, col.def, col.first))
		return true, nil
	}
	c.raw.Reset(raw)
	c.sub.Reset(&c.raw, decoderOptions...)
	ok, err := c.value(col, c.sub, 0, 0, false)
	if err != nil {
		return false, err
	}
	if overflow != nil {
		if ok {
			c.nulls(overflow, 0, 0)
		} else {
			c.put(overflow.first, parquet.ByteArrayValue(raw).Level(0, overflow.def, overflow.first))
		}
	}
	return ok, nil
}

func isNullValue(raw []byte) bool { return bytes.Equal(bytes.TrimSpace(raw), []byte("null")) }

func (c *converter) put(column int, v parquet.Value) {
	c.buckets[column] = append(c.buckets[column], v)
}

// nulls writes a null at definition level d to every leaf column of col.
func (c *converter) nulls(col *Column, r, d int) {
	for i := col.first; i < col.end; i++ {
		c.put(i, parquet.NullValue().Level(r, d, i))
	}
}

// keep copies b into the arena, as valid UTF-8; the rows of this line point into it.
func (c *converter) keep(b []byte) []byte {
	if !utf8.Valid(b) {
		b = bytes.ToValidUTF8(b, []byte("\uFFFD"))
	}
	start := len(c.arena)
	c.arena = append(c.arena, b...)
	return c.arena[start:len(c.arena):len(c.arena)]
}

// unquote decodes a raw JSON string into the arena.
func (c *converter) unquote(raw []byte) []byte {
	if len(raw) >= 2 && bytes.IndexByte(raw, '\\') < 0 {
		return c.keep(raw[1 : len(raw)-1])
	}
	start := len(c.arena)
	// The decoder checked the syntax; the only error left reports invalid UTF-8, which was replaced.
	c.arena, _ = jsontext.AppendUnquote(c.arena, raw)
	return c.arena[start:len(c.arena):len(c.arena)]
}

// readName reads an object name (into the arena only when it has escapes).
func (c *converter) readName(dec *jsontext.Decoder) ([]byte, error) {
	raw, err := dec.ReadValue()
	if err != nil {
		return nil, err
	}
	if len(raw) >= 2 && bytes.IndexByte(raw, '\\') < 0 {
		return raw[1 : len(raw)-1], nil
	}
	return c.unquote(raw), nil
}

// typeNouns name the JSON a column takes, for messages.
var typeNouns = map[ColumnType]string{
	TypeString: "a string", TypeInt64: "an integer", TypeInt32: "a 32-bit integer", TypeDouble: "a number",
	TypeBoolean: "a boolean", TypeTimestamp: "an ISO timestamp", TypeStruct: "an object", TypeList: "a list",
	TypeMap: "an object", TypeJSON: "JSON",
}

// mismatch handles a value whose JSON kind or text does not fit col: invalid input in strict mode, otherwise its
// leaves are null and the value does not conform. skip consumes the value first.
func (c *converter) mismatch(col *Column, dec *jsontext.Decoder, r, d int, strict, skip bool) (bool, error) {
	if strict {
		return false, invalidf("not %s", typeNouns[col.Type])
	}
	if skip {
		if err := dec.SkipValue(); err != nil {
			return false, err
		}
	}
	c.nulls(col, r, d)
	return false, nil
}

// value reads one JSON value from dec into the leaf columns of col: r is the repetition level of its first value, d
// the definition level of col's parent. It reports whether the value conforms. In strict mode (envelope columns) a
// value of another type, a duplicate field or a missing required value is invalid input instead.
func (c *converter) value(col *Column, dec *jsontext.Decoder, r, d int, strict bool) (bool, error) {
	k, err := peek(dec)
	if err != nil {
		return false, err
	}
	if k == 'n' {
		if _, err := dec.ReadToken(); err != nil {
			return false, err
		}
		if !col.Nullable && strict {
			return false, invalidf("must not be null")
		}
		c.nulls(col, r, d)
		return true, nil
	}
	switch col.Type {
	case TypeJSON:
		raw, err := dec.ReadValue()
		if err != nil {
			return false, err
		}
		c.put(col.first, parquet.ByteArrayValue(c.keep(raw)).Level(r, col.def, col.first))
		return true, nil
	case TypeString:
		if k != '"' {
			return c.mismatch(col, dec, r, d, strict, true)
		}
		raw, err := dec.ReadValue()
		if err != nil {
			return false, err
		}
		c.put(col.first, parquet.ByteArrayValue(c.unquote(raw)).Level(r, col.def, col.first))
		return true, nil
	case TypeInt64, TypeInt32:
		if k != '0' {
			return c.mismatch(col, dec, r, d, strict, true)
		}
		raw, err := dec.ReadValue()
		if err != nil {
			return false, err
		}
		v, ok := parseInt64(string(raw))
		if !ok {
			return c.mismatch(col, dec, r, d, strict, false)
		}
		if col.Type == TypeInt64 {
			c.put(col.first, parquet.Int64Value(v).Level(r, col.def, col.first))
			return true, nil
		}
		if v < math.MinInt32 || v > math.MaxInt32 {
			return c.mismatch(col, dec, r, d, strict, false)
		}
		c.put(col.first, parquet.Int32Value(int32(v)).Level(r, col.def, col.first)) //nolint:gosec // within the int32 range, checked above
		return true, nil
	case TypeDouble:
		if k != '0' {
			return c.mismatch(col, dec, r, d, strict, true)
		}
		raw, err := dec.ReadValue()
		if err != nil {
			return false, err
		}
		v, err := strconv.ParseFloat(string(raw), 64)
		if err != nil {
			return c.mismatch(col, dec, r, d, strict, false)
		}
		c.put(col.first, parquet.DoubleValue(v).Level(r, col.def, col.first))
		return true, nil
	case TypeBoolean:
		if k != 't' && k != 'f' {
			return c.mismatch(col, dec, r, d, strict, true)
		}
		tok, err := dec.ReadToken()
		if err != nil {
			return false, err
		}
		c.put(col.first, parquet.BooleanValue(tok.Bool()).Level(r, col.def, col.first))
		return true, nil
	case TypeTimestamp:
		if k != '"' {
			return c.mismatch(col, dec, r, d, strict, true)
		}
		raw, err := dec.ReadValue()
		if err != nil {
			return false, err
		}
		t, err := time.Parse(time.RFC3339Nano, string(c.unquote(raw)))
		if err != nil {
			return c.mismatch(col, dec, r, d, strict, false)
		}
		c.put(col.first, parquet.Int64Value(t.UnixMilli()).Level(r, col.def, col.first))
		return true, nil
	case TypeStruct:
		if k != '{' {
			return c.mismatch(col, dec, r, d, strict, true)
		}
		return c.structValue(col, dec, r, strict)
	case TypeList:
		if k != '[' {
			return c.mismatch(col, dec, r, d, strict, true)
		}
		return c.listValue(col, dec, r, strict)
	case TypeMap:
		if k != '{' {
			return c.mismatch(col, dec, r, d, strict, true)
		}
		return c.mapValue(col, dec, r, strict)
	}
	return false, fmt.Errorf("unknown column type %q", col.Type)
}

func (c *converter) structValue(col *Column, dec *jsontext.Decoder, r int, strict bool) (bool, error) {
	if _, err := dec.ReadToken(); err != nil {
		return false, err
	}
	// seen marks the fields of this struct at c.seen[base:]; nested structs append behind them.
	base := len(c.seen)
	for range col.Fields {
		c.seen = append(c.seen, false)
	}
	defer func() { c.seen = c.seen[:base] }()
	conform := true
	for {
		k, err := peek(dec)
		if err != nil {
			return false, err
		}
		if k == '}' {
			break
		}
		name, err := c.readName(dec)
		if err != nil {
			return false, err
		}
		i, known := col.fieldIndex[string(name)]
		if !known || c.seen[base+i] {
			if known && strict {
				return false, invalidf("duplicate key %q", name)
			}
			// An unknown key of an envelope struct is ignored; of a typed value it is dropped and kept in the
			// overflow column.
			conform = conform && strict
			if err := dec.SkipValue(); err != nil {
				return false, err
			}
			continue
		}
		c.seen[base+i] = true
		ok, err := c.value(col.Fields[i], dec, r, col.def, strict)
		if err != nil {
			return false, fieldError(col.Fields[i].Name, err)
		}
		conform = conform && ok
	}
	if _, err := dec.ReadToken(); err != nil {
		return false, err
	}
	for i, f := range col.Fields {
		if c.seen[base+i] {
			continue
		}
		if !f.Nullable && strict {
			return false, invalidf("%s is missing", f.Name)
		}
		c.nulls(f, r, col.def)
	}
	return conform, nil
}

func (c *converter) listValue(col *Column, dec *jsontext.Decoder, r int, strict bool) (bool, error) {
	if _, err := dec.ReadToken(); err != nil {
		return false, err
	}
	conform, n := true, 0
	for ; ; n++ {
		k, err := peek(dec)
		if err != nil {
			return false, err
		}
		if k == ']' {
			break
		}
		rr := r
		if n > 0 {
			rr = col.rep
		}
		ok, err := c.value(col.Element, dec, rr, col.def+1, strict)
		if err != nil {
			return false, fieldError(fmt.Sprintf("[%d]", n), err)
		}
		conform = conform && ok
	}
	if _, err := dec.ReadToken(); err != nil {
		return false, err
	}
	if n == 0 {
		c.nulls(col, r, col.def) // an empty list
	}
	return conform, nil
}

func (c *converter) mapValue(col *Column, dec *jsontext.Decoder, r int, strict bool) (bool, error) {
	if _, err := dec.ReadToken(); err != nil {
		return false, err
	}
	conform, n := true, 0
	for ; ; n++ {
		k, err := peek(dec)
		if err != nil {
			return false, err
		}
		if k == '}' {
			break
		}
		raw, err := dec.ReadValue()
		if err != nil {
			return false, err
		}
		rr := r
		if n > 0 {
			rr = col.rep
		}
		c.put(col.first, parquet.ByteArrayValue(c.unquote(raw)).Level(rr, col.def+1, col.first))
		ok, err := c.value(col.Value, dec, rr, col.def+1, strict)
		if err != nil {
			return false, err
		}
		conform = conform && ok
	}
	if _, err := dec.ReadToken(); err != nil {
		return false, err
	}
	if n == 0 {
		c.nulls(col, r, col.def) // an empty map
	}
	return conform, nil
}

// readFiles reads the `files` array of a row into c.entries: every entry needs id, name, size, sha256 and
// contentType; `path` is a string or null (unlisted); other keys are ignored.
func (c *converter) readFiles() error {
	k, err := peek(c.dec)
	if err != nil {
		return syntaxError(err)
	}
	if k == 'n' {
		if _, err := c.dec.ReadToken(); err != nil {
			return syntaxError(err)
		}
		c.filesNulls()
		return nil
	}
	if k != '[' {
		return invalidf("files is not a list")
	}
	if _, err := c.dec.ReadToken(); err != nil {
		return syntaxError(err)
	}
	for n := 0; ; n++ {
		k, err := peek(c.dec)
		if err != nil {
			return syntaxError(err)
		}
		if k == ']' {
			break
		}
		if k != '{' {
			return invalidf("files[%d] is not an object", n)
		}
		e, err := c.readFile()
		if err != nil {
			return fieldError(fmt.Sprintf("files[%d]", n), err)
		}
		c.entries = append(c.entries, e)
	}
	if _, err := c.dec.ReadToken(); err != nil {
		return syntaxError(err)
	}
	c.filesValues()
	return nil
}

func (c *converter) readFile() (fileEntry, error) {
	var e fileEntry
	if _, err := c.dec.ReadToken(); err != nil {
		return e, err
	}
	// seen has bit i set once fileEntryFields[i] was read.
	var seen uint8
	for {
		k, err := peek(c.dec)
		if err != nil {
			return e, err
		}
		if k == '}' {
			break
		}
		name, err := c.readName(c.dec)
		if err != nil {
			return e, err
		}
		field := -1
		for i, f := range fileEntryFields {
			if string(name) == f {
				field = i
			}
		}
		if field < 0 {
			if err := c.dec.SkipValue(); err != nil {
				return e, err
			}
			continue
		}
		if seen&(1<<field) != 0 {
			return e, invalidf("duplicate key %q", name)
		}
		seen |= 1 << field
		k, err = peek(c.dec)
		if err != nil {
			return e, err
		}
		switch {
		case field == 5 && k == 'n':
			_, err = c.dec.ReadToken()
		case field == 2 && k == '0':
			var raw jsontext.Value
			if raw, err = c.dec.ReadValue(); err == nil {
				var ok bool
				if e.size, ok = parseInt64(string(raw)); !ok {
					return e, invalidf("size is not an integer")
				}
			}
		case field != 2 && k == '"':
			var raw jsontext.Value
			if raw, err = c.dec.ReadValue(); err == nil {
				v := c.unquote(raw)
				switch field {
				case 0:
					e.id = v
				case 1:
					e.name = v
				case 3:
					e.sha256 = v
				case 4:
					e.contentType = v
				case 5:
					e.path, e.hasPath = v, true
				}
			}
		default:
			return e, invalidf("%s has the wrong type", fileEntryFields[field])
		}
		if err != nil {
			return e, err
		}
	}
	if _, err := c.dec.ReadToken(); err != nil {
		return e, err
	}
	for i, f := range fileEntryFields[:5] {
		if seen&(1<<i) == 0 {
			return e, invalidf("%s is missing", f)
		}
	}
	return e, nil
}

// fileEntryFields are the keys of a `files[]` entry in the order of the files struct of the analyses table.
var fileEntryFields = [...]string{"id", "name", "size", "sha256", "contentType", "path"}

// filesNulls writes a null `files` list.
func (c *converter) filesNulls() { c.nulls(c.analyses.column("files"), 0, 0) }

// filesValues writes c.entries to the `files` list of the analyses row.
func (c *converter) filesValues() {
	col := c.analyses.column("files")
	if len(c.entries) == 0 {
		c.nulls(col, 0, col.def)
		return
	}
	element := col.Element
	for n, e := range c.entries {
		r := 0
		if n > 0 {
			r = col.rep
		}
		fields := element.Fields
		c.put(fields[0].first, parquet.ByteArrayValue(e.id).Level(r, fields[0].def, fields[0].first))
		c.put(fields[1].first, parquet.ByteArrayValue(e.name).Level(r, fields[1].def, fields[1].first))
		c.put(fields[2].first, parquet.Int64Value(e.size).Level(r, fields[2].def, fields[2].first))
		c.put(fields[3].first, parquet.ByteArrayValue(e.sha256).Level(r, fields[3].def, fields[3].first))
		c.put(fields[4].first, parquet.ByteArrayValue(e.contentType).Level(r, fields[4].def, fields[4].first))
		if e.hasPath {
			c.put(fields[5].first, parquet.ByteArrayValue(e.path).Level(r, fields[5].def, fields[5].first))
		} else {
			c.put(fields[5].first, parquet.NullValue().Level(r, element.def, fields[5].first))
		}
	}
}

// writeFiles builds the files rows of the line's entries.
func (c *converter) writeFiles(id []byte, seq int64) {
	for _, e := range c.entries {
		c.fileValues = append(c.fileValues,
			parquet.Int64Value(seq).Level(0, 0, 0),
			parquet.ByteArrayValue(id).Level(0, 0, 1),
			parquet.ByteArrayValue(e.id).Level(0, 0, 2),
			parquet.ByteArrayValue(e.name).Level(0, 0, 3),
			parquet.Int64Value(e.size).Level(0, 0, 4),
			parquet.ByteArrayValue(e.sha256).Level(0, 0, 5),
			parquet.ByteArrayValue(e.contentType).Level(0, 0, 6),
		)
		if e.hasPath {
			c.fileValues = append(c.fileValues, parquet.ByteArrayValue(e.path).Level(0, 1, 7))
		} else {
			c.fileValues = append(c.fileValues, parquet.NullValue().Level(0, 0, 7))
		}
	}
	for i := range c.entries {
		c.fileRows = append(c.fileRows, c.fileValues[i*8:(i+1)*8:(i+1)*8])
	}
}
