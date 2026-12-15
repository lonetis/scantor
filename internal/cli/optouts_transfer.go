package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
)

// `scantor opt-outs export` and `scantor opt-outs import`: the opt-out list as a file and back (docs/api.md, tag
// `opt-outs`; admins only). The import sends targets as written: the orchestrator parses them, checks the import as
// a whole and only adds.

// Formats of `opt-outs import --format`.
const (
	optOutsImportAuto = "auto"
	optOutsImportJSON = "json"
	optOutsImportText = "text"
)

func newOptOutsExportCommand(app *App) *cobra.Command {
	var format string
	var target apiOutputTarget
	cmd := &cobra.Command{
		Use:   "export",
		Short: "Export the opt-out list (admins)",
		Long: "Admins only. Write the whole opt-out list to stdout or, with --file, to a file. --format json (the " +
			"default) writes the export file 'scantor opt-outs import' reads back, on this master or another one: the " +
			"kind, value, address blocking, note and timestamps of every opt-out, sorted by kind and value, without " +
			"ids, request links or resolutions. --format text writes one canonical value per line for other tools; " +
			"it loses the notes and which domains are DNS only.",
		Example: `  scantor opt-outs export -f opt-outs.json
  scantor opt-outs export --format text > opt-outs.txt`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if format != api.OptOutExportJSON && format != api.OptOutExportText {
				return UsageError(fmt.Errorf("--format must be json or text, not %q", apiTruncate(format, 40)))
			}
			if target.path == "" {
				target.path = "-"
			}
			if err := target.check(); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			body, err := client.ExportOptOuts(ctx, format)
			if err != nil {
				if ctx.Err() != nil {
					return Interrupted()
				}
				return err
			}
			defer body.Close()
			saved, err := target.write(app, body, apiExpect{})
			if err != nil {
				if ctx.Err() != nil {
					return Interrupted()
				}
				return err
			}
			return apiPrintSaved(app, saved)
		},
	}
	cmd.Flags().StringVar(&format, "format", api.OptOutExportJSON, "json (the export file) or text (one value per line)")
	apiOutputFlags(cmd, &target, "the export")
	return cmd
}

func newOptOutsImportCommand(app *App) *cobra.Command {
	var format, note string
	var blockAddresses, yes bool
	cmd := &cobra.Command{
		Use:   "import <file|->",
		Short: "Add the targets of a file to the opt-out list (admins)",
		Long: "Admins only. Add the targets of a file (- reads stdin) to the opt-out list: an export file of " +
			"'scantor opt-outs export' (of this master or another one), a JSON array of its entries or of targets, " +
			"or text with one target per line (blank lines and lines starting with # are skipped). --format auto " +
			"(the default) reads JSON when the content starts with { or [, else text. The targets are sent as " +
			"written: the orchestrator parses them like 'scantor opt-outs create' and checks the import as a whole, " +
			"so one refused target fails it (each issue names its entry, or its line for text) and nothing is added. " +
			"A file of more than " + strconv.Itoa(api.OptOutImportMaxEntries) + " entries is sent in parts of " +
			strconv.Itoa(api.OptOutImportMaxEntries) + ", one after another and each checked as a whole: a line on " +
			"stderr names every part added, a refused part ends the import with the parts before it added, and " +
			"importing the file again after the fix adds the rest. " +
			"An import only adds: a new target becomes an opt-out, an existing opt-out at most starts blocking " +
			"addresses or gets the note it lacked; nothing is weakened or removed, so importing a file again " +
			"changes nothing. --block-addresses=false makes the domains of text lines and JSON strings DNS only and " +
			"--note sets their note; JSON entries carry their own. Prints how many opt-outs were created, updated " +
			"and left unchanged (-o json: every target with its opt-out id and outcome). " + optOutsConfirmHelp +
			" " + optOutsTargetHelp,
		Example: `  scantor opt-outs import opt-outs.json
  scantor opt-outs import ranges.txt --note "mail from the operator, 2026-10-21" --yes
  printf 'example.org\nexample.net\n' | scantor opt-outs import - --block-addresses=false`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			switch format {
			case optOutsImportAuto, optOutsImportJSON, optOutsImportText:
			default:
				return UsageError(fmt.Errorf("--format must be auto, json or text, not %q", apiTruncate(format, 40)))
			}
			noteSet, blockSet := cmd.Flags().Changed("note"), cmd.Flags().Changed("block-addresses")
			if noteSet && note == "" {
				return UsageError(errors.New("--note must not be empty"))
			}
			source := "@" + args[0]
			if args[0] == "-" {
				source = "-"
			}
			data, err := newAPIInputs(app).bytes("file", source)
			if err != nil {
				return err
			}
			in, err := optOutsReadImport(data, format, args[0])
			if err != nil {
				return err
			}
			if noteSet || blockSet {
				if !in.hasPlain() {
					return UsageError(errors.New("--block-addresses and --note apply to plain targets (text lines, " +
						"strings of a JSON array); the JSON entries carry their own"))
				}
				for i := range in.entries {
					if !in.plain[i] {
						continue
					}
					if blockSet {
						block := blockAddresses
						in.entries[i].BlockAddresses = &block
					}
					if noteSet {
						text := note
						in.entries[i].Note = &text
					}
				}
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			result, err := optOutsImportParts(cmd.Context(), app, client, in, yes)
			if err != nil {
				return err
			}
			return app.Output().Print(result, func(w io.Writer) error {
				_, err := fmt.Fprintf(w, "created %d, updated %d, unchanged %d\n", result.Created, result.Updated, result.Unchanged)
				return err
			})
		},
	}
	f := cmd.Flags()
	f.StringVar(&format, "format", optOutsImportAuto, "auto, json or text")
	f.BoolVar(&blockAddresses, "block-addresses", true, "text lines and JSON strings: block the addresses of domains too (false = DNS only)")
	f.StringVar(&note, "note", "", "text lines and JSON strings: note for the admins (why the targets were opted out)")
	f.BoolVar(&yes, "yes", false, "confirm targets that add broad coverage")
	return cmd
}

