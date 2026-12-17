package cli

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/spf13/cobra"
	"golang.org/x/sync/errgroup"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/exporttables"
	"github.com/lonetis/scantor/internal/redact"
)

// `scantor exports download` (docs/guide/exports.md): downloads a parquet export into a local directory with the
// caller's export link, which the command fetches itself (getExportLinks) and never prints. SHA256SUMS is verified
// against the hash the API returns, every other object of the export against SHA256SUMS, and every listed file
// against the size and SHA-256 of its files-table row. An export link answers with one redirect to a presigned URL
// on the export's files origin (pinned); partial files resume with Range requests, and a link that answers 410 is
// replaced once by a new one. Every write goes through an os.Root of the directory, to paths of the export path
// grammar (internal/exporttables/paths.go).

func init() {
	registerCommand("exports", newExportsDownloadCommand)
}

const (
	// apiExportDownloadTimeout is the default wait for a parquet export to become ready.
	apiExportDownloadTimeout = 24 * time.Hour
	// apiExportParallelMax bounds --parallel.
	apiExportParallelMax = 64
	// apiPartialSuffix marks a file that is still being downloaded; it is renamed once verified.
	apiPartialSuffix = ".scantor-partial"
	// apiAria2ControlSuffix is aria2c's control file next to a file it has not finished. aria2c preallocates large
	// files at their full size, so such a file has its recorded size but not its content.
	apiAria2ControlSuffix = ".aria2"
	// apiExportFailuresShown is the number of failures the result lists.
	apiExportFailuresShown = 20
	// apiExportSmallMaxBytes bounds SHA256SUMS and the export manifest, which are read into memory (an export of
	// 10 000 parts has a manifest of about 15 MB).
	apiExportSmallMaxBytes = 64 << 20
	// apiExportRetryAfterMax caps a Retry-After of the API or the file storage.
	apiExportRetryAfterMax = time.Minute
	// apiExportProgressInterval is the interval of progress lines when stderr is not a terminal; a terminal gets a
	// live line every apiExportLiveInterval.
	apiExportProgressInterval = 10 * time.Second
	apiExportLiveInterval     = time.Second
)

// apiExportRetry retries temporary download failures: network errors, 5xx, 429 and refused (expired) presigned URLs.
// Every attempt requests the export link again, so it redirects to a fresh presigned URL. Tests shorten it.
var apiExportRetry = api.RetryPolicy{Initial: time.Second, Max: 30 * time.Second, Factor: 2, Jitter: api.JitterFull, MaxAttempts: 6}

// apiExportIdleTimeout ends a transfer that receives no byte for this long (apiIdleBody); the attempt is retried.
// Tests shorten it.
var apiExportIdleTimeout = 2 * time.Minute

var (
	// apiExportPartObject matches the objects of one part and captures the part number.
	apiExportPartObject = regexp.MustCompile(`^(?:tables/(?:analyses|files)/part|lists/files)-([0-9]{5})-[0-9a-f]{8}\.`)
	// apiExportPartsItem is one item of --parts: a part number or a range.
	apiExportPartsItem = regexp.MustCompile(`^([0-9]{1,5})(?:-([0-9]{1,5}))?$`)
	apiSHA256Hex       = regexp.MustCompile(`^[0-9a-f]{64}$`)
	apiContentRange    = regexp.MustCompile(`^bytes ([0-9]+)-[0-9]+/(?:[0-9]+|\*)$`)
)

type apiExportDownloadOptions struct {
	dir      string
	files    bool
	parts    string
	parallel int
	verify   bool
	force    bool
	timeout  time.Duration
}

func newExportsDownloadCommand(app *App) *cobra.Command {
	var o apiExportDownloadOptions
	cmd := &cobra.Command{
		Use:   "download <export>",
		Short: "Download a parquet export and its files",
		Long: "Download a parquet export into a directory: the export manifest, SHA256SUMS, the analyses and files " +
			"tables and the download lists, each verified against SHA256SUMS, whose own hash comes from the API. With " +
			"--files the command also downloads every file the download lists name to files/<seq>/<fileId>/<safeName>, " +
			"each verified by its size and SHA-256 (the files table keeps the original names). It waits until the " +
			"export is ready (--timeout).\n\n" +
			"The directory (--dir; by default scantor-export-<first 8 characters of the export id> in the current " +
			"directory, which the docker shim mounts) must be empty or hold an earlier download of the same export, " +
			"unless --force. Running the command again resumes: a file present with its recorded size is skipped and " +
			"partial files continue where they stopped. A file next to an aria2c control file (<file>.aria2) is " +
			"unfinished and downloaded again. --verify re-hashes the files it would skip and downloads those that " +
			"differ; use it after another tool wrote into the directory. --parts limits the download to some parts, " +
			"such as 0,3-5; --parallel sets the number of parallel downloads.\n\n" +
			"The command gets your export link itself and never prints it. Export links use the public URL of the " +
			"instance and do not work through its tunnel URL. -o json prints the counts of downloaded, skipped and " +
			"failed tables and files and the first failures.\n\n" +
			"Exit status: 0 when everything is downloaded and verified; 3 when a download failed or was corrupt (run " +
			"the command again to retry it), when the export's links stopped working or on interrupt; 2 for invalid " +
			"flags, a directory with other content and an export that is not a parquet export.",
		Example: `  scantor exports download 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b --files
  scantor exports download 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b --dir results --parts 0,3-5 --parallel 16
  scantor exports download 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b --files --verify -o json`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if o.parallel < 1 || o.parallel > apiExportParallelMax {
				return UsageError(fmt.Errorf("--parallel must be between 1 and %d", apiExportParallelMax))
			}
			if o.timeout < 0 {
				return UsageError(errors.New("--timeout must not be negative"))
			}
			parts, err := apiParseExportParts(o.parts)
			if err != nil {
				return err
			}
			cfg, err := app.Config()
			if err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			export, err := apiGetParquetExport(ctx, client, args[0])
			if err != nil {
				return err
			}
			dir := o.dir
			if dir == "" {
				dir = "scantor-export-" + apiShortID(export.ID)
			}
			// Before the wait, so a directory with other content fails at once; apiOpenExportDir checks again.
			if err := apiCheckExportDir(dir, export.ID, o.force); err != nil {
				return err
			}
			export, err = apiWaitParquetExport(ctx, app, client, export, o.timeout)
			if err != nil {
				return err
			}
			// After the wait: the part count is final only once the export is ready.
			if err := parts.check(export.Parquet.Parts); err != nil {
				return err
			}
			if tunnel, publicURL := apiThroughTunnel(ctx, client); tunnel {
				app.Output().Warnf("export links work only where %s is reachable, not through the tunnel URL", publicURL)
			}
			root, err := apiOpenExportDir(dir, export.ID, o.force)
			if err != nil {
				return err
			}
			defer root.Close()
			// The links and the presigned URLs never get the API key: a client of the same transport policy, with
			// as many connections per host as parallel downloads.
			httpClient, err := api.Policy{CACertPEM: cfg.CACert, MaxConnsPerHost: o.parallel}.HTTPClient()
			if err != nil {
				return PlatformError(err)
			}
			d := &apiExportDownloader{app: app, client: client, http: httpClient, root: root, dir: dir, export: export, opts: o, parts: parts}
			return d.run(ctx)
		},
	}
	f := cmd.Flags()
	f.StringVar(&o.dir, "dir", "", "download into this directory (default scantor-export-<first 8 characters of the export id>)")
	f.BoolVar(&o.files, "files", false, "also download every file the download lists name")
	f.StringVar(&o.parts, "parts", "", "only these parts: part numbers and ranges, comma-separated (0,3-5)")
	f.IntVar(&o.parallel, "parallel", 8, fmt.Sprintf("number of parallel downloads (1–%d)", apiExportParallelMax))
	f.BoolVar(&o.verify, "verify", false, "re-hash files that are already complete and download those that differ")
	f.BoolVar(&o.force, "force", false, "download into a directory that holds other content")
	f.DurationVar(&o.timeout, "timeout", apiExportDownloadTimeout, "give up waiting for the export to be ready after this duration (0 = no limit)")
	return cmd
}

