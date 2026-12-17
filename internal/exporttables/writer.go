// Package exporttables writes and reads the export tables of parquet exports (docs/data-model.md §4.14.1–§4.14.2):
// the hidden command `scantor exports write-parquet` (internal/cli/exports_write.go) converts the masked analysis rows
// of one part into the part's analyses table and files table, and `scantor exports download` reads the files tables.
// It is the only importer of github.com/parquet-go/parquet-go (docs/development.md §11).
package exporttables

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/parquet-go/parquet-go"

	"github.com/lonetis/scantor/internal/api"
)

// ProgressRows is the number of rows between two progress events.
const ProgressRows = 10_000

// Writer settings of both tables: zstd, column chunk statistics and the page index (parquet-go's defaults), no
// statistics in the page headers, no bounds of boundless columns, and dictionaries only on the columns marked
// Dictionary, which fall back to plain pages past dictionaryMaxBytes in a row group.
const (
	dictionaryMaxBytes = 1 << 20
	writeBufferSize    = 256 << 10
	// bloomBitsPerValue sizes the split-block bloom filters of the files table (about 1 % false positives).
	bloomBitsPerValue = 10
)

// Result is the payload of the final `result` event (schemas/export-writer.schema.json $defs/result).
type Result struct {
	OK            bool          `json:"ok"`
	Rows          int64         `json:"rows"`
	Files         int64         `json:"files"`
	Nonconforming Nonconforming `json:"nonconforming"`
	// Columns and Tree are null when the writer stopped before it planned the columns.
	Columns  *ResultColumns   `json:"columns"`
	Tree     *Tree            `json:"tree"`
	Warnings []ResultWarning  `json:"warnings"`
	Errors   []api.BuildError `json:"errors"`
	// DurationsMs are wall-clock milliseconds per step.
	DurationsMs map[string]int64 `json:"durationsMs"`
}

// ResultWarning is a node of the config or the result schema that became JSON: its root column (`config` or
// `result`), its pointer inside that column (as in RootColumn.JSONPaths; empty for the whole column) and the reason of
// its rule.
type ResultWarning struct {
	Column  string `json:"column"`
	Pointer string `json:"pointer"`
	Reason  Reason `json:"reason"`
}

// resultWarnings tags the warnings of one root column with the column's name.
func resultWarnings(column string, warnings []Warning) []ResultWarning {
	out := make([]ResultWarning, 0, len(warnings))
	for _, w := range warnings {
		out = append(out, ResultWarning{Column: column, Pointer: w.Pointer, Reason: w.Reason})
	}
	return out
}

// Nonconforming counts the rows whose config or result did not fit its typed tree.
type Nonconforming struct {
	Config int64 `json:"config"`
	Result int64 `json:"result"`
}

// RootColumn is the mode of a config or result root and the paths that became JSON inside a typed root (sorted).
type RootColumn struct {
	Mode      Mode     `json:"mode"`
	JSONPaths []string `json:"jsonPaths"`
}

// ResultColumns are the root columns of the analyses table.
type ResultColumns struct {
	Config RootColumn `json:"config"`
	Result RootColumn `json:"result"`
}

// Tree is the column tree of both tables, also in their footer key-value `scantor.columns`.
type Tree struct {
	StructFieldOrder string       `json:"structFieldOrder"`
	Analyses         []ColumnNode `json:"analyses"`
	Files            []ColumnNode `json:"files"`
}

// NewResult returns a failed result without columns: the result of a run that stopped before planning.
func NewResult() Result {
	return Result{Warnings: []ResultWarning{}, Errors: []api.BuildError{}, DurationsMs: map[string]int64{}}
}

// Event is a progress report of WritePart: the analyses rows written so far.
type Event struct {
	Rows int64
}

// InputError reports input that breaks the writer contract (exit 2): a malformed or over-long row line, a row of
// another scan, a seq that does not increase, an envelope value of the wrong type. Line is the 1-based input line
// (the header is line 1).
type InputError struct {
	Line int
	Msg  string
}

func (e *InputError) Error() string {
	if e.Line > 0 {
		return fmt.Sprintf("line %d: %s", e.Line, e.Msg)
	}
	return e.Msg
}