// optOutsImportParts imports the entries in parts of at most api.OptOutImportMaxEntries, one after another (the
// opt-out list may hold more than one import takes): the orchestrator checks and adds each part as a whole, a
// progress line names every part it added, and a refused part ends the import with the parts before it added.
// The result is that of one import of all entries.
func optOutsImportParts(ctx context.Context, app *App, client *api.Client, in *optOutsImportInput, confirm bool) (*api.OptOutImportResult, error) {
	total := &api.OptOutImportResult{Items: []api.OptOutImportItem{}}
	positions := map[string]int{}
	parts := (len(in.entries) + api.OptOutImportMaxEntries - 1) / api.OptOutImportMaxEntries
	for part := range parts {
		start := part * api.OptOutImportMaxEntries
		end := min(start+api.OptOutImportMaxEntries, len(in.entries))
		result, err := client.ImportOptOuts(ctx, api.ImportOptOuts{OptOuts: in.entries[start:end], Confirm: confirm})
		if err != nil {
			if ctx.Err() != nil {
				return nil, Interrupted()
			}
			err = apiWithHint(err, api.CodePayloadTooLarge, "split the file")
			err = optOutsImportIssues(optOutsConfirmHint(err), in.lines, start)
			if parts > 1 {
				err = optOutsImportPartError(err, part, parts, start, end)
			}
			return nil, err
		}
		if parts > 1 {
			app.Output().Infof("imported entries %d to %d (part %d of %d): created %d, updated %d, unchanged %d",
				start+1, end, part+1, parts, result.Created, result.Updated, result.Unchanged)
		}
		optOutsImportMerge(total, result, positions)
	}
	return total, nil
}

// optOutsImportPartError names the refused part of an import in several parts and, after the first part, that
// the parts before it were added.
func optOutsImportPartError(err error, part, parts, start, end int) error {
	apiErr, ok := api.AsError(err)
	if !ok {
		return err
	}
	out := *apiErr
	out.Message = fmt.Sprintf("entries %d to %d (part %d of %d): %s", start+1, end, part+1, parts, out.Message)
	if part > 0 {
		out.Message = strings.TrimRight(out.Message, ". ") +
			"; the parts before it were imported, and importing the file again leaves them unchanged"
	}
	return &out
}

// optOutsImportOutcomeRank orders the outcomes of a target that several parts of an import name, as one import of
// all entries reports it: created when a part created it, else updated when a part updated it.
var optOutsImportOutcomeRank = map[string]int{api.OptOutImportUnchanged: 0, api.OptOutImportUpdated: 1, api.OptOutImportCreated: 2}