// apiGetParquetExport returns the export without waiting; an export of another format is a usage error.
func apiGetParquetExport(ctx context.Context, client *api.Client, id string) (*api.Export, error) {
	export, err := client.GetExport(ctx, id, 0)
	if err != nil {
		return nil, interruptedOr(ctx, err)
	}
	if export.Format != api.ExportParquet {
		return nil, UsageError(fmt.Errorf("export %s is a %s export, not a parquet export: use scantor exports get %s --file <file>", export.ID, export.Format, export.ID))
	}
	return export, nil
}

// apiWaitParquetExport returns the parquet export (from apiGetParquetExport) once it is ready; a failed one is a
// platform error.
func apiWaitParquetExport(ctx context.Context, app *App, client *api.Client, export *api.Export, timeout time.Duration) (*api.Export, error) {
	if !export.Settled() {
		if out := app.Output(); !out.JSON() {
			out.Infof("export %s is %s; waiting…", export.ID, export.State)
		}
		id := export.ID
		var err error
		export, err = apiPollUntil(ctx, timeout, "export "+export.ID, func(ctx context.Context, wait int) (*api.Export, bool, error) {
			e, err := client.GetExport(ctx, id, wait)
			if err != nil {
				return nil, false, err
			}
			return e, e.Settled(), nil
		})
		if err != nil {
			return nil, err
		}
	}
	if export.State == api.ExportFailed {
		msg := "export " + export.ID + " failed"
		if export.Error != nil {
			msg += fmt.Sprintf(": %s (%s)", export.Error.Message, export.Error.Code)
		}
		return nil, PlatformError(errors.New(msg))
	}
	if export.Parquet == nil {
		return nil, PlatformError(fmt.Errorf("export %s is ready without its parquet summary", export.ID))
	}
	return export, nil
}

// apiExportParts are the parts --parts selects; nil selects every part.
type apiExportParts map[int]bool

func (p apiExportParts) has(n int) bool { return p == nil || p[n] }

// apiParseExportParts parses --parts: comma-separated part numbers and ranges (0,3-5).
func apiParseExportParts(spec string) (apiExportParts, error) {
	if spec == "" {
		return nil, nil
	}
	set := apiExportParts{}
	for _, item := range strings.Split(spec, ",") {
		m := apiExportPartsItem.FindStringSubmatch(strings.TrimSpace(item))
		if m == nil {
			return nil, UsageError(fmt.Errorf("invalid --parts %q: use part numbers and ranges, such as 0,3-5", apiTruncate(spec, 80)))
		}
		first, _ := strconv.Atoi(m[1])
		last := first
		if m[2] != "" {
			last, _ = strconv.Atoi(m[2])
		}
		if last < first || last >= exporttables.MaxParts {
			return nil, UsageError(fmt.Errorf("invalid --parts range %q", apiTruncate(item, 40)))
		}
		for n := first; n <= last; n++ {
			set[n] = true
		}
	}
	return set, nil
}

// check refuses parts the export does not have.
func (p apiExportParts) check(parts int) error {
	for n := range p {
		if n >= parts {
			return UsageError(fmt.Errorf("--parts: the export has %s, numbered from 0", countNoun(parts, "part", "parts")))
		}
	}
	return nil
}

// apiOpenExportDir creates or opens the download directory. An existing directory must be empty (but for partial
// files of an interrupted start) or hold an earlier download of the same export (its export manifest), unless force.
func apiOpenExportDir(dir, exportID string, force bool) (*os.Root, error) {
	info, err := os.Stat(dir)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if err := os.MkdirAll(dir, 0o750); err != nil {
			return nil, ValidationError(fmt.Errorf("create %s: %w", dir, err))
		}
	case err != nil:
		return nil, ValidationError(err)
	case !info.IsDir():
		return nil, ValidationError(fmt.Errorf("%s is not a directory", dir))
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, ValidationError(err)
	}
	if force {
		return root, nil
	}
	reusable, err := apiExportDirReusable(root, exportID)
	if err != nil || !reusable {
		_ = root.Close()
		if err == nil {
			err = fmt.Errorf("%s holds other files than a download of export %s: use an empty directory (--dir) or --force", dir, exportID)
		}
		return nil, ValidationError(err)
	}
	return root, nil
}

// apiCheckExportDir fails when apiOpenExportDir would refuse the directory, without creating a missing one. The
// command calls it before it waits for the export, so the user learns it before the wait.
func apiCheckExportDir(dir, exportID string, force bool) error {
	if _, err := os.Stat(dir); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	root, err := apiOpenExportDir(dir, exportID, force)
	if err != nil {
		return err
	}
	return root.Close()
}

// apiExportDirReusable reports whether the directory is empty but for partial files, or holds the export manifest
// of the export (a download to resume).
func apiExportDirReusable(root *os.Root, exportID string) (bool, error) {
	data, err := apiReadRootFile(root, "manifest.json", apiExportSmallMaxBytes)
	switch {
	case err == nil:
		m, err := apiParseExportManifest(data)
		return err == nil && m.Export.ID == exportID, nil
	case !errors.Is(err, fs.ErrNotExist):
		return false, err
	}
	d, err := root.Open(".")
	if err != nil {
		return false, err
	}
	defer d.Close()
	entries, err := d.ReadDir(-1)
	if err != nil {
		return false, err
	}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), apiPartialSuffix) {
			return false, nil
		}
	}
	return true, nil
}

// apiReadRootFile reads a file of the root of at most limit bytes.
func apiReadRootFile(root *os.Root, name string, limit int64) ([]byte, error) {
	f, err := root.Open(filepath.FromSlash(name))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%s is larger than %s", name, HumanBytes(limit))
	}
	return data, nil
}

// apiExportObject is one own object of the export, from SHA256SUMS.
type apiExportObject struct {
	path   string
	sha256 string
	// part is the object's part number; -1 for manifest.json.
	part int
}

