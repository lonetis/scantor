package cli

import (
	"bytes"
	"os"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/lonetis/scantor/internal/hostmetrics"
)

const (
	testMetricsNode = "2d9e1f6a-0b7c-4c3e-9f1a-5b6c7d8e9f00"
	testMetricsSpec = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

// metricsOutput is a goroutine-safe stdout for a running serve.
type metricsOutput struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *metricsOutput) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *metricsOutput) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestNodeMetricsCommandsAreHidden(t *testing.T) {
	app, out, _ := testApp(nil)
	if code := run(app, "node", "--help"); code != ExitOK {
		t.Fatalf("exit %d", code)
	}
	if strings.Contains(out.String(), "metrics") {
		t.Errorf("node --help lists the metrics helper:\n%s", out.String())
	}
}

func TestNodeMetricsServeValidatesItsFlags(t *testing.T) {
	for name, tc := range map[string]struct {
		args []string
		want string
	}{
		"no node":      {[]string{"--spec-hash", testMetricsSpec}, "node"},
		"no spec":      {[]string{"--node", testMetricsNode}, "spec-hash"},
		"invalid spec": {[]string{"--node", testMetricsNode, "--spec-hash", "md5:x"}, "--spec-hash"},
		"short":        {[]string{"--node", testMetricsNode, "--spec-hash", testMetricsSpec, "--interval", "10ms"}, "--interval"},
		"long":         {[]string{"--node", testMetricsNode, "--spec-hash", testMetricsSpec, "--interval", "1m"}, "--interval"},
	} {
		app, _, errOut := testApp(nil)
		if code := run(app, append([]string{"node", "metrics", "serve"}, tc.args...)...); code != ExitValidation || !strings.Contains(errOut.String(), tc.want) {
			t.Errorf("%s: exit %d, stderr %q", name, code, errOut.String())
		}
	}
}

// serve prints a sample line of the host's interface counters at once and stops on SIGINT/SIGTERM with
// exit 0.
func TestNodeMetricsServeStopsOnSignal(t *testing.T) {
	app, _, errOut := testApp(nil)
	out := &metricsOutput{}
	app.Stdout = out
	done := make(chan int, 1)
	go func() {
		done <- run(app, "node", "metrics", "serve", "--node", testMetricsNode, "--spec-hash", testMetricsSpec, "--interval", "500ms")
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(out.String(), "\n") {
		if time.Now().After(deadline) {
			t.Fatalf("no sample (stderr %q)", errOut.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := syscall.Kill(os.Getpid(), syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
	select {
	case code := <-done:
		if code != ExitOK {
			t.Errorf("exit %d, stderr %q", code, errOut.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("serve did not stop")
	}
	first, _, _ := strings.Cut(out.String(), "\n")
	s, at, err := hostmetrics.ParseSample(first, testMetricsNode, testMetricsSpec)
	if err != nil || time.Since(at) > time.Minute {
		t.Fatalf("sample %q: %v", first, err)
	}
	for _, i := range s.Net {
		if i.Name == "lo" {
			t.Errorf("the loopback interface is listed: %s", first)
		}
	}
}

func TestNodeMetricsHealthcheckFailsWithoutState(t *testing.T) {
	if _, err := os.Stat(hostmetrics.StatePath); err == nil {
		t.Skip("a metrics helper state file exists on this host")
	}
	app, out, errOut := testApp(nil)
	if code := run(app, "node", "metrics", "healthcheck"); code != 1 || out.Len() != 0 || !strings.Contains(errOut.String(), "sample") {
		t.Errorf("exit %d, stdout %q, stderr %q", code, out.String(), errOut.String())
	}
}