// optOutsImportMerge adds the result of one part of an import to that of the parts before it (positions maps an
// opt-out id to its item): a target keeps the place of its first entry and its strongest outcome, and the counts
// count targets.
func optOutsImportMerge(total, part *api.OptOutImportResult, positions map[string]int) {
	for _, item := range part.Items {
		if i, ok := positions[item.ID]; ok {
			if optOutsImportOutcomeRank[item.Outcome] > optOutsImportOutcomeRank[total.Items[i].Outcome] {
				total.Items[i].Outcome = item.Outcome
			}
			continue
		}
		positions[item.ID] = len(total.Items)
		total.Items = append(total.Items, item)
	}
	total.Created, total.Updated, total.Unchanged = 0, 0, 0
	for _, item := range total.Items {
		switch item.Outcome {
		case api.OptOutImportCreated:
			total.Created++
		case api.OptOutImportUpdated:
			total.Updated++
		case api.OptOutImportUnchanged:
			total.Unchanged++
		}
	}
}

// optOutsImportInput holds the entries of an import file in file order: plain marks the entries given as a plain
// target (a text line or a JSON string), lines the line of every entry of text input (nil for JSON).
type optOutsImportInput struct {
	entries []api.ImportOptOutEntry
	plain   []bool
	lines   []int
}

func (in *optOutsImportInput) add(entry api.ImportOptOutEntry, plain bool, line int) {
	in.entries = append(in.entries, entry)
	in.plain = append(in.plain, plain)
	if line > 0 {
		in.lines = append(in.lines, line)
	}
}

func (in *optOutsImportInput) hasPlain() bool {
	for _, plain := range in.plain {
		if plain {
			return true
		}
	}
	return false
}

// optOutsExportFileEntry is an entry of an export file: the import entry plus the timestamps the import ignores.
// Other fields are refused, so a misspelt field never goes unnoticed.
type optOutsExportFileEntry struct {
	api.ImportOptOutEntry
	CreatedAt json.RawMessage `json:"createdAt"`
	UpdatedAt json.RawMessage `json:"updatedAt"`
}

// optOutsReadImport reads the entries of an import file (name is the argument, for messages).
func optOutsReadImport(data []byte, format, name string) (*optOutsImportInput, error) {
	data = bytes.TrimPrefix(data, []byte("\uFEFF"))
	if format == optOutsImportAuto {
		format = optOutsImportText
		if trimmed := bytes.TrimSpace(data); len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[') {
			format = optOutsImportJSON
		}
	}
	var in *optOutsImportInput
	if format == optOutsImportJSON {
		var err error
		if in, err = optOutsReadJSON(data, name); err != nil {
			return nil, err
		}
	} else {
		in = optOutsReadText(data)
	}
	if len(in.entries) == 0 {
		return nil, ValidationError(fmt.Errorf("%s holds no targets", name))
	}
	return in, nil
}

// optOutsReadText reads one target per line; blank lines and lines starting with # are skipped.
func optOutsReadText(data []byte) *optOutsImportInput {
	in := &optOutsImportInput{lines: []int{}}
	for i, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		in.add(api.ImportOptOutEntry{Value: line}, true, i+1)
	}
	return in
}

// optOutsReadJSON reads an export file (an object with optOuts) or a JSON array of entries and targets.
func optOutsReadJSON(data []byte, name string) (*optOutsImportInput, error) {
	data = bytes.TrimSpace(data)
	if !json.Valid(data) {
		return nil, ValidationError(fmt.Errorf("%s is not valid JSON", name))
	}
	var items []json.RawMessage
	switch data[0] {
	case '{':
		var file struct {
			Format  *string           `json:"format"`
			Version *int              `json:"version"`
			OptOuts []json.RawMessage `json:"optOuts"`
		}
		if err := json.Unmarshal(data, &file); err != nil {
			return nil, ValidationError(fmt.Errorf("%s is not an opt-out export: %w", name, err))
		}
		if file.Format != nil && *file.Format != api.OptOutExportFileFormat {
			return nil, ValidationError(fmt.Errorf("%s is not an opt-out export (format %q)", name, apiTruncate(*file.Format, 40)))
		}
		if file.Version != nil && *file.Version != api.OptOutExportFileVersion {
			return nil, ValidationError(fmt.Errorf("%s is an opt-out export of version %d; this CLI reads version %d (upgrade it)",
				name, *file.Version, api.OptOutExportFileVersion))
		}
		if file.OptOuts == nil {
			return nil, ValidationError(fmt.Errorf("%s has no optOuts list", name))
		}
		items = file.OptOuts
	case '[':
		if err := json.Unmarshal(data, &items); err != nil {
			return nil, ValidationError(fmt.Errorf("%s: %w", name, err))
		}
	default:
		return nil, ValidationError(fmt.Errorf("%s must be an opt-out export (an object) or an array of entries", name))
	}
	in := &optOutsImportInput{}
	for i, item := range items {
		var target *string
		if json.Unmarshal(item, &target) == nil {
			if target == nil {
				return nil, ValidationError(fmt.Errorf("%s: optOuts.%d: must be a target or an object with its value", name, i))
			}
			in.add(api.ImportOptOutEntry{Value: *target}, true, 0)
			continue
		}
		var entry optOutsExportFileEntry
		dec := json.NewDecoder(bytes.NewReader(item))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&entry); err != nil {
			return nil, ValidationError(fmt.Errorf("%s: optOuts.%d: %w", name, i, err))
		}
		if problem := optOutsEntryProblem(item); problem != "" {
			return nil, ValidationError(fmt.Errorf("%s: optOuts.%d: %s", name, i, problem))
		}
		in.add(entry.ImportOptOutEntry, false, 0)
	}
	return in, nil
}

