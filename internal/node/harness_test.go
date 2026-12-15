package node

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	dcontainer "github.com/moby/moby/api/types/container"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/container"
	"github.com/lonetis/scantor/internal/redact"
)

const (
	testToken   = "snt_3q8ZkP2mW9xV7bN1cR4tY6uA0sD5fG8hJ2kL4zX7cV9"
	testTaskID  = "7f3b2c1a-9d4e-4f6a-8b2c-1d3e5f7a9b0c"
	testScanID  = "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f"
	testUserID  = "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11"
	testDigest  = "sha256:4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091"
	testWorker1 = "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
	testWorker2 = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
)

func testImage() string { return "registry.example.com/tasks/" + testTaskID + "@" + testDigest }

// testAssignment returns a valid assignment of worker id with 2 processes of 1 CPU and 512 MiB.
func testAssignment(id string) api.Assignment {
	return api.Assignment{
		WorkerID:  id,
		ScanID:    testScanID,
		UserID:    testUserID,
		Role:      "runner",
		SpecHash:  "sha256:5d41402abc4b2a76b9719d911017c592",
		Image:     testImage(),
		Processes: 2,
		Resources: api.AssignmentResources{NanoCPUs: 2_000_000_000, MemoryBytes: 1_342_177_280},
		CapAdd:    []string{"NET_BIND_SERVICE", "NET_RAW"},
		Env: map[string]string{
			"SCANTOR_URL":          "https://scantor.example.com",
			"SCANTOR_WORKER_TOKEN": "swt_" + id + ".yJk2Xh0n4mQ8sV1bR7cT3wZ5aP9dL6fG2hK8jN0uE4o",
		},
	}
}

func testTimings() timings {
	t := defaultTimings()
	t.reconcileEvery = 50 * time.Millisecond
	t.statusDebounce = 20 * time.Millisecond
	t.apiBackoffMin = 20 * time.Millisecond
	t.apiBackoffMax = 100 * time.Millisecond
	t.unauthorizedRetry = 100 * time.Millisecond
	t.defaultOfflineAfter = 300 * time.Millisecond
	t.incompatibleRetry = 200 * time.Millisecond
	t.exitZeroDelay = 150 * time.Millisecond
	t.crashBase = 100 * time.Millisecond
	t.crashMax = 400 * time.Millisecond
	t.failureBase = 50 * time.Millisecond
	t.failureMax = 200 * time.Millisecond
	t.recheck = 20 * time.Millisecond
	t.shutdownGrace = 500 * time.Millisecond
	t.finalStatusTimeout = time.Second
	t.networkRetry = 100 * time.Millisecond
	t.gcEvery = time.Hour
	t.egressEvery = time.Hour
	t.helperTimeout = 5 * time.Second
	t.resolverEvery = 100 * time.Millisecond
	t.resolverPoll = 10 * time.Millisecond
	t.resolverHealthWait = 500 * time.Millisecond
	t.resolverSettle = 2 * time.Second
	t.resolverBackoffBase = 100 * time.Millisecond
	t.resolverBackoffMax = 400 * time.Millisecond
	t.resolverRestartBase = 50 * time.Millisecond
	t.resolverRestartMax = 200 * time.Millisecond
	t.probeEvery = time.Hour
	t.probeRetry = 50 * time.Millisecond
	t.probeUnreachableEvery = 200 * time.Millisecond
	t.probeValid = time.Hour
	t.probeTimeout = 5 * time.Second
	t.metricsMinInterval = 50 * time.Millisecond
	t.workerStatsEvery = 50 * time.Millisecond
	t.workerStatsTimeout = time.Second
	t.helperCallTimeout = 5 * time.Second
	t.helperRestartBase = 50 * time.Millisecond
	t.helperRestartMax = 200 * time.Millisecond
	t.helperStartGrace = 500 * time.Millisecond
	t.helperStale = 2 * time.Second
	return t
}

// testDaemonSettings are the settings of the test daemons: the .env.example defaults with small pull
// timeouts, debug logs and the node resolver disabled (tests that need it enable it).
func testDaemonSettings() Settings {
	return Settings{
		PidsLimit: 4096, ShmSize: 256 << 20, Nofile: 65536, LogMaxSize: 20 << 20, LogMaxFiles: 3,
		ImageRetention: 24 * time.Hour, PullTimeout: 5 * time.Second, LogLevel: slog.LevelDebug,
		DNS: DNSSettings{
			Mode: api.ResolverModeDisabled, Upstreams: []string{"1.1.1.1", "8.8.8.8"}, RootServers: []string{}, LocalDomains: []string{},
			CacheSize: 256 << 20, MaxLookups: 1000, AuthoritativeQPS: 200,
		},
	}
}

// syncBuffer is a goroutine-safe log sink.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type harness struct {
	t      *testing.T
	docker *fakeDocker
	orch   *fakeOrchestrator
	d      *Daemon
	logs   *syncBuffer
	level  *slog.LevelVar
	cancel context.CancelFunc
	done   chan error
}