// apiParseExportSums parses SHA256SUMS: one `<sha256>  <path>` line per object of the export (the export manifest,
// the table parts and the download lists), sorted by path, LF line endings and a final newline.
func apiParseExportSums(data []byte) ([]apiExportObject, error) {
	text := string(data)
	if !strings.HasSuffix(text, "\n") {
		return nil, errors.New("SHA256SUMS does not end with a newline")
	}
	seen := map[string]bool{}
	var objects []apiExportObject
	for i, line := range strings.Split(strings.TrimSuffix(text, "\n"), "\n") {
		sum, p, ok := strings.Cut(line, "  ")
		if !ok || !apiSHA256Hex.MatchString(sum) || !exporttables.ObjectPath.MatchString(p) || p == "SHA256SUMS" ||
			strings.HasPrefix(p, "index.") || seen[p] {
			return nil, fmt.Errorf("line %d of SHA256SUMS is not the hash of an object of the export", i+1)
		}
		seen[p] = true
		part := -1
		if m := apiExportPartObject.FindStringSubmatch(p); m != nil {
			part, _ = strconv.Atoi(m[1])
		}
		objects = append(objects, apiExportObject{path: p, sha256: sum, part: part})
	}
	if !seen["manifest.json"] {
		return nil, errors.New("SHA256SUMS does not list manifest.json")
	}
	return objects, nil
}

// apiExportManifest holds the fields of the export manifest (schemas/export-manifest.schema.json) the download
// needs: the export id, the sizes of the objects and the number of listed files of each part.
type apiExportManifest struct {
	Export struct {
		ID string `json:"id"`
	} `json:"export"`
	Tables struct {
		Analyses struct {
			Parts []apiExportManifestObject `json:"parts"`
		} `json:"analyses"`
		Files struct {
			Parts []apiExportManifestObject `json:"parts"`
		} `json:"files"`
	} `json:"tables"`
	Lists []apiExportManifestObject `json:"lists"`
}

type apiExportManifestObject struct {
	Part  int    `json:"part"`
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
	// Listed is the number of listed files of a files table part.
	Listed int64 `json:"listed"`
}

func apiParseExportManifest(data []byte) (*apiExportManifest, error) {
	var m apiExportManifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("the export manifest is not valid JSON: %w", err)
	}
	return &m, nil
}

// sizes returns the byte size of every table part and download list by path.
func (m *apiExportManifest) sizes() map[string]int64 {
	sizes := map[string]int64{}
	for _, list := range [][]apiExportManifestObject{m.Tables.Analyses.Parts, m.Tables.Files.Parts, m.Lists} {
		for _, o := range list {
			sizes[o.Path] = o.Bytes
		}
	}
	return sizes
}

// listed returns the number of listed files of every part by part number.
func (m *apiExportManifest) listed() map[int]int64 {
	listed := map[int]int64{}
	for _, o := range m.Tables.Files.Parts {
		listed[o.Part] = o.Listed
	}
	return listed
}

// apiExportRetryable is a failure a new attempt may overcome. after is the server's Retry-After; immediate skips the
// backoff (a renewed link).
type apiExportRetryable struct {
	err       error
	after     time.Duration
	immediate bool
}

func (e *apiExportRetryable) Error() string { return e.err.Error() }
func (e *apiExportRetryable) Unwrap() error { return e.err }

// apiExportAbort ends the whole download: the export's links no longer work.
type apiExportAbort struct{ err error }

func (e *apiExportAbort) Error() string { return e.err.Error() }
func (e *apiExportAbort) Unwrap() error { return e.err }

// errAPIExportCorrupt marks a download whose size or SHA-256 differs from what the export recorded.
var errAPIExportCorrupt = errors.New("corrupt download")

// errAPIExportListMismatch marks a download list that does not match its files table.
var errAPIExportListMismatch = errors.New("the download list does not match the files table")

// errAPIExportManifestMismatch marks a files table whose number of listed files differs from the export manifest's.
var errAPIExportManifestMismatch = errors.New("the files table does not list as many files as the export manifest")

// apiExportLinkState is the current export link of a download, renewed once when the link answers 410.
type apiExportLinkState struct {
	mu   sync.Mutex
	base string
	// origin is the files origin: every link must redirect there.
	origin   *url.URL
	sums     api.ExportObjectRef
	manifest api.ExportObjectRef
	gen      int
	renewed  bool
	gone     error
	exportID string
	// getLinks fetches the export's links anew (getExportLinks).
	getLinks func(ctx context.Context) (*api.ExportLinks, error)
}

// set validates and installs the links of the export. The error never names the link.
func (s *apiExportLinkState) set(l *api.ExportLinks) error {
	base, err := url.Parse(l.Base)
	if l.ExportID != s.exportID || err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Host == "" ||
		base.User != nil || base.RawQuery != "" || base.Fragment != "" || !apiExportLinkPath(base.Path, s.exportID) {
		return PlatformError(errors.New("the orchestrator returned an invalid export link"))
	}
	origin, err := url.Parse(l.FilesOrigin)
	if err != nil || (origin.Scheme != "http" && origin.Scheme != "https") || origin.Host == "" || (origin.Path != "" && origin.Path != "/") {
		return PlatformError(fmt.Errorf("the orchestrator returned an invalid files origin %q", apiTruncate(l.FilesOrigin, 80)))
	}
	s.base, s.origin, s.sums, s.manifest = l.Base, origin, l.Sums, l.Manifest
	return nil
}

// apiExportLinkPath reports whether p is `/dl/<exportId>/sdl_…/`.
func apiExportLinkPath(p, exportID string) bool {
	rest, ok := strings.CutPrefix(p, "/dl/"+exportID+"/")
	token, ok2 := strings.CutSuffix(rest, "/")
	return ok && ok2 && exporttables.LinkTokenPattern.MatchString(token)
}

// current returns the link, the files origin and the generation of the link.
func (s *apiExportLinkState) current() (string, *url.URL, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.base, s.origin, s.gen
}

// renew replaces the link of generation gen after it answered 410: once per download. A second 410, or an export
// the API no longer serves links for, ends the download (*apiExportAbort); a temporary API failure is retryable.
func (s *apiExportLinkState) renew(ctx context.Context, gen int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case s.gone != nil:
		return s.gone
	case gen != s.gen:
		return nil // another download renewed it already
	case s.renewed:
		s.gone = &apiExportAbort{PlatformError(errors.New("the export's download links no longer work: the export was " +
			"deleted or expired, its links were revoked or you lost access to its scan"))}
		return s.gone
	}
	links, err := s.getLinks(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if api.Temporary(err) {
			return &apiExportRetryable{err: err}
		}
		// The API's message only: wrapping the *api.Error would make it replace this one when printed.
		msg := err.Error()
		if apiErr, ok := api.AsError(err); ok {
			msg = apiErr.Message
		}
		s.gone = &apiExportAbort{PlatformError(errors.New("the export's download links no longer work: " + msg))}
		return s.gone
	}
	if err := s.set(links); err != nil {
		s.gone = &apiExportAbort{err}
		return s.gone
	}
	s.gen++
	s.renewed = true
	return nil
}

