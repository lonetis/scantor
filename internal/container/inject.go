package container

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"
)

// Paths of the injected runtime (docs/runtime.md §3.1).
const (
	BinaryPath = "/scantor/scantor"
	InDir      = "/scantor/in"
	OutDir     = "/scantor/out"
	SpecPath   = "/scantor/in/spec.json"
	UploadsDir = "/scantor/in/uploads"
)

// Runtime modes.
const (
	ModeWorker   = "worker"
	ModeLocal    = "local"
	ModeDescribe = "describe"
	ModeCheck    = "check"
)

// The container healthcheck of long-running runtime containers (docs/runtime.md §5.3): workers and
// local runs (test runs, dev runs) run `scantor runtime healthcheck`, which reads the runtime's
// heartbeat file. StartPeriod covers bootstrap, an inner dockerd (up to 60 s) and the broker connect;
// StartInterval reports a started runtime healthy within seconds. Engine API ≥ 1.44 (Docker 25, the
// node daemon's minimum) is required for StartInterval.
const (
	HealthInterval      = 30 * time.Second
	HealthTimeout       = 10 * time.Second
	HealthRetries       = 3
	HealthStartPeriod   = 2 * time.Minute
	HealthStartInterval = 5 * time.Second
)

// RuntimeHealthcheck returns the healthcheck of a runtime container in mode: the runtime's own check
// for worker and local mode, and NONE for the one-shot describe and check containers. Either way it
// replaces a HEALTHCHECK of the task image, which the Dockerfile policy declares ignored (W1).
func RuntimeHealthcheck(mode string) *container.HealthConfig {
	if mode != ModeWorker && mode != ModeLocal {
		return &container.HealthConfig{Test: []string{"NONE"}}
	}
	return &container.HealthConfig{
		Test:          []string{"CMD", BinaryPath, "runtime", "healthcheck"},
		Interval:      HealthInterval,
		Timeout:       HealthTimeout,
		Retries:       HealthRetries,
		StartPeriod:   HealthStartPeriod,
		StartInterval: HealthStartInterval,
	}
}

// The container healthcheck of the node resolver (docs/nodes.md §6.11): `scantor node resolver
// healthcheck` reads the resolver's state file and prints its stats as one JSON line. The 10 s interval
// with 3 retries notices a resolver that lost its upstream servers within about half a minute, and
// StartInterval reports a started resolver healthy within about a second: the daemon waits for that
// before it removes the resolver the new one replaces.
const (
	ResolverHealthInterval      = 10 * time.Second
	ResolverHealthTimeout       = 5 * time.Second
	ResolverHealthRetries       = 3
	ResolverHealthStartPeriod   = 30 * time.Second
	ResolverHealthStartInterval = time.Second
)

// ResolverHealthcheck returns the healthcheck of the node resolver container, which runs the scantor
// binary of the daemon's own image (ImageBinaryPath).
func ResolverHealthcheck() *container.HealthConfig {
	return &container.HealthConfig{
		Test:          []string{"CMD", ImageBinaryPath, "node", "resolver", "healthcheck"},
		Interval:      ResolverHealthInterval,
		Timeout:       ResolverHealthTimeout,
		Retries:       ResolverHealthRetries,
		StartPeriod:   ResolverHealthStartPeriod,
		StartInterval: ResolverHealthStartInterval,
	}
}

// The container healthcheck of the metrics helper (docs/nodes.md §6.13): `scantor node metrics
// healthcheck` checks that the helper's state file holds a fresh sample. The helper samples every two
// seconds; StartInterval reports a started helper healthy within about a second.
const (
	MetricsHealthInterval      = 10 * time.Second
	MetricsHealthTimeout       = 5 * time.Second
	MetricsHealthRetries       = 3
	MetricsHealthStartPeriod   = 30 * time.Second
	MetricsHealthStartInterval = time.Second
)

// MetricsHealthcheck returns the healthcheck of the metrics helper container, which runs the scantor
// binary of the daemon's own image (ImageBinaryPath).
func MetricsHealthcheck() *container.HealthConfig {
	return &container.HealthConfig{
		Test:          []string{"CMD", ImageBinaryPath, "node", "metrics", "healthcheck"},
		Interval:      MetricsHealthInterval,
		Timeout:       MetricsHealthTimeout,
		Retries:       MetricsHealthRetries,
		StartPeriod:   MetricsHealthStartPeriod,
		StartInterval: MetricsHealthStartInterval,
	}
}

