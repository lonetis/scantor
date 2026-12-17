package exporttables

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"github.com/lonetis/scantor"
	"github.com/lonetis/scantor/internal/schema"
)

// WriterSchemaPath is the path of the writer contract inside scantor.Schemas: its root validates the header, its
// $defs/result the result.
const WriterSchemaPath = "schemas/export-writer.schema.json"

// MaxHeaderBytes bounds stdin line 1: the header carries two schemas of a description (at most 1 MiB together) and
// their secret pointers.
const MaxHeaderBytes = 4 << 20

// FormatVersion is the formatVersion of the parquet exports this writer writes (the footer key-value
// `scantor.export`, schemas/export-manifest.schema.json).
const FormatVersion = 1

// Header is stdin line 1 of `scantor exports write-parquet` (schemas/export-writer.schema.json): the part to write,
// the schemas and secret pointers of the export's schema snapshot and the bounds of the writer.
type Header struct {
	V        int    `json:"v"`
	ExportID string `json:"exportId"`
	ScanID   string `json:"scanId"`
	Part     int    `json:"part"`
	WriteID  string `json:"writeId"`
	// Schemas are the analysisConfig (input mode) and result (output mode) schemas; nil when the snapshot has none.
	Schemas     HeaderSchemas     `json:"-"`
	SecretPaths HeaderSecretPaths `json:"secretPaths"`
	Limits      Limits            `json:"limits"`
	Metadata    HeaderMetadata    `json:"metadata"`
}

// HeaderSchemas are the decoded schemas of the header, with their key order.
type HeaderSchemas struct {
	AnalysisConfig *Schema
	Result         *Schema
}

// HeaderSecretPaths are the scan's secret pointers of the analysis config and the result.
type HeaderSecretPaths struct {
	AnalysisConfig []string `json:"analysisConfig"`
	Result         []string `json:"result"`
}

// HeaderMetadata are the values copied into the footer key-value `scantor.export`.
type HeaderMetadata struct {
	FormatVersion int `json:"formatVersion"`
}

var writerSchema = sync.OnceValues(func() (*schema.Schema, error) {
	data, err := scantor.Schemas.ReadFile(WriterSchemaPath)
	if err != nil {
		return nil, err
	}
	return schema.Compile(data)
})

// ParseHeader validates stdin line 1 against schemas/export-writer.schema.json and decodes it.
func ParseHeader(line []byte) (Header, error) {
	if len(line) > MaxHeaderBytes {
		return Header{}, fmt.Errorf("the header is %d bytes; the limit is %d", len(line), MaxHeaderBytes)
	}
	s, err := writerSchema()
	if err != nil {
		return Header{}, fmt.Errorf("load %s: %w", WriterSchemaPath, err)
	}
	instance, err := schema.ParseJSON(line)
	if err != nil {
		return Header{}, fmt.Errorf("the header is not valid JSON: %w", err)
	}
	if issues := s.Validate(instance); len(issues) > 0 {
		msgs := make([]string, 0, min(len(issues), 5))
		for _, is := range issues[:min(len(issues), 5)] {
			msgs = append(msgs, is.String())
		}
		return Header{}, fmt.Errorf("invalid header: %s", strings.Join(msgs, "; "))
	}
	var h Header
	var raw struct {
		Schemas struct {
			AnalysisConfig json.RawMessage `json:"analysisConfig"`
			Result         json.RawMessage `json:"result"`
		} `json:"schemas"`
	}
	if err := json.Unmarshal(line, &h); err != nil {
		return Header{}, fmt.Errorf("invalid header: %w", err)
	}
	if err := json.Unmarshal(line, &raw); err != nil {
		return Header{}, fmt.Errorf("invalid header: %w", err)
	}
	if h.Schemas.AnalysisConfig, err = parseHeaderSchema(raw.Schemas.AnalysisConfig); err != nil {
		return Header{}, fmt.Errorf("invalid header: schemas.analysisConfig: %w", err)
	}
	if h.Schemas.Result, err = parseHeaderSchema(raw.Schemas.Result); err != nil {
		return Header{}, fmt.Errorf("invalid header: schemas.result: %w", err)
	}
	return h, nil
}

// parseHeaderSchema decodes one schema of the header; JSON null is no schema.
func parseHeaderSchema(raw json.RawMessage) (*Schema, error) {
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, nil
	}
	return ParseSchema(raw)
}