// apiSameOrigin reports whether u is on origin (scheme, host and port, default ports applied).
func apiSameOrigin(u, origin *url.URL) bool {
	port := func(v *url.URL) string {
		if p := v.Port(); p != "" {
			return p
		}
		if v.Scheme == "https" {
			return "443"
		}
		return "80"
	}
	return (u.Scheme == "http" || u.Scheme == "https") && u.Scheme == origin.Scheme &&
		strings.EqualFold(u.Hostname(), origin.Hostname()) && port(u) == port(origin)
}

// apiExportProgress counts the progress of a download for the progress line.
type apiExportProgress struct {
	objectsDone, objectsTotal atomic.Int64
	filesDone, filesTotal     atomic.Int64
	// bytesDone counts the bytes present locally (downloaded or skipped) of bytesTotal.
	bytesDone, bytesTotal atomic.Int64
	// transferred counts the bytes received, for the rate.
	transferred atomic.Int64
	filesPhase  atomic.Bool
}

// line renders `objects n/m · files n/m · 3.2 GiB / 210 GiB · 85.0 MiB/s`.
func (p *apiExportProgress) line(rate float64) string {
	parts := []string{fmt.Sprintf("objects %d/%d", p.objectsDone.Load(), p.objectsTotal.Load())}
	if p.filesPhase.Load() {
		parts = append(parts, fmt.Sprintf("files %d/%d", p.filesDone.Load(), p.filesTotal.Load()))
	}
	parts = append(parts, HumanBytes(max(0, p.bytesDone.Load()))+" / "+HumanBytes(p.bytesTotal.Load()), HumanBytes(int64(rate))+"/s")
	return strings.Join(parts, " · ")
}

// report prints the progress on stderr until stop is called: a live line on a terminal, else a line every
// apiExportProgressInterval.
func (p *apiExportProgress) report(out *Output) (stop func()) {
	live := apiIsTerminal(out.Err)
	interval := apiExportProgressInterval
	if live {
		interval = apiExportLiveInterval
	}
	done, finished := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(finished)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		last, lastAt, printed := p.transferred.Load(), time.Now(), false
		for {
			select {
			case <-done:
				if printed && live {
					_, _ = io.WriteString(out.Err, "\r\033[K")
				}
				return
			case now := <-ticker.C:
				n := p.transferred.Load()
				rate := float64(n-last) / max(now.Sub(lastAt).Seconds(), 0.001)
				last, lastAt, printed = n, now, true
				if live {
					_, _ = fmt.Fprintf(out.Err, "\r\033[K%s", p.line(rate))
				} else {
					out.Infof("%s", p.line(rate))
				}
			}
		}
	}()
	return func() {
		close(done)
		<-finished
	}
}

// apiExportCounts count the outcomes of one kind of download.
type apiExportCounts struct {
	listed, downloaded, skipped, failed, bytes atomic.Int64
}

// apiExportDownloadResult is the output of `exports download`. Bytes are the bytes received in this run.
type apiExportDownloadResult struct {
	Export   string                     `json:"export"`
	Dir      string                     `json:"dir"`
	Tables   apiExportDownloadTables    `json:"tables"`
	Files    *apiExportDownloadFiles    `json:"files"`
	Failures []apiExportDownloadFailure `json:"failures"`
}

// apiExportDownloadTables counts the export's own objects: the export manifest, SHA256SUMS, the table parts and the
// download lists.
type apiExportDownloadTables struct {
	Downloaded int64 `json:"downloaded"`
	Skipped    int64 `json:"skipped"`
	Failed     int64 `json:"failed"`
	Bytes      int64 `json:"bytes"`
}

// apiExportDownloadFiles counts the listed files of the selected parts (--files): listed is the export manifest's
// count, and downloaded + skipped + failed equals it unless the download was interrupted or aborted.
type apiExportDownloadFiles struct {
	Listed     int64 `json:"listed"`
	Downloaded int64 `json:"downloaded"`
	Skipped    int64 `json:"skipped"`
	Failed     int64 `json:"failed"`
	Bytes      int64 `json:"bytes"`
}

// apiExportDownloadFailure is one failed download, by its path in the directory.
type apiExportDownloadFailure struct {
	Path  string `json:"path"`
	Error string `json:"error"`
}

// apiExportDownloader downloads one parquet export.
type apiExportDownloader struct {
	app    *App
	client *api.Client
	// http fetches links and presigned URLs, never with the API key.
	http   *http.Client
	root   *os.Root
	dir    string
	export *api.Export
	opts   apiExportDownloadOptions
	parts  apiExportParts

	links    apiExportLinkState
	progress apiExportProgress
	tables   apiExportCounts
	files    apiExportCounts

	mu       sync.Mutex
	verified map[string]bool
	failures []apiExportDownloadFailure
	failed   int
}

func (d *apiExportDownloader) run(ctx context.Context) error {
	d.verified = map[string]bool{}
	d.links.exportID = d.export.ID
	d.links.getLinks = func(ctx context.Context) (*api.ExportLinks, error) { return d.client.GetExportLinks(ctx, d.export.ID) }
	links, err := d.client.GetExportLinks(ctx, d.export.ID)
	if err != nil {
		return interruptedOr(ctx, err)
	}
	if err := d.links.set(links); err != nil {
		return err
	}
	stop := d.progress.report(d.app.Output())
	err = d.download(ctx)
	stop()
	return d.finish(ctx, err)
}

func (d *apiExportDownloader) download(ctx context.Context) error {
	objects, manifest, err := d.anchors(ctx)
	if err != nil {
		return err
	}
	if err := d.objects(ctx, objects, manifest.sizes()); err != nil {
		return err
	}
	if d.opts.files {
		return d.listedFiles(ctx, objects, manifest.listed())
	}
	return nil
}