// RuntimeEntrypoint returns ["/scantor/scantor", "runtime", mode, args...].
func RuntimeEntrypoint(mode string, args ...string) []string {
	return append([]string{BinaryPath, "runtime", mode}, args...)
}

// Binary is a static linux scantor binary to inject, held in memory (read once per process).
type Binary struct {
	data []byte
}

// LoadBinary reads the binary at path.
func LoadBinary(path string) (*Binary, error) {
	data, err := os.ReadFile(path) //nolint:gosec // the caller passes its own executable or the runtime cache path
	if err != nil {
		return nil, fmt.Errorf("read runtime binary: %w", err)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("read runtime binary %s: empty file", path)
	}
	return &Binary{data: data}, nil
}

// NewBinary wraps binary content (tests, extraction).
func NewBinary(data []byte) *Binary { return &Binary{data: data} }

// Size returns the binary size in bytes.
func (b *Binary) Size() int { return len(b.data) }

// File is an extra entry of the injection archive. Path is relative to "/" and must lie below
// "scantor/" (for example "scantor/in/spec.json"); parent directories are added with mode 0755.
type File struct {
	Path string
	Mode int64
	Data []byte
	// Dir marks a directory entry (Data must be empty).
	Dir bool
}

// LocalModeFiles returns the extra entries of a local-mode container: scantor/in/ (0755),
// scantor/in/spec.json (0644), scantor/in/uploads/<id> (0644) for each referenced upload, and
// scantor/out/ (01777).
func LocalModeFiles(spec []byte, uploads map[string][]byte) []File {
	files := []File{
		{Path: "scantor/in", Dir: true, Mode: 0o755},
		{Path: "scantor/in/spec.json", Mode: 0o644, Data: spec},
		{Path: "scantor/out", Dir: true, Mode: 0o1777},
	}
	ids := make([]string, 0, len(uploads))
	for id := range uploads {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	if len(ids) > 0 {
		files = append(files, File{Path: "scantor/in/uploads", Dir: true, Mode: 0o755})
	}
	for _, id := range ids {
		files = append(files, File{Path: "scantor/in/uploads/" + id, Mode: 0o644, Data: uploads[id]})
	}
	return files
}

// InjectionArchive writes the injection tar to w: the directory scantor/ (0755), the file
// scantor/scantor (0755) and the extra entries, all owned by 0:0 with a fixed mtime.
func InjectionArchive(w io.Writer, bin *Binary, extra []File) error {
	entries, err := injectionEntries(bin, extra)
	if err != nil {
		return err
	}
	return writeInjectionArchive(w, entries)
}

// injectionEntries validates the extra entries and returns every entry of the archive in path order,
// with the missing parent directories added.
func injectionEntries(bin *Binary, extra []File) ([]File, error) {
	if bin == nil || len(bin.data) == 0 {
		return nil, errors.New("injection archive: no runtime binary")
	}
	entries := []File{{Path: "scantor", Dir: true, Mode: 0o755}, {Path: "scantor/scantor", Mode: 0o755, Data: bin.data}}
	seen := map[string]bool{"scantor": true, "scantor/scantor": true}
	for _, f := range extra {
		p := path.Clean(f.Path)
		if p != f.Path || !strings.HasPrefix(p, "scantor/") || strings.Contains(p, "..") {
			return nil, fmt.Errorf("injection archive: invalid path %q", f.Path)
		}
		if f.Dir && len(f.Data) > 0 {
			return nil, fmt.Errorf("injection archive: directory %q has data", f.Path)
		}
		if seen[p] {
			continue
		}
		for dir := path.Dir(p); dir != "scantor" && !seen[dir]; dir = path.Dir(dir) {
			entries = append(entries, File{Path: dir, Dir: true, Mode: 0o755})
			seen[dir] = true
		}
		seen[p] = true
		entries = append(entries, f)
	}
	sort.SliceStable(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	return entries, nil
}

// writeInjectionArchive writes validated entries as a tar stream. File contents are written straight
// from their slices, so the archive is never held in memory as a whole.
func writeInjectionArchive(w io.Writer, entries []File) error {
	tw := tar.NewWriter(w)
	mtime := time.Unix(0, 0)
	for _, e := range entries {
		hdr := &tar.Header{Name: e.Path, Mode: e.Mode, ModTime: mtime, Uid: 0, Gid: 0, Format: tar.FormatPAX}
		if e.Dir {
			hdr.Typeflag = tar.TypeDir
			hdr.Name += "/"
		} else {
			hdr.Typeflag = tar.TypeReg
			hdr.Size = int64(len(e.Data))
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return fmt.Errorf("injection archive: %w", err)
		}
		if !e.Dir {
			if _, err := tw.Write(e.Data); err != nil {
				return fmt.Errorf("injection archive: %w", err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		return fmt.Errorf("injection archive: %w", err)
	}
	return nil
}

// Inject copies the runtime binary and the extra entries into a created (not yet started) container
// with one CopyToContainer at "/". The archive is streamed through a pipe instead of being built in
// memory first: buffering would copy the whole runtime binary (about 18 MB) once per injection, and a
// node that creates many workers at once (a scale-up, or a restart that recreates them) would hold one
// such copy per concurrent create.
func Inject(ctx context.Context, docker client.APIClient, containerID string, bin *Binary, extra []File) error {
	entries, err := injectionEntries(bin, extra)
	if err != nil {
		return err
	}
	pr, pw := io.Pipe()
	written := make(chan error, 1)
	go func() {
		err := writeInjectionArchive(pw, entries)
		_ = pw.CloseWithError(err)
		written <- err
	}()
	_, err = docker.CopyToContainer(ctx, containerID, client.CopyToContainerOptions{
		DestinationPath: "/",
		Content:         pr,
	})
	// Unblocks the writer when the request ended before it read the whole archive (CloseWithError of
	// a pipe always returns nil).
	_ = pr.CloseWithError(errors.New("inject: the copy request ended"))
	writeErr := <-written
	if err != nil {
		return fmt.Errorf("inject runtime into %s: %w", shortID(containerID), err)
	}
	if writeErr != nil {
		return fmt.Errorf("inject runtime into %s: %w", shortID(containerID), writeErr)
	}
	return nil
}

// Injected reports whether the runtime binary already exists in the container (an exited container
// restarted in place keeps its writable layer).
func Injected(ctx context.Context, docker client.APIClient, containerID string) (bool, error) {
	_, err := docker.ContainerStatPath(ctx, containerID, client.ContainerStatPathOptions{Path: BinaryPath})
	if err == nil {
		return true, nil
	}
	if isNotFound(err) {
		return false, nil
	}
	return false, fmt.Errorf("stat %s in %s: %w", BinaryPath, shortID(containerID), err)
}

// RuntimeContainer describes a task container whose entrypoint is the injected runtime.
type RuntimeContainer struct {
	Name    string
	Image   string
	Mode    string
	Args    []string
	Env     []string
	Labels  map[string]string
	Profile Profile
	// StopTimeoutSeconds is the grace between SIGTERM and SIGKILL; 0 keeps Docker's default.
	StopTimeoutSeconds int
}

// CreateOptions returns the ContainerCreate options: entrypoint /scantor/scantor runtime <mode>,
// an explicit empty Cmd, the image's WORKDIR and USER, the managed labels as run-time labels, the
// runtime healthcheck, the hardening profile and exactly one network.
func (r RuntimeContainer) CreateOptions() (client.ContainerCreateOptions, error) {
	if r.Name == "" || r.Image == "" || r.Mode == "" {
		return client.ContainerCreateOptions{}, errors.New("runtime container: name, image and mode are required")
	}
	if r.Labels[LabelManaged] != "true" {
		return client.ContainerCreateOptions{}, errors.New("runtime container: managed labels are required")
	}
	hc, err := r.Profile.HostConfig()
	if err != nil {
		return client.ContainerCreateOptions{}, err
	}
	cfg := &container.Config{
		Image:       r.Image,
		Entrypoint:  RuntimeEntrypoint(r.Mode, r.Args...),
		Cmd:         []string{},
		Env:         r.Env,
		Labels:      r.Labels,
		StopSignal:  "SIGTERM",
		Healthcheck: RuntimeHealthcheck(r.Mode),
	}
	if r.StopTimeoutSeconds > 0 {
		t := r.StopTimeoutSeconds
		cfg.StopTimeout = &t
	}
	opts := client.ContainerCreateOptions{Name: r.Name, Config: cfg, HostConfig: hc}
	if nm := r.Profile.NetworkMode; nm != NetworkNone && nm != NetworkHost {
		opts.NetworkingConfig = &network.NetworkingConfig{EndpointsConfig: map[string]*network.EndpointSettings{nm: {}}}
	}
	return opts, nil
}

func shortID(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}
