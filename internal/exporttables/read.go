package exporttables

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"github.com/parquet-go/parquet-go"
)

// FileRow is one row of a files table (docs/data-model.md §4.14.1).
type FileRow struct {
	Seq        int64
	AnalysisID string
	FileID     string
	// Name is the original file name: untrusted text, never a path.
	Name        string
	Size        int64
	SHA256      string
	ContentType string
	// Path is `files/<seq>/<fileId>/<safeName>` of a listed file; empty when the file is unlisted.
	Path string
}

// fileColumns are the columns ReadFiles needs, with their physical kinds.
var fileColumns = []struct {
	name string
	kind parquet.Kind
}{
	{"seq", parquet.Int64}, {"analysisId", parquet.ByteArray}, {"fileId", parquet.ByteArray}, {"name", parquet.ByteArray},
	{"size", parquet.Int64}, {"sha256", parquet.ByteArray}, {"contentType", parquet.ByteArray}, {"path", parquet.ByteArray},
}

// readBatch is the number of rows ReadFiles reads at once.
const readBatch = 256

// ReadFiles reads the files table part of size bytes from r and calls fn for each row in file order (sorted by seq).
// An error of fn stops the read and is returned. A file that is not a files table of a parquet export is an error.
func ReadFiles(r io.ReaderAt, size int64, fn func(FileRow) error) error {
	f, err := parquet.OpenFile(r, size, parquet.SkipBloomFilters(true), parquet.SkipPageIndex(true))
	if err != nil {
		return fmt.Errorf("read the files table: %w", err)
	}
	if meta, ok := f.Lookup("scantor.export"); ok {
		var m exportMetadata
		if err := json.Unmarshal([]byte(meta), &m); err != nil || m.Table != "files" {
			return errors.New("read the files table: the file is not a files table of a parquet export")
		}
	}
	var index [8]int
	for i, c := range fileColumns {
		leaf, ok := f.Schema().Lookup(c.name)
		if !ok || leaf.MaxRepetitionLevel != 0 || leaf.Node.Type().Kind() != c.kind {
			return fmt.Errorf("read the files table: column %s is missing or has another type", c.name)
		}
		index[i] = leaf.ColumnIndex
	}
	numColumns := len(f.Schema().Columns())
	values := make([]parquet.Value, numColumns)
	rows := make([]parquet.Row, readBatch)
	for _, rg := range f.RowGroups() {
		if err := readRowGroup(rg, rows, values, index, fn); err != nil {
			return err
		}
	}
	return nil
}

func readRowGroup(rg parquet.RowGroup, rows []parquet.Row, values []parquet.Value, index [8]int, fn func(FileRow) error) error {
	reader := rg.Rows()
	defer reader.Close()
	for {
		n, err := reader.ReadRows(rows)
		for _, row := range rows[:n] {
			clear(values)
			for _, v := range row {
				if c := v.Column(); c >= 0 && c < len(values) {
					values[c] = v
				}
			}
			fr := FileRow{
				Seq:         values[index[0]].Int64(),
				AnalysisID:  string(values[index[1]].ByteArray()),
				FileID:      string(values[index[2]].ByteArray()),
				Name:        string(values[index[3]].ByteArray()),
				Size:        values[index[4]].Int64(),
				SHA256:      string(values[index[5]].ByteArray()),
				ContentType: string(values[index[6]].ByteArray()),
			}
			if p := values[index[7]]; !p.IsNull() {
				fr.Path = string(p.ByteArray())
			}
			if err := fn(fr); err != nil {
				return err
			}
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read the files table: %w", err)
		}
	}
}