// anchors downloads SHA256SUMS (verified against the API's hash) and the export manifest (verified against
// SHA256SUMS and the API) and returns the selected objects of SHA256SUMS and the manifest. It commits the manifest
// before SHA256SUMS, so a directory that holds an object of the export also holds its manifest (resume).
func (d *apiExportDownloader) anchors(ctx context.Context) ([]apiExportObject, *apiExportManifest, error) {
	sumsRef, manifestRef := d.links.sums, d.links.manifest
	d.progress.objectsTotal.Add(2)
	d.progress.bytesTotal.Add(sumsRef.Bytes + manifestRef.Bytes)
	sums, sumsPartial, err := d.anchor(ctx, "SHA256SUMS", sumsRef.Bytes, sumsRef.SHA256)
	if err != nil {
		return nil, nil, err
	}
	objects, err := apiParseExportSums(sums)
	if err != nil {
		return nil, nil, PlatformError(err)
	}
	i := slices.IndexFunc(objects, func(o apiExportObject) bool { return o.path == "manifest.json" })
	if objects[i].sha256 != manifestRef.SHA256 {
		return nil, nil, PlatformError(errors.New("the hash of the export manifest in SHA256SUMS differs from the API's"))
	}
	data, manifestPartial, err := d.anchor(ctx, "manifest.json", manifestRef.Bytes, manifestRef.SHA256)
	if err != nil {
		return nil, nil, err
	}
	manifest, err := apiParseExportManifest(data)
	if err != nil {
		return nil, nil, PlatformError(err)
	}
	if manifest.Export.ID != d.export.ID {
		return nil, nil, PlatformError(fmt.Errorf("the export manifest belongs to another export (%s)", apiTruncate(manifest.Export.ID, 40)))
	}
	for _, c := range []struct{ partial, path string }{{manifestPartial, "manifest.json"}, {sumsPartial, "SHA256SUMS"}} {
		if c.partial == "" {
			continue
		}
		if err := d.commit(c.partial, c.path); err != nil {
			return nil, nil, err
		}
	}
	var selected []apiExportObject
	for _, o := range objects {
		if o.part >= 0 && d.parts.has(o.part) {
			selected = append(selected, o)
		}
	}
	return selected, manifest, nil
}

// anchor returns the content of SHA256SUMS or the export manifest: the local file when it matches, else a verified
// download, left as its partial file (returned) until the caller commits it.
func (d *apiExportDownloader) anchor(ctx context.Context, p string, size int64, sum string) ([]byte, string, error) {
	if data, err := apiReadRootFile(d.root, p, apiExportSmallMaxBytes); err == nil && apiSHA256Of(data) == sum {
		d.skipped(&d.tables, int64(len(data)), &d.progress.objectsDone)
		d.markVerified(p, true)
		return data, "", nil
	}
	partial, n, err := d.fetchToPartial(ctx, exporttables.ObjectSeal, p, size, sum)
	if err != nil {
		if ctx.Err() != nil {
			return nil, "", Interrupted()
		}
		var abort *apiExportAbort
		if errors.As(err, &abort) {
			return nil, "", err
		}
		return nil, "", PlatformError(fmt.Errorf("download %s: %w", p, err))
	}
	data, err := apiReadRootFile(d.root, partial, apiExportSmallMaxBytes)
	if err != nil {
		return nil, "", PlatformError(err)
	}
	d.downloaded(&d.tables, n, &d.progress.objectsDone)
	d.markVerified(p, true)
	return data, partial, nil
}

// objects downloads the selected table parts and download lists in parallel; one that is present with the right
// hash is skipped.
func (d *apiExportDownloader) objects(ctx context.Context, objects []apiExportObject, sizes map[string]int64) error {
	size := func(p string) int64 {
		if n, ok := sizes[p]; ok {
			return n
		}
		return -1
	}
	d.progress.objectsTotal.Add(int64(len(objects)))
	for _, o := range objects {
		d.progress.bytesTotal.Add(max(0, size(o.path)))
	}
	g, gctx := errgroup.WithContext(ctx)
	g.SetLimit(d.opts.parallel)
	for _, o := range objects {
		g.Go(func() error {
			if sum, n, err := d.hashFile(o.path); err == nil && sum == o.sha256 {
				d.skipped(&d.tables, n, &d.progress.objectsDone)
				d.markVerified(o.path, true)
				return nil
			}
			n, err := d.transfer(gctx, exporttables.ObjectSeal, o.path, size(o.path), o.sha256)
			if err == nil {
				d.markVerified(o.path, true)
			}
			return d.settle(gctx, &d.tables, &d.progress.objectsDone, o.path, n, err)
		})
	}
	return g.Wait()
}

// apiExportPart is one part's files table and wget download list (empty when the part lists no file).
type apiExportPart struct {
	n     int
	table string
	list  string
	// listed is the part's number of listed files, from the export manifest.
	listed int64
}

// listedFiles downloads the listed files of the selected parts, part by part: the files table gives each file's
// size and SHA-256, the download list its file seal, in the same order. At most --parallel files are in flight, so
// memory stays bounded whatever the export's size. The files counts start from the export manifest's number of
// listed files of each part; a listed file the download cannot start (its part's table or list did not download,
// or they do not match) counts as failed, so listed = downloaded + skipped + failed.
func (d *apiExportDownloader) listedFiles(ctx context.Context, objects []apiExportObject, listed map[int]int64) error {
	byPart := map[int]*apiExportPart{}
	for _, o := range objects {
		isTable, isList := strings.HasPrefix(o.path, "tables/files/"), strings.HasPrefix(o.path, "lists/") && strings.HasSuffix(o.path, ".txt")
		if !isTable && !isList {
			continue
		}
		part := byPart[o.part]
		if part == nil {
			part = &apiExportPart{n: o.part, listed: listed[o.part]}
			byPart[o.part] = part
		}
		if isTable {
			part.table = o.path
		} else {
			part.list = o.path
		}
	}
	parts := make([]*apiExportPart, 0, len(byPart))
	for _, p := range byPart {
		if p.list != "" {
			parts = append(parts, p)
		}
	}
	slices.SortFunc(parts, func(a, b *apiExportPart) int { return a.n - b.n })
	for _, p := range parts {
		d.files.listed.Add(p.listed)
		d.progress.filesTotal.Add(p.listed)
		// The bytes of the progress line: one cheap pass over the local files tables.
		if d.isVerified(p.table) && d.isVerified(p.list) {
			_ = d.readListed(p.table, func(row exporttables.FileRow) error {
				d.progress.bytesTotal.Add(row.Size)
				return nil
			})
		}
	}
	d.progress.filesPhase.Store(true)
	g, gctx := errgroup.WithContext(ctx)
	g.SetLimit(d.opts.parallel)
	for _, p := range parts {
		if !d.isVerified(p.table) || !d.isVerified(p.list) {
			d.fail(fmt.Sprintf("files of part %d", p.n), errors.New("its files table or download list did not download"))
			d.unstarted(p.listed)
			continue
		}
		started, err := d.partFiles(gctx, g, p)
		if gctx.Err() != nil {
			break
		}
		if err == nil && started != p.listed {
			err = errAPIExportManifestMismatch
		}
		if err != nil {
			d.fail(p.list, err)
			d.unstarted(p.listed - started)
		}
	}
	return g.Wait()
}

// unstarted counts n listed files the download could not start as failed. A negative n (a files table that lists
// more files than the export manifest, all of them started) raises listed instead.
func (d *apiExportDownloader) unstarted(n int64) {
	if n < 0 {
		d.files.listed.Add(-n)
		d.progress.filesTotal.Add(-n)
		return
	}
	d.files.failed.Add(n)
	d.progress.filesDone.Add(n)
}

// readListed calls fn for every listed row of a local files table.
func (d *apiExportDownloader) readListed(table string, fn func(exporttables.FileRow) error) error {
	f, err := d.root.Open(filepath.FromSlash(table))
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	return exporttables.ReadFiles(f, info.Size(), func(row exporttables.FileRow) error {
		if row.Path == "" {
			return nil
		}
		return fn(row)
	})
}