// AddError records err in the result as a platform BuildError (with the input line of an InputError).
func (r *Result) AddError(err error) {
	be := api.BuildError{Phase: api.BuildPhasePlatform, Message: err.Error()}
	var ie *InputError
	if errors.As(err, &ie) {
		be.Line, be.Message = ie.Line, ie.Msg
	}
	if len(be.Message) > 4096 {
		be.Message = be.Message[:4093] + "..."
	}
	if be.Message == "" {
		be.Message = "failed"
	}
	r.OK = false
	r.Errors = append(r.Errors, be)
}

// planned are the column trees of one part.
type planned struct {
	analyses, files *table
	columns         ResultColumns
	tree            Tree
	warnings        []ResultWarning
}

func plan(h Header) planned {
	config, cinfo := Plan(h.Schemas.AnalysisConfig, h.SecretPaths.AnalysisConfig, h.Limits)
	config.Name = "config"
	result, rinfo := Plan(h.Schemas.Result, h.SecretPaths.Result, h.Limits)
	result.Name = "result"
	p := planned{
		analyses: newTable("analyses", analysesColumns(config, result)),
		files:    newTable("files", filesColumns()),
		columns: ResultColumns{
			Config: RootColumn{Mode: cinfo.Mode, JSONPaths: cinfo.JSONPaths},
			Result: RootColumn{Mode: rinfo.Mode, JSONPaths: rinfo.JSONPaths},
		},
		warnings: append(resultWarnings("config", cinfo.Warnings), resultWarnings("result", rinfo.Warnings)...),
	}
	p.tree = Tree{StructFieldOrder: StructFieldOrder, Analyses: Nodes(p.analyses.cols), Files: Nodes(p.files.cols)}
	return p
}

// exportMetadata is the footer key-value `scantor.export`.
type exportMetadata struct {
	FormatVersion int    `json:"formatVersion"`
	ExportID      string `json:"exportId"`
	ScanID        string `json:"scanId"`
	Table         string `json:"table"`
	Part          int    `json:"part"`
	WriteID       string `json:"writeId"`
}

// writerOptions returns the options of a table's writer. Row groups of the analyses table close in writePart (rows
// and input bytes); those of the files table close in parquet-go, which splits a batch of rows exactly at the bound.
func writerOptions(h Header, t *table, nodes []ColumnNode) ([]parquet.WriterOption, error) {
	meta, err := json.Marshal(exportMetadata{
		FormatVersion: h.Metadata.FormatVersion, ExportID: h.ExportID, ScanID: h.ScanID, Table: t.name, Part: h.Part, WriteID: h.WriteID,
	})
	if err != nil {
		return nil, err
	}
	columns, err := json.Marshal(nodes)
	if err != nil {
		return nil, err
	}
	opts := []parquet.WriterOption{
		t.schema,
		parquet.Compression(&parquet.Zstd),
		// Page headers are not compressed, and parquet-go would copy each page's min and max into them four times
		// (Min, Max, MinValue, MaxValue); the page index already holds the page bounds, truncated.
		parquet.DataPageStatistics(false),
		parquet.DictionaryMaxBytes(dictionaryMaxBytes),
		parquet.WriteBufferSize(writeBufferSize),
		// Rows arrive sorted by seq; the writer records the order and never reorders.
		parquet.SortingWriterConfig(parquet.SortingColumns(parquet.Ascending("seq"))),
		parquet.KeyValueMetadata("scantor.export", string(meta)),
		parquet.KeyValueMetadata("scantor.columns", string(columns)),
	}
	for _, path := range t.boundlessPaths() {
		opts = append(opts, parquet.SkipPageBounds(path...))
	}
	if t.name == "files" {
		opts = append(opts,
			parquet.MaxRowsPerRowGroup(h.Limits.FilesRowGroupRows),
			parquet.BloomFilters(
				parquet.SplitBlockFilter(bloomBitsPerValue, "fileId"),
				parquet.SplitBlockFilter(bloomBitsPerValue, "sha256"),
			))
	}
	return opts, nil
}