// newHarness wires a daemon to a fake engine and a fake orchestrator. The task image is present
// locally unless the test removes it. The node resolver is disabled unless mutate enables it.
func newHarness(t *testing.T, mutate func(*Config)) *harness {
	t.Helper()
	docker := newFakeDocker()
	orch := newFakeOrchestrator(t, testToken)
	cfg := Config{
		URL: orch.srv.URL, Token: testToken, DinD: DinDDisabled, LogFormat: redact.FormatText,
		Overrides: OverrideAllowList{All: true}, Settings: testDaemonSettings(),
	}
	if mutate != nil {
		mutate(&cfg)
	}
	logs := &syncBuffer{}
	level := new(slog.LevelVar)
	d, err := New(Options{Config: cfg, Docker: docker, Logger: redact.NewLogger(logs, redact.FormatText, level), LogLevel: level})
	if err != nil {
		t.Fatal(err)
	}
	d.t = testTimings()
	d.statusFile = filepath.Join(t.TempDir(), "scantor-node.status")
	d.diskFree = func() (int64, error) { return 100 << 30, nil }
	d.diskStats = func() (diskStats, error) {
		return diskStats{totalBytes: 200 << 30, freeBytes: 110 << 30, availBytes: 100 << 30}, nil
	}
	d.procRoot = writeProcFixture(t, 1)
	d.mountinfo = filepath.Join(t.TempDir(), "no-mountinfo")
	d.binarySource = func(context.Context) (*container.Binary, error) {
		return container.NewBinary([]byte("#!/bin/sh\nexec sleep 1000\n")), nil
	}
	docker.addImage(testImage())
	h := &harness{t: t, docker: docker, orch: orch, d: d, logs: logs, level: level}
	t.Cleanup(func() {
		if err := h.stop(); err != nil {
			t.Errorf("Run returned %v", err)
		}
		if t.Failed() {
			t.Logf("daemon log:\n%s", logs.String())
		}
	})
	return h
}

// withSelf makes the daemon find its own container (scantor-node, image scantor:dev) by self-inspection,
// as in the scantor image, and returns that image's id: the image of the egress helper and the node
// resolver.
func (h *harness) withSelf() string {
	h.t.Helper()
	self := h.docker.addContainer("scantor-node", nil, dcontainer.StateRunning)
	img := h.docker.addImage("scantor:dev")
	h.docker.mu.Lock()
	self.imageID = img.id
	self.config.Hostname = shortID(self.id)
	h.docker.mu.Unlock()
	h.d.mountinfo = writeMountinfo(h.t, self.id)
	return img.id
}

func (h *harness) start() {
	h.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h.cancel = cancel
	h.done = make(chan error, 1)
	go func() { h.done <- h.d.Run(ctx) }()
}

// stop sends the shutdown signal and waits for Run to return.
func (h *harness) stop() error {
	if h.cancel == nil {
		return nil
	}
	h.cancel()
	h.cancel = nil
	select {
	case err := <-h.done:
		return err
	case <-time.After(10 * time.Second):
		h.t.Fatal("the daemon did not stop within 10 s")
		return nil
	}
}

// eventually polls cond until it holds or the timeout expires.
func eventually(t *testing.T, timeout time.Duration, msg string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting: %s", msg)
}

// waitWorkerState waits until the last status reports the worker in state.
func (h *harness) waitWorkerState(workerID, state string) api.NodeWorkerStatus {
	h.t.Helper()
	var got api.NodeWorkerStatus
	eventually(h.t, 5*time.Second, "worker "+workerID+" reported "+state, func() bool {
		w := h.orch.workerStatus(workerID)
		if w != nil && w.State == state {
			got = *w
			return true
		}
		return false
	})
	return got
}

func (h *harness) logContains(s string) bool { return strings.Contains(h.logs.String(), s) }

// exitedLine matches the line the daemon logs when it records a worker exit and schedules the restart.
var exitedLine = regexp.MustCompile(`msg="worker container exited" .*\bworkerId=(\S+) .*\bcrashes=(\d+) nextRestartAt=(\S+)`)

// scheduledRestart is one restart the daemon scheduled after an exit of a worker container.
type scheduledRestart struct {
	crashes int
	at      time.Time
}

// waitScheduledRestart waits for the n-th (1-based) restart the daemon scheduled for workerID and returns it. It reads
// the daemon's "worker container exited" log line, which recordExit writes before it requests a status report: a
// backoff of a few hundred milliseconds can end before any status report shows it, so tests that check the schedule
// itself must not depend on catching the transient backoff state in a report.
func (h *harness) waitScheduledRestart(workerID string, n int) scheduledRestart {
	h.t.Helper()
	var got scheduledRestart
	eventually(h.t, 5*time.Second, fmt.Sprintf("restart %d of worker %s scheduled", n, workerID), func() bool {
		var seen []scheduledRestart
		for _, m := range exitedLine.FindAllStringSubmatch(h.logs.String(), -1) {
			if m[1] != workerID {
				continue
			}
			crashes, err := strconv.Atoi(m[2])
			if err != nil {
				h.t.Fatalf("crashes in %q: %v", m[0], err)
			}
			at, err := time.Parse(time.RFC3339Nano, m[3])
			if err != nil {
				h.t.Fatalf("nextRestartAt in %q: %v", m[0], err)
			}
			seen = append(seen, scheduledRestart{crashes: crashes, at: at})
		}
		if len(seen) < n {
			return false
		}
		got = seen[n-1]
		return true
	})
	return got
}

// waitRestarted waits until a status reports workerID running after its n-th restart.
func (h *harness) waitRestarted(workerID string, n int) api.NodeWorkerStatus {
	h.t.Helper()
	var got api.NodeWorkerStatus
	eventually(h.t, 5*time.Second, fmt.Sprintf("worker %s running after restart %d", workerID, n), func() bool {
		w := h.orch.workerStatus(workerID)
		if w != nil && w.State == api.NodeWorkerRunning && w.Restarts != nil && *w.Restarts >= n {
			got = *w
			return true
		}
		return false
	})
	return got
}

var _ io.Writer = (*syncBuffer)(nil)

// testCACert returns a self-signed CA certificate in PEM form.
func testCACert(t *testing.T) string {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "scantor test CA"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}