// partFiles starts the download of every listed file of one part and returns the number it started; on a
// mismatch of the list and the table it stops there.
func (d *apiExportDownloader) partFiles(ctx context.Context, g *errgroup.Group, p *apiExportPart) (int64, error) {
	list, err := d.root.Open(filepath.FromSlash(p.list))
	if err != nil {
		return 0, err
	}
	defer list.Close()
	lines := bufio.NewScanner(list)
	lines.Buffer(make([]byte, 0, 512), 4096)
	var started int64
	err = d.readListed(p.table, func(row exporttables.FileRow) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !lines.Scan() {
			return errAPIExportListMismatch
		}
		line, ok := exporttables.ParseListLine(lines.Text())
		fp, okPath := exporttables.ParseFilePath(row.Path)
		if !ok || line.Seal == exporttables.ObjectSeal || line.Path != row.Path || !okPath || fp.FileID != row.FileID || fp.Seq != row.Seq {
			return errAPIExportListMismatch
		}
		file := apiExportFile{seal: line.Seal, path: row.Path, size: row.Size}
		if apiSHA256Hex.MatchString(row.SHA256) {
			file.sha256 = row.SHA256
		}
		started++
		g.Go(func() error { return d.file(ctx, file) })
		return nil
	})
	switch {
	case err != nil:
		return started, err
	case lines.Scan():
		return started, errAPIExportListMismatch
	default:
		return started, lines.Err()
	}
}

// apiExportFile is one listed file; sha256 is empty for an unverifiable file (its recorded hash is not one).
type apiExportFile struct {
	seal, path, sha256 string
	size               int64
}

// file downloads one listed file unless it is complete: present with its size (and, with --verify, its SHA-256) and
// without an aria2c control file. A file aria2c left unfinished has its full size when aria2c preallocated it, so it
// is downloaded again and the stale control file removed (the file's directory holds only this one file, so
// `<path>.aria2` can be nothing else).
func (d *apiExportDownloader) file(ctx context.Context, f apiExportFile) error {
	local := filepath.FromSlash(f.path)
	if !filepath.IsLocal(local) {
		// Only Windows refuses names of the grammar (CON, NUL, …).
		return d.settle(ctx, &d.files, &d.progress.filesDone, f.path, 0, errors.New("the file name is reserved on this system"))
	}
	control := local + apiAria2ControlSuffix
	unfinished := false
	if info, err := d.root.Lstat(control); err == nil && info.Mode().IsRegular() {
		unfinished = true
	}
	if info, err := d.root.Lstat(local); !unfinished && err == nil && info.Mode().IsRegular() && info.Size() == f.size {
		complete := !d.opts.verify || f.sha256 == ""
		if !complete {
			sum, _, err := d.hashFile(f.path)
			complete = err == nil && sum == f.sha256
		}
		if complete {
			d.skipped(&d.files, f.size, &d.progress.filesDone)
			return nil
		}
	}
	n, err := d.transfer(ctx, f.seal, f.path, f.size, f.sha256)
	if err == nil && unfinished {
		if rmErr := d.root.Remove(control); rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) {
			err = PlatformError(fmt.Errorf("remove %s: %w", f.path+apiAria2ControlSuffix, rmErr))
		}
	}
	return d.settle(ctx, &d.files, &d.progress.filesDone, f.path, n, err)
}

// settle counts the outcome of one download. A failure is recorded and the download goes on; an abort or an
// interrupt is returned and ends the download.
func (d *apiExportDownloader) settle(ctx context.Context, c *apiExportCounts, done *atomic.Int64, p string, n int64, err error) error {
	var abort *apiExportAbort
	switch {
	case err == nil:
		d.downloaded(c, n, done)
	case errors.As(err, &abort):
		return err
	case ctx.Err() != nil:
		return ctx.Err()
	default:
		c.failed.Add(1)
		c.bytes.Add(n)
		done.Add(1)
		d.fail(p, err)
	}
	return nil
}

func (d *apiExportDownloader) downloaded(c *apiExportCounts, n int64, done *atomic.Int64) {
	c.downloaded.Add(1)
	c.bytes.Add(n)
	done.Add(1)
}

func (d *apiExportDownloader) skipped(c *apiExportCounts, size int64, done *atomic.Int64) {
	c.skipped.Add(1)
	done.Add(1)
	d.progress.bytesDone.Add(size)
}

func (d *apiExportDownloader) fail(p string, err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.failed++
	if len(d.failures) < apiExportFailuresShown {
		d.failures = append(d.failures, apiExportDownloadFailure{Path: p, Error: redact.String(err.Error())})
	}
}

// markVerified records whether an own object is present and verified.
func (d *apiExportDownloader) markVerified(p string, ok bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.verified[p] = ok
}

func (d *apiExportDownloader) isVerified(p string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.verified[p]
}

