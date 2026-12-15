package hostmetrics

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	testNode = "2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a"
	testSpec = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

// lockedBuffer is a goroutine-safe writer.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) lines() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return strings.Split(strings.TrimSpace(b.buf.String()), "\n")
}

// Serve prints one sample line per interval and keeps the state file current; the line parses for its
// node and spec, fits a health output, and the healthcheck accepts the fresh state file.
func TestServeWritesSamples(t *testing.T) {
	state := filepath.Join(t.TempDir(), "run", "state.json")
	out := &lockedBuffer{}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- Serve(ctx, ServeOptions{ProcRoot: fixture, StatePath: state, Node: testNode, Spec: testSpec, Interval: 20 * time.Millisecond, Out: out})
	}()
	deadline := time.Now().Add(5 * time.Second)
	for len(out.lines()) < 3 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("Serve = %v", err)
	}
	lines := out.lines()
	if len(lines) < 3 {
		t.Fatalf("%d lines", len(lines))
	}
	s, at, err := ParseSample(lines[len(lines)-1], testNode, testSpec)
	if err != nil {
		t.Fatal(err)
	}
	if len(lines[0]) > MaxSampleBytes || s.Error != "" || len(s.Net) != 3 || s.Net[0].Name != "eth0" || !s.Net[0].Default || time.Since(at) > 5*time.Second {
		t.Errorf("sample = %s", lines[len(lines)-1])
	}
	line, err := Healthcheck(state, time.Now())
	if err != nil {
		t.Fatalf("healthcheck: %v", err)
	}
	if _, _, err := ParseSample(string(line), testNode, testSpec); err != nil {
		t.Errorf("healthcheck output %s: %v", line, err)
	}
	if _, err := Healthcheck(state, time.Now().Add(StateMaxAge+time.Second)); err == nil || !strings.Contains(err.Error(), "old") {
		t.Errorf("stale state file: %v", err)
	}
}

// Unreadable counters still produce a sample, with the error code and no interfaces; the healthcheck
// fails on it. A sample that cannot be written ends Serve.
func TestServeUnreadableCounters(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state.json")
	out := &lockedBuffer{}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := Serve(ctx, ServeOptions{ProcRoot: t.TempDir(), StatePath: state, Node: testNode, Spec: testSpec, Interval: time.Hour, Out: out}); err != nil {
		t.Fatal(err)
	}
	s, _, err := ParseSample(out.lines()[0], testNode, testSpec)
	if err != nil || s.Error != ErrCodeUnreadable || s.Net == nil || len(s.Net) != 0 {
		t.Errorf("sample %+v, %v", s, err)
	}
	if !strings.Contains(out.lines()[0], `"net":[]`) {
		t.Errorf("line %s", out.lines()[0])
	}
	if _, err := Healthcheck(state, time.Now()); err == nil || !strings.Contains(err.Error(), ErrCodeUnreadable) {
		t.Errorf("healthcheck: %v", err)
	}
	if err := Serve(context.Background(), ServeOptions{ProcRoot: fixture, StatePath: state, Node: testNode, Spec: testSpec, Interval: time.Hour, Out: failingWriter{}}); err == nil {
		t.Error("Serve ignored a failed write")
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("log driver gone") }

func TestHealthcheckWithoutState(t *testing.T) {
	dir := t.TempDir()
	if line, err := Healthcheck(filepath.Join(dir, "missing.json"), time.Now()); err == nil || line != nil {
		t.Errorf("missing state file: %s %v", line, err)
	}
	bad := filepath.Join(dir, "bad.json")
	if err := os.WriteFile(bad, []byte("{"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Healthcheck(bad, time.Now()); err == nil {
		t.Error("malformed state file accepted")
	}
}

func TestParseSampleRefuses(t *testing.T) {
	valid := Sample{V: 1, Node: testNode, Spec: testSpec, At: "2026-12-14T10:00:00.123456789Z", Net: []Interface{{Name: "eth0", Default: true, RxBytes: 1}}}
	line := func(mutate func(*Sample)) string {
		s := valid
		s.Net = append([]Interface(nil), valid.Net...)
		mutate(&s)
		b, _ := json.Marshal(s)
		return string(b)
	}
	if _, at, err := ParseSample(line(func(*Sample) {}), testNode, testSpec); err != nil || at.Nanosecond() != 123456789 {
		t.Fatalf("valid sample: %v %v", at, err)
	}
	many := make([]Interface, MaxInterfaces+1)
	for i := range many {
		many[i] = Interface{Name: "eth" + strings.Repeat("x", i%10) + string(rune('a'+i))}
	}
	for name, l := range map[string]string{
		"version":   line(func(s *Sample) { s.V = 2 }),
		"node":      line(func(s *Sample) { s.Node = "other" }),
		"spec":      line(func(s *Sample) { s.Spec = "sha256:other" }),
		"time":      line(func(s *Sample) { s.At = "yesterday" }),
		"name":      line(func(s *Sample) { s.Net[0].Name = "eth 0" }),
		"duplicate": line(func(s *Sample) { s.Net = append(s.Net, s.Net[0]) }),
		"count":     line(func(s *Sample) { s.Net = many }),
		"json":      "not json",
		"size":      `{"v":1,"pad":"` + strings.Repeat("x", MaxSampleBytes) + `"}`,
	} {
		if _, _, err := ParseSample(l, testNode, testSpec); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
