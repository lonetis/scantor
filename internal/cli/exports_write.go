package cli

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime/debug"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/exporttables"
	"github.com/lonetis/scantor/internal/taskpipe"
)

// The parquet export writer (docs/data-model.md §4.14, schemas/export-writer.schema.json): hidden, because the export
// job of the orchestrator runs it as a subprocess per part.
func init() { registerCommand("exports", newExportsWriteParquetCommand) }

// exportWriterEvent is one event of `scantor exports write-parquet`; its result is an exporttables.Result.
type exportWriterEvent = taskpipe.EventOf[*exporttables.Result]

func newExportsWriteParquetCommand(app *App) *cobra.Command {
	var outputFD, filesFD int
	var events taskEventFlags
	cmd := &cobra.Command{
		Use:   "write-parquet -",
		Short: "Write one part of a parquet export",
		Long: "Write one part of a parquet export (docs/data-model.md §4.14): read the header (schemas/export-writer.schema.json) " +
			"as the first line of stdin, then one masked analysis row per line with seq strictly increasing, and write the " +
			"part's analyses table to the inherited file descriptor --output-fd and its files table to --files-fd. Every bound " +
			"comes from the header; the command reads no configuration besides GOMEMLIMIT and GOMAXPROCS. The task-pipeline " +
			"events on stdout (phase platform) report progress every 10000 rows as log events and end with the result " +
			"{ok, rows, files, nonconforming, columns, tree, warnings, errors, durationsMs}. Exit codes: 0 success, 2 invalid " +
			"input (header or row), 3 platform failure (a panic of the writer included, its stack on stderr).",
		Args:   cobra.ExactArgs(1),
		Hidden: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			if args[0] != "-" {
				return UsageError(errors.New("the rows are read from stdin: use -"))
			}
			if !cmd.Flags().Changed("output-fd") || !cmd.Flags().Changed("files-fd") {
				return UsageError(errors.New("--output-fd and --files-fd are required"))
			}
			if outputFD == filesFD {
				return UsageError(errors.New("--output-fd and --files-fd must differ"))
			}
			format, err := events.resolve(app.Stdout)
			if err != nil {
				return err
			}
			out, err := openInheritedFD("output-fd", "output", outputFD)
			if err != nil {
				return err
			}
			defer out.Close()
			files, err := openInheritedFD("files-fd", "files output", filesFD)
			if err != nil {
				return err
			}
			defer files.Close()
			return writeParquetPart(cmd, app, format, out, files)
		},
	}
	cmd.Flags().IntVar(&outputFD, "output-fd", 0, "inherited file descriptor (≥ 3) to write the analyses table to")
	cmd.Flags().IntVar(&filesFD, "files-fd", 0, "inherited file descriptor (≥ 3) to write the files table to")
	events.add(cmd)
	return cmd
}

// writeParquetPart runs the writer and reports its events; the outputs are closed before the result event, so a
// reader that sees the result has seen the end of both tables.
func writeParquetPart(cmd *cobra.Command, app *App, format taskpipe.EventFormat, out, files *os.File) error {
	emitter := &exportWriterEmitter{w: app.Stdout, format: format}
	res, err := runParquetWriter(cmd.Context(), app, emitter, out, files)
	for _, f := range []*os.File{out, files} {
		if cerr := f.Close(); cerr != nil && err == nil {
			err = fmt.Errorf("close %s: %w", f.Name(), cerr)
			res.AddError(err)
		}
	}
	for _, be := range res.Errors {
		emitter.error(be)
	}
	emitter.result(&res)
	if emitter.err != nil {
		return PlatformError(emitter.err)
	}
	var ie *exporttables.InputError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &ie):
		return SilentExit(ExitValidation)
	default:
		return SilentExit(ExitPlatform)
	}
}

// runParquetWriter reads the header and writes the part. A panic is a platform failure (exit 3) with its stack on
// stderr: unrecovered, the Go runtime would exit 2, the code of rejected input, and the export would fail at once.
func runParquetWriter(ctx context.Context, app *App, emitter *exportWriterEmitter, out, files *os.File) (res exporttables.Result, err error) {
	defer func() {
		if r := recover(); r != nil {
			_, _ = fmt.Fprintf(app.Stderr, "panic: %v\n\n%s", r, debug.Stack())
			res, err = exporttables.NewResult(), fmt.Errorf("the Parquet writer failed: %v", r)
			res.AddError(err)
		}
	}()
	in := bufio.NewReaderSize(app.Stdin, 1<<20)
	line, err := readHeaderLine(in)
	var h exporttables.Header
	if err == nil {
		h, err = exporttables.ParseHeader(line)
	}
	if err != nil {
		res, err = exporttables.NewResult(), &exporttables.InputError{Line: 1, Msg: err.Error()}
		res.AddError(err)
		return res, err
	}
	return exporttables.WritePart(ctx, h, in, out, files, func(ev exporttables.Event) {
		emitter.log(fmt.Sprintf("wrote %d rows", ev.Rows))
	})
}

// readHeaderLine reads stdin line 1 (at most exporttables.MaxHeaderBytes, the newline excluded).
func readHeaderLine(r *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		chunk, err := r.ReadSlice('\n')
		line = append(line, chunk...)
		if len(line) > exporttables.MaxHeaderBytes+1 {
			return nil, fmt.Errorf("the header is longer than %d bytes", exporttables.MaxHeaderBytes)
		}
		switch {
		case err == nil:
			return line[:len(line)-1], nil
		case errors.Is(err, bufio.ErrBufferFull):
		case errors.Is(err, io.EOF):
			if len(line) == 0 {
				return nil, errors.New("no header: stdin is empty")
			}
			return line, nil
		default:
			return nil, fmt.Errorf("read the header: %w", err)
		}
	}
}

// exportWriterEmitter writes the events of the writer: numbered NDJSON lines (or text for humans) on stdout. The first
// write error stops further output.
type exportWriterEmitter struct {
	w      io.Writer
	format taskpipe.EventFormat
	seq    int64
	err    error
}

func (e *exportWriterEmitter) log(text string) {
	e.emit(exportWriterEvent{Type: taskpipe.EventLog, Stream: taskpipe.StreamPipeline, Text: &text}, "[platform] "+text+"\n")
}

func (e *exportWriterEmitter) error(be api.BuildError) {
	e.emit(exportWriterEvent{Type: taskpipe.EventError, Error: &be}, fmt.Sprintf("[platform] error: %s\n", taskpipe.FormatBuildError(be)))
}

func (e *exportWriterEmitter) result(r *exporttables.Result) {
	text := fmt.Sprintf("[result] ok: %d rows, %d files\n", r.Rows, r.Files)
	if !r.OK {
		var b strings.Builder
		fmt.Fprintf(&b, "[result] failed with %d error(s)\n", len(r.Errors))
		for _, be := range r.Errors {
			fmt.Fprintf(&b, "  [platform] %s\n", taskpipe.FormatBuildError(be))
		}
		text = b.String()
	}
	e.emit(exportWriterEvent{Type: taskpipe.EventResult, Result: r}, text)
}

func (e *exportWriterEmitter) emit(ev exportWriterEvent, text string) {
	if e.err != nil {
		return
	}
	ev.V, ev.Seq, ev.At, ev.Phase = taskpipe.EventVersion, e.seq, api.NewTime(time.Now()), api.BuildPhasePlatform
	e.seq++
	if e.format == taskpipe.EventsText {
		_, e.err = io.WriteString(e.w, text)
		return
	}
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if e.err = enc.Encode(ev); e.err == nil {
		_, e.err = e.w.Write(b.Bytes())
	}
}