// hashFile returns the SHA-256 and size of a file of the directory.
func (d *apiExportDownloader) hashFile(p string) (string, int64, error) {
	f, err := d.root.Open(filepath.FromSlash(p))
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

func apiSHA256Of(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// transfer downloads one object or file to <path>.scantor-partial, verifies it and renames it to path. It returns
// the bytes received.
func (d *apiExportDownloader) transfer(ctx context.Context, seal, p string, size int64, sum string) (int64, error) {
	partial, n, err := d.fetchToPartial(ctx, seal, p, size, sum)
	if err != nil {
		return n, err
	}
	return n, d.commit(partial, p)
}

// commit makes a verified partial file the final file (0644, a downloaded export is the user's own data).
func (d *apiExportDownloader) commit(partial, p string) error {
	if err := d.root.Chmod(filepath.FromSlash(partial), 0o644); err != nil { //nolint:gosec // results are the user's own files
		return PlatformError(fmt.Errorf("write %s: %w", p, err))
	}
	if err := d.root.Rename(filepath.FromSlash(partial), filepath.FromSlash(p)); err != nil {
		return PlatformError(fmt.Errorf("write %s: %w", p, err))
	}
	return nil
}

// fetchToPartial downloads to <path>.scantor-partial, continuing a partial file, and verifies the size (when known,
// size ≥ 0) and SHA-256 (when known). A corrupt download (possibly a corrupt partial prefix) is deleted and retried
// once from scratch with a fresh link; a second one is an error and leaves no partial file.
func (d *apiExportDownloader) fetchToPartial(ctx context.Context, seal, p string, size int64, sum string) (string, int64, error) {
	partial := p + apiPartialSuffix
	if dir := path.Dir(p); dir != "." {
		if err := d.root.MkdirAll(filepath.FromSlash(dir), 0o750); err != nil {
			return "", 0, PlatformError(fmt.Errorf("create %s: %w", dir, err))
		}
	}
	var total int64
	for fresh := false; ; fresh = true {
		n, err := d.receive(ctx, seal, p, partial, size, sum, fresh)
		total += n
		if err == nil {
			return partial, total, nil
		}
		if errors.Is(err, errAPIExportCorrupt) {
			_ = d.root.Remove(filepath.FromSlash(partial))
			if !fresh {
				continue
			}
		}
		return "", total, err
	}
}

// apiPartialWriter appends to a partial file and hashes what it writes; err keeps a write failure apart from a read
// failure of the response.
type apiPartialWriter struct {
	f        *os.File
	h        hash.Hash
	progress *apiExportProgress
	err      error
}

func (w *apiPartialWriter) Write(b []byte) (int, error) {
	n, err := w.f.Write(b)
	w.h.Write(b[:n])
	w.progress.bytesDone.Add(int64(n))
	w.progress.transferred.Add(int64(n))
	if err != nil {
		w.err = err
	}
	return n, err
}

// receive runs the attempts of one download into the partial file: it continues the partial file with a Range
// request (or, fresh, starts it anew), retries temporary failures with apiExportRetry and resumes after a broken
// transfer, then verifies the size and SHA-256.
func (d *apiExportDownloader) receive(ctx context.Context, seal, p, partial string, size int64, sum string, fresh bool) (int64, error) {
	f, err := d.root.OpenFile(filepath.FromSlash(partial), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return 0, PlatformError(fmt.Errorf("write %s: %w", p, err))
	}
	defer f.Close()
	w := &apiPartialWriter{f: f, h: sha256.New(), progress: &d.progress}
	info, err := f.Stat()
	if err != nil {
		return 0, PlatformError(err)
	}
	offset := info.Size()
	d.progress.bytesDone.Add(offset)
	restart := func() error {
		d.progress.bytesDone.Add(-offset)
		offset = 0
		w.h.Reset()
		return f.Truncate(0)
	}
	if fresh || (size >= 0 && offset > size) {
		if err := restart(); err != nil {
			return 0, PlatformError(err)
		}
	} else if offset > 0 {
		if _, err := io.Copy(w.h, io.NewSectionReader(f, 0, offset)); err != nil {
			return 0, PlatformError(fmt.Errorf("read %s: %w", partial, err))
		}
	}
	var received int64
	// A partial file that already has every byte needs no request, only the verification.
	for attempt := 1; size < 0 || offset < size; attempt++ {
		resp, err := d.fetch(ctx, seal, p, offset)
		if err == nil {
			var n int64
			n, err = d.copyResponse(resp, f, w, &offset, size, restart)
			received += n
			if err == nil {
				break
			}
		}
		var retry *apiExportRetryable
		switch {
		case ctx.Err() != nil:
			return received, ctx.Err()
		case !errors.As(err, &retry) || attempt >= apiExportRetry.MaxAttempts:
			return received, err
		}
		delay := apiExportRetry.Delay(attempt)
		if retry.immediate {
			delay = 0
		}
		if err := apiExportSleep(ctx, max(delay, retry.after)); err != nil {
			return received, err
		}
	}
	if size >= 0 && offset != size {
		d.progress.bytesDone.Add(-offset)
		return received, fmt.Errorf("%w: got %d bytes, expected %d", errAPIExportCorrupt, offset, size)
	}
	if sum != "" && hex.EncodeToString(w.h.Sum(nil)) != sum {
		d.progress.bytesDone.Add(-offset)
		return received, fmt.Errorf("%w: the SHA-256 does not match the recorded one", errAPIExportCorrupt)
	}
	if err := f.Close(); err != nil {
		return received, PlatformError(fmt.Errorf("write %s: %w", p, err))
	}
	return received, nil
}

// copyResponse appends a 200, 206 or 416 response of the file storage to the partial file at *offset. With a known
// size it reads at most one byte more than is missing, so an oversized object cannot fill the disk.
func (d *apiExportDownloader) copyResponse(resp *http.Response, f *os.File, w *apiPartialWriter, offset *int64, size int64, restart func() error) (int64, error) {
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusRequestedRangeNotSatisfiable:
		// The range starts at the end: the partial file holds every byte (the verification decides).
		return 0, nil
	case http.StatusOK:
		if *offset > 0 {
			if err := restart(); err != nil {
				return 0, PlatformError(err)
			}
		}
	case http.StatusPartialContent:
		m := apiContentRange.FindStringSubmatch(resp.Header.Get("Content-Range"))
		if m == nil || m[1] != strconv.FormatInt(*offset, 10) {
			if err := restart(); err != nil {
				return 0, PlatformError(err)
			}
			return 0, &apiExportRetryable{err: errors.New("the file storage answered another byte range"), immediate: true}
		}
	}
	if _, err := f.Seek(*offset, io.SeekStart); err != nil {
		return 0, PlatformError(err)
	}
	var body io.Reader = resp.Body
	if size >= 0 {
		body = io.LimitReader(resp.Body, size-*offset+1)
	}
	n, err := io.Copy(w, body)
	*offset += n
	switch {
	case w.err != nil:
		return n, PlatformError(fmt.Errorf("write: %w", w.err))
	case err != nil:
		return n, &apiExportRetryable{err: fmt.Errorf("the transfer broke off: %s", apiExportNetError(err))}
	}
	return n, nil
}

// fetch requests the export link of one object or file (seal and path) and follows its one redirect to the file
// storage, which must be on the files origin. It returns a 200, 206 or 416 response; Range asks for the bytes from
// offset on when offset > 0. Errors are *apiExportRetryable (network, 5xx, 429, a refused presigned URL, a renewed
// link), *apiExportAbort (the links no longer work) or permanent (404 and other statuses, a foreign redirect).
func (d *apiExportDownloader) fetch(ctx context.Context, seal, p string, offset int64) (*http.Response, error) {
	base, origin, gen := d.links.current()
	link, err := d.request(ctx, base+seal+"/"+p, 0)
	if err != nil {
		return nil, err
	}
	switch link.StatusCode {
	case http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect:
		apiDrainClose(link)
	case http.StatusGone:
		apiDrainClose(link)
		if err := d.links.renew(ctx, gen); err != nil {
			return nil, err
		}
		return nil, &apiExportRetryable{err: errors.New("the export link was renewed"), immediate: true}
	default:
		defer link.Body.Close()
		return nil, apiExportStatusError("the export link", link)
	}
	target, err := url.Parse(link.Header.Get("Location"))
	if err != nil || !target.IsAbs() || !apiSameOrigin(target, origin) {
		return nil, fmt.Errorf("the export link redirected outside the export's file storage %s", origin.Scheme+"://"+origin.Host)
	}
	resp, err := d.request(ctx, target.String(), offset)
	if err != nil {
		return nil, err
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusPartialContent, http.StatusRequestedRangeNotSatisfiable:
		return resp, nil
	case http.StatusForbidden:
		// An expired presigned URL: the next attempt gets a fresh one.
		apiDrainClose(resp)
		return nil, &apiExportRetryable{err: errors.New("the file storage refused the presigned URL (HTTP 403)")}
	}
	defer resp.Body.Close()
	return nil, apiExportStatusError("the file storage", resp)
}

// request sends one credential-less GET (the docker shim rewrites loopback hosts, apiPresignedRequest), waits at
// most apiDownloadHeaderTimeout for the response headers and at most apiExportIdleTimeout for each next byte of the
// body. Closing the body releases the request.
func (d *apiExportDownloader) request(ctx context.Context, rawURL string, offset int64) (*http.Response, error) {
	rctx, cancel := context.WithCancel(ctx)
	req, err := apiPresignedRequest(rctx, d.app, rawURL)
	if err != nil {
		cancel()
		return nil, err
	}
	if offset > 0 {
		req.Header.Set("Range", "bytes="+strconv.FormatInt(offset, 10)+"-")
	}
	var timedOut atomic.Bool
	timer := time.AfterFunc(apiDownloadHeaderTimeout, func() { timedOut.Store(true); cancel() })
	resp, err := d.http.Do(req)
	timer.Stop()
	if err != nil {
		cancel()
		switch {
		case timedOut.Load():
			return nil, &apiExportRetryable{err: fmt.Errorf("no response within %s", apiDownloadHeaderTimeout)}
		case ctx.Err() != nil:
			return nil, ctx.Err()
		case errors.Is(err, api.ErrPlaintextRefused):
			return nil, errors.New(apiExportNetError(err))
		}
		return nil, &apiExportRetryable{err: errors.New(apiExportNetError(err))}
	}
	resp.Body = newAPIIdleBody(resp.Body, cancel, apiExportIdleTimeout)
	return resp, nil
}

// apiDrainClose reads the rest of a small response body (so the connection can be reused) and closes it.
func apiDrainClose(resp *http.Response) {
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	_ = resp.Body.Close()
}

// apiIdleBody is a response body that cancels its request when no byte arrives for idle, so a peer that keeps the
// connection open without sending fails the read ("no data for …", which the download retries with a Range request
// from a fresh presigned URL) instead of blocking its download slot. Closing it releases the request.
type apiIdleBody struct {
	io.ReadCloser
	idle    time.Duration
	timer   *time.Timer
	stalled atomic.Bool
	cancel  context.CancelFunc
}

func newAPIIdleBody(body io.ReadCloser, cancel context.CancelFunc, idle time.Duration) *apiIdleBody {
	b := &apiIdleBody{ReadCloser: body, idle: idle, cancel: cancel}
	b.timer = time.AfterFunc(idle, func() { b.stalled.Store(true); cancel() })
	return b
}

func (b *apiIdleBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if b.stalled.Load() {
		return n, fmt.Errorf("no data for %s", b.idle)
	}
	if n > 0 {
		b.timer.Reset(b.idle)
	}
	return n, err
}

func (b *apiIdleBody) Close() error {
	b.timer.Stop()
	err := b.ReadCloser.Close()
	b.cancel()
	return err
}

// apiExportNetError renders a transport error without its URL, which would name the export link.
func apiExportNetError(err error) string {
	var ue *url.Error
	if errors.As(err, &ue) {
		err = ue.Err
	}
	return redact.String(err.Error())
}

// apiExportStatusError classifies an unexpected status of an export link or of the file storage: 429 and 5xx are
// retryable (429 after its Retry-After), everything else fails the download.
func apiExportStatusError(what string, resp *http.Response) error {
	msg := fmt.Sprintf("%s answered HTTP %d", what, resp.StatusCode)
	var env struct {
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if body, err := io.ReadAll(io.LimitReader(resp.Body, 4096)); err == nil && json.Unmarshal(body, &env) == nil && env.Error != nil && env.Error.Message != "" {
		msg += ": " + apiTruncate(redact.String(env.Error.Message), 200)
	}
	err := errors.New(msg)
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		return &apiExportRetryable{err: err, after: apiRetryAfter(resp.Header.Get("Retry-After"))}
	case resp.StatusCode >= 500:
		return &apiExportRetryable{err: err}
	}
	return err
}

// apiRetryAfter parses a Retry-After in seconds, capped at apiExportRetryAfterMax.
func apiRetryAfter(v string) time.Duration {
	s, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil || s <= 0 {
		return 0
	}
	return min(time.Duration(s)*time.Second, apiExportRetryAfterMax)
}

// apiExportSleep waits for d or until ctx ends.
func apiExportSleep(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// finish prints the result and maps the outcome to the exit status.
func (d *apiExportDownloader) finish(ctx context.Context, err error) error {
	d.mu.Lock()
	result := apiExportDownloadResult{
		Export: d.export.ID,
		Dir:    d.dir,
		Tables: apiExportDownloadTables{
			Downloaded: d.tables.downloaded.Load(), Skipped: d.tables.skipped.Load(), Failed: d.tables.failed.Load(), Bytes: d.tables.bytes.Load(),
		},
		Failures: slices.Clone(d.failures),
	}
	failed := d.failed
	d.mu.Unlock()
	if result.Failures == nil {
		result.Failures = []apiExportDownloadFailure{}
	}
	if d.opts.files {
		result.Files = &apiExportDownloadFiles{
			Listed: d.files.listed.Load(), Downloaded: d.files.downloaded.Load(), Skipped: d.files.skipped.Load(),
			Failed: d.files.failed.Load(), Bytes: d.files.bytes.Load(),
		}
	}
	if printErr := d.app.Output().Print(result, func(w io.Writer) error { return apiWriteExportDownload(w, &result, failed) }); printErr != nil {
		return printErr
	}
	var abort *apiExportAbort
	switch {
	case ctx.Err() != nil || errors.Is(err, context.Canceled):
		return Interrupted()
	case errors.As(err, &abort):
		return abort.err
	case err != nil:
		return err
	case failed > 0:
		return PlatformError(fmt.Errorf("%s of export %s failed; run the command again to retry", countNoun(failed, "download", "downloads"), d.export.ID))
	}
	return nil
}

func apiWriteExportDownload(w io.Writer, r *apiExportDownloadResult, failed int) error {
	var kv apiKV
	kv.add("export", r.Export)
	kv.add("directory", r.Dir)
	t := r.Tables
	kv.add("tables", fmt.Sprintf("%d downloaded, %d skipped, %d failed (%s received)", t.Downloaded, t.Skipped, t.Failed, HumanBytes(t.Bytes)))
	if f := r.Files; f != nil {
		kv.add("files", fmt.Sprintf("%d listed: %d downloaded, %d skipped, %d failed (%s received)", f.Listed, f.Downloaded, f.Skipped, f.Failed, HumanBytes(f.Bytes)))
	}
	lines := make([]string, 0, len(r.Failures)+1)
	for _, f := range r.Failures {
		lines = append(lines, f.Path+": "+f.Error)
	}
	if more := failed - len(r.Failures); more > 0 {
		lines = append(lines, fmt.Sprintf("… and %d more", more))
	}
	kv.add("failed", strings.Join(lines, "\n"))
	return kv.write(w)
}