// optOutsEntryProblem refuses what the decode of an entry object (item) would read as an absent field, as the
// orchestrator and the dashboard refuse it: a value that is not a string, a null or empty kind and a null
// blockAddresses. A null note stays allowed (no note), and so do the timestamps, which are not sent.
func optOutsEntryProblem(item json.RawMessage) string {
	var fields map[string]json.RawMessage
	if json.Unmarshal(item, &fields) != nil {
		return "must be a target or an object with its value"
	}
	if value := bytes.TrimSpace(fields["value"]); len(value) == 0 || value[0] != '"' {
		return "value must be a string"
	}
	if kind, ok := fields["kind"]; ok {
		switch string(bytes.TrimSpace(kind)) {
		case "null":
			return "kind must not be null"
		case `""`:
			return "kind must not be empty"
		}
	}
	if block, ok := fields["blockAddresses"]; ok && string(bytes.TrimSpace(block)) == "null" {
		return "blockAddresses must not be null"
	}
	return ""
}

// optOutsEntryPath matches the issue path of an import entry: optOuts.<i> and the field after it.
var optOutsEntryPath = regexp.MustCompile(`^optOuts\.(\d+)(?:\.(.+))?$`)

// optOutsImportIssues makes the issues of a refused import name the lines of text input ("line 7", "line 7 note"
// for an entry's field other than its value) or, for JSON input, the entries of the file (offset is the first
// entry of the refused part), and tells when the server returned only the first of them.
func optOutsImportIssues(err error, lines []int, offset int) error {
	apiErr, ok := api.AsError(err)
	if !ok || apiErr.Code != api.CodeValidationFailed || len(apiErr.Details) == 0 {
		return err
	}
	var details map[string]json.RawMessage
	var issues api.OptOutImportIssueDetails
	if json.Unmarshal(apiErr.Details, &details) != nil || json.Unmarshal(apiErr.Details, &issues) != nil {
		return err
	}
	out := *apiErr
	if lines != nil || offset > 0 {
		for i, issue := range issues.Issues {
			m := optOutsEntryPath.FindStringSubmatch(issue.Path)
			if m == nil {
				continue
			}
			index, convErr := strconv.Atoi(m[1])
			if convErr != nil {
				continue
			}
			index += offset
			var path string
			switch {
			case lines == nil:
				path = "optOuts." + strconv.Itoa(index)
				if m[2] != "" {
					path += "." + m[2]
				}
			case index < len(lines):
				path = fmt.Sprintf("line %d", lines[index])
				if m[2] != "" && m[2] != "value" {
					path += " " + m[2]
				}
			default:
				continue
			}
			issues.Issues[i].Path = path
		}
		encoded, marshalErr := json.Marshal(issues.Issues)
		if marshalErr != nil {
			return err
		}
		details["issues"] = encoded
		if out.Details, marshalErr = json.Marshal(details); marshalErr != nil {
			return err
		}
	}
	if issues.IssueCount > len(issues.Issues) {
		out.Message = strings.TrimRight(out.Message, ". ") + fmt.Sprintf("; the first %d of %d issues", len(issues.Issues), issues.IssueCount)
	}
	return &out
}