// WritePart writes one part: the row lines of rows (stdin after the header) to the analyses table on analysesOut and
// the files table on filesOut, both complete Parquet files when it succeeds. emit receives a progress event every
// ProgressRows rows. The result is complete in every case; the error is an *InputError for invalid input (exit 2),
// anything else a platform failure (exit 3), and is also recorded in the result.
func WritePart(ctx context.Context, h Header, rows io.Reader, analysesOut, filesOut io.Writer, emit func(Event)) (Result, error) {
	started := time.Now()
	res := NewResult()
	p := plan(h)
	res.Columns, res.Tree, res.Warnings = &p.columns, &p.tree, p.warnings
	err := writePart(ctx, h, p, rows, analysesOut, filesOut, emit, &res)
	res.DurationsMs["write"] = time.Since(started).Milliseconds()
	if err != nil {
		res.AddError(err)
		return res, err
	}
	res.OK = true
	return res, nil
}

func writePart(ctx context.Context, h Header, p planned, rows io.Reader, analysesOut, filesOut io.Writer, emit func(Event), res *Result) error {
	aopts, err := writerOptions(h, p.analyses, p.tree.Analyses)
	if err != nil {
		return err
	}
	fopts, err := writerOptions(h, p.files, p.tree.Files)
	if err != nil {
		return err
	}
	aw := parquet.NewWriter(analysesOut, aopts...)
	fw := parquet.NewWriter(filesOut, fopts...)
	conv := newConverter(h.ScanID, p.analyses, p.files)
	br := bufio.NewReaderSize(rows, 1<<20)
	var buf []byte
	var groupRows, groupBytes int64
	rowBuf := make([]parquet.Row, 1)
	for line := 2; ; line++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		var err error
		buf, err = readLine(br, buf[:0], h.Limits.MaxLineBytes)
		if errors.Is(err, io.EOF) {
			break
		}
		var inv *errInvalid
		if errors.As(err, &inv) {
			return &InputError{Line: line, Msg: inv.msg}
		}
		if err != nil {
			return fmt.Errorf("read rows: %w", err)
		}
		out, err := conv.convert(buf)
		if errors.As(err, &inv) {
			return &InputError{Line: line, Msg: inv.msg}
		}
		if err != nil {
			return err
		}
		rowBuf[0] = conv.row
		if _, err := aw.WriteRows(rowBuf); err != nil {
			return fmt.Errorf("write the analyses table: %w", err)
		}
		if len(conv.fileRows) > 0 {
			if _, err := fw.WriteRows(conv.fileRows); err != nil {
				return fmt.Errorf("write the files table: %w", err)
			}
		}
		res.Rows++
		res.Files += int64(out.files)
		if !out.config {
			res.Nonconforming.Config++
		}
		if !out.result {
			res.Nonconforming.Result++
		}
		groupRows++
		groupBytes += int64(len(buf)) + 1
		if groupRows >= h.Limits.RowGroupRows || groupBytes >= h.Limits.RowGroupInputBytes {
			if err := aw.Flush(); err != nil {
				return fmt.Errorf("write the analyses table: %w", err)
			}
			groupRows, groupBytes = 0, 0
		}
		if emit != nil && res.Rows%ProgressRows == 0 {
			emit(Event{Rows: res.Rows})
		}
	}
	if err := aw.Close(); err != nil {
		return fmt.Errorf("write the analyses table: %w", err)
	}
	if err := fw.Close(); err != nil {
		return fmt.Errorf("write the files table: %w", err)
	}
	return nil
}

// readLine reads one line of at most max bytes (the newline excluded) into buf. It returns io.EOF at the end of the
// input; a final line without a newline counts. An empty or over-long line is invalid input.
func readLine(br *bufio.Reader, buf []byte, max int) ([]byte, error) {
	for {
		chunk, err := br.ReadSlice('\n')
		buf = append(buf, chunk...)
		content := len(buf)
		if err == nil {
			content--
		}
		if content > max {
			return buf, invalidf("the line is longer than %d bytes", max)
		}
		switch {
		case err == nil:
			buf = buf[:content]
		case errors.Is(err, bufio.ErrBufferFull):
			continue
		case errors.Is(err, io.EOF):
			if len(buf) == 0 {
				return buf, io.EOF
			}
		default:
			return buf, err
		}
		if len(bytes.TrimSpace(buf)) == 0 {
			return buf, invalidf("empty line")
		}
		return buf, nil
	}
}
