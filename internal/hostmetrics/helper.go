package hostmetrics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// The metrics helper (docs/nodes.md §6.13) is the host-network container `scantor node metrics serve`
// that the node daemon runs from its own image: every Interval it reads the interface counters of the host
// network namespace, rewrites StatePath and prints the same sample as one line of JSON on stdout. The
// daemon reads the newest line from the container's log; the container healthcheck (`scantor node
// metrics healthcheck`) checks that the state file is fresh.

// StatePath is the state file of the metrics helper (tmpfs /run of its container).
const StatePath = "/run/scantor-metrics/state.json"

// SampleVersion is the version of the sample line.
const SampleVersion = 1

// DefaultInterval is the helper's sample interval.
const DefaultInterval = 2 * time.Second

// MaxSampleBytes bounds a sample line: with at most MaxInterfaces interfaces it stays below Docker's
// 4 KiB limit of a health output, which the healthcheck prints it as.
const MaxSampleBytes = 4096

// ErrCodeUnreadable is the error of a sample whose counters could not be read.
const ErrCodeUnreadable = "unreadable"

// Sample is one sample of the metrics helper: cumulative interface counters of the host network
// namespace at At (RFC 3339 with nanoseconds). Error is a fixed code (ErrCodeUnreadable) when the counters
// could not be read; Net is empty then.
type Sample struct {
	V     int         `json:"v"`
	Node  string      `json:"node"`
	Spec  string      `json:"spec"`
	At    string      `json:"at"`
	Net   []Interface `json:"net"`
	Error string      `json:"error,omitempty"`
}

// ParseSample parses a sample line of the helper of node with spec hash spec and returns it with its
// time. It refuses another version, node or spec, a malformed time, more than MaxInterfaces interfaces and
// invalid or duplicate interface names.
func ParseSample(line, node, spec string) (Sample, time.Time, error) {
	line = strings.TrimSpace(line)
	if len(line) > MaxSampleBytes {
		return Sample{}, time.Time{}, fmt.Errorf("sample of %d bytes", len(line))
	}
	var s Sample
	if err := json.Unmarshal([]byte(line), &s); err != nil {
		return Sample{}, time.Time{}, fmt.Errorf("sample: %w", err)
	}
	switch {
	case s.V != SampleVersion:
		return Sample{}, time.Time{}, fmt.Errorf("sample version %d", s.V)
	case s.Node != node || s.Spec != spec:
		return Sample{}, time.Time{}, errors.New("sample of another helper")
	case len(s.Net) > MaxInterfaces:
		return Sample{}, time.Time{}, fmt.Errorf("sample with %d interfaces", len(s.Net))
	}
	at, err := time.Parse(time.RFC3339Nano, s.At)
	if err != nil {
		return Sample{}, time.Time{}, fmt.Errorf("sample time: %w", err)
	}
	seen := map[string]bool{}
	for _, i := range s.Net {
		if !ValidInterfaceName(i.Name) || seen[i.Name] {
			return Sample{}, time.Time{}, fmt.Errorf("sample interface %q", i.Name)
		}
		seen[i.Name] = true
	}
	return s, at, nil
}

// ServeOptions configure Serve.
type ServeOptions struct {
	// ProcRoot is the procfs to read (DefaultProcRoot).
	ProcRoot string
	// StatePath is the state file (StatePath).
	StatePath string
	// Node and Spec identify the helper in every sample.
	Node, Spec string
	// Interval is the time between two samples.
	Interval time.Duration
	// Out receives one line per sample.
	Out io.Writer
	// Now is the clock (time.Now).
	Now func() time.Time
}

// Serve samples at once and then every Interval until ctx ends. It returns nil when ctx ends and an error
// when a sample cannot be written to Out (the container's log), which ends the helper: the daemon starts
// it again.
func Serve(ctx context.Context, opts ServeOptions) error {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Interval <= 0 {
		opts.Interval = DefaultInterval
	}
	ticker := time.NewTicker(opts.Interval)
	defer ticker.Stop()
	for {
		if err := sampleOnce(opts); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

func sampleOnce(opts ServeOptions) error {
	s := Sample{V: SampleVersion, Node: opts.Node, Spec: opts.Spec, Net: []Interface{}}
	net, err := ReadNetwork(opts.ProcRoot)
	if err != nil {
		s.Error = ErrCodeUnreadable
	} else {
		s.Net = net
	}
	s.At = opts.Now().UTC().Format(time.RFC3339Nano)
	line, err := json.Marshal(s)
	if err != nil {
		return err
	}
	// The state file only feeds the healthcheck; a failed write shows there.
	_ = writeState(opts.StatePath, line)
	if _, err := fmt.Fprintln(opts.Out, string(line)); err != nil {
		return fmt.Errorf("write the sample: %w", err)
	}
	return nil
}

// writeState replaces the state file atomically (a temporary file renamed over it).
func writeState(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil { //nolint:gosec // the healthcheck exec reads it
		return err
	}
	tmp, err := os.CreateTemp(dir, ".state-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // no-op after the rename
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o644); err != nil { //nolint:gosec // read by the healthcheck exec
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// StateMaxAge is the age at which the helper's state file counts as stale: five default sample intervals.
const StateMaxAge = 5 * DefaultInterval

// Healthcheck reads the helper's state file at path (`scantor node metrics healthcheck`). It returns the
// sample as one line of JSON whenever the file is readable, and an error unless the helper is healthy: the
// file is younger than StateMaxAge and its sample holds counters.
func Healthcheck(path string, now time.Time) ([]byte, error) {
	data, err := os.ReadFile(path) //nolint:gosec // the fixed state file path
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, errors.New("the metrics helper has not written a sample yet")
		}
		return nil, fmt.Errorf("read state file: %w", err)
	}
	var s Sample
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, errors.New("the state file is malformed")
	}
	line, err := json.Marshal(s)
	if err != nil {
		return nil, err
	}
	at, err := time.Parse(time.RFC3339Nano, s.At)
	switch {
	case err != nil:
		return line, errors.New("the state file has no valid time")
	case now.Sub(at) >= StateMaxAge:
		return line, fmt.Errorf("the last sample is %s old", now.Sub(at).Round(time.Second))
	case s.Error != "":
		return line, fmt.Errorf("the interface counters cannot be read (%s)", s.Error)
	}
	return line, nil
}
