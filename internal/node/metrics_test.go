package node

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	cerrdefs "github.com/containerd/errdefs"
	dcontainer "github.com/moby/moby/api/types/container"

	"github.com/lonetis/scantor/internal/api"
)

// writeProcFixture writes a procfs fixture (stat of two CPUs, meminfo, loadavg) at the given step of its
// CPU counters into a new directory and returns it.
func writeProcFixture(t *testing.T, step int) string {
	t.Helper()
	dir := t.TempDir()
	setProcStep(t, dir, step)
	files := map[string]string{
		"meminfo": "MemTotal: 8000000 kB\nMemFree: 1000000 kB\nMemAvailable: 6000000 kB\nSwapTotal: 1000000 kB\nSwapFree: 750000 kB\n",
		"loadavg": "0.50 0.40 0.30 1/100 1\n",
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// setProcStep rewrites the stat of a fixture at step: every step adds 300 ticks of user, 100 of system,
// 500 of idle, 50 of iowait and 50 of steal time (1000 ticks: usage 0.45).
func setProcStep(t *testing.T, dir string, step int) {
	t.Helper()
	line := func(name string, scale int) string {
		return fmt.Sprintf("%s %d 0 %d %d %d 0 0 %d 0 0\n", name,
			scale*(1000+300*step), scale*(500+100*step), scale*(8000+500*step), scale*(100+50*step), scale*(10+50*step))
	}
	stat := line("cpu ", 2) + line("cpu0", 1) + line("cpu1", 1) + "btime 1765700000\n"
	tmp := filepath.Join(dir, ".stat")
	if err := os.WriteFile(tmp, []byte(stat), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, filepath.Join(dir, "stat")); err != nil {
		t.Fatal(err)
	}
}

// metricsSession returns a session of the harness's daemon that is not started (its loops do not run):
// tests drive the metrics loop's passes themselves, with the clock now.
func metricsSession(t *testing.T, h *harness, now *time.Time) *session {
	t.Helper()
	h.d.now = func() time.Time { return *now }
	return newSession(t.Context(), h.d, &api.NodeHelloResponse{Node: api.NodeIdentity{ID: h.orch.nodeID}, Config: h.orch.config})
}

func snapshot(t *testing.T, d *Daemon) (*api.NodeMetricsReport, []api.NodeWorkerMetrics) {
	t.Helper()
	rep, workers := d.metricsReportAPI()
	if rep == nil {
		t.Fatal("no node metrics published")
	}
	return rep, workers
}

// The host part: memory, load and disk from the first pass on, the CPU shares from the second (they need
// a window), and a section whose source fails is absent while the others stay.
func TestMetricsPassSamplesTheHost(t *testing.T) {
	h := newHarness(t, nil)
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	s := metricsSession(t, h, &now)
	if rep, _ := h.d.metricsReportAPI(); rep != nil {
		t.Fatal("published before the first pass")
	}
	s.metricsPass()
	rep, workers := snapshot(t, h.d)
	wantMemory := api.NodeMemoryMetrics{TotalBytes: 8000000 << 10, AvailableBytes: 6000000 << 10, UsedBytes: 2000000 << 10, SwapTotalBytes: 1000000 << 10, SwapUsedBytes: 250000 << 10}
	switch {
	case rep.V != 1 || !rep.At.Equal(now) || rep.WindowMs != 0 || rep.CPU != nil || rep.Network != nil:
		t.Errorf("first pass = %+v", rep)
	case rep.Memory == nil || *rep.Memory != wantMemory:
		t.Errorf("memory = %+v", rep.Memory)
	case rep.Load == nil || *rep.Load != (api.NodeLoadMetrics{Load1: 0.5, Load5: 0.4, Load15: 0.3}):
		t.Errorf("load = %+v", rep.Load)
	case rep.Disk == nil || *rep.Disk != (api.NodeDiskMetrics{TotalBytes: 200 << 30, FreeBytes: 110 << 30, AvailBytes: 100 << 30}):
		t.Errorf("disk = %+v", rep.Disk)
	case rep.Workers == nil || *rep.Workers != (api.NodeWorkersMetrics{}) || len(workers) != 0:
		t.Errorf("workers = %+v %+v", rep.Workers, workers)
	case rep.Helper == nil || *rep.Helper != (api.NodeMetricsHelper{State: api.MetricsHelperDisabled}):
		t.Errorf("helper = %+v", rep.Helper)
	}

	setProcStep(t, h.d.procRoot, 2)
	now = now.Add(10 * time.Second)
	s.metricsPass()
	rep, _ = snapshot(t, h.d)
	if want := (api.NodeCPUMetrics{Cores: 2, Usage: 0.45, User: 0.3, System: 0.1, Iowait: 0.05, Steal: 0.05}); rep.WindowMs != 10000 || rep.CPU == nil || *rep.CPU != want {
		t.Errorf("second pass: window %d, cpu %+v, want %+v", rep.WindowMs, rep.CPU, want)
	}
	// No CPU time elapsed: no shares.
	now = now.Add(10 * time.Second)
	s.metricsPass()
	if rep, _ = snapshot(t, h.d); rep.WindowMs != 10000 || rep.CPU != nil {
		t.Errorf("no elapsed CPU time: %+v", rep)
	}

	if err := os.Remove(filepath.Join(h.d.procRoot, "stat")); err != nil {
		t.Fatal(err)
	}
	h.d.diskStats = func() (diskStats, error) { return diskStats{}, errors.New("statfs /: no such device") }
	for range 2 {
		now = now.Add(10 * time.Second)
		s.metricsPass()
	}
	rep, _ = snapshot(t, h.d)
	if rep.CPU != nil || rep.Disk != nil || rep.Memory == nil || rep.Load == nil {
		t.Errorf("failed sources: %+v", rep)
	}
	if n := strings.Count(h.logs.String(), "cannot read the host's kernel counters"); n != 2 { // a warning, then a debug line
		t.Errorf("%d host warnings:\n%s", n, h.logs.String())
	}
	if !h.logContains("level=WARN msg=\"node metrics: cannot measure the disk\"") {
		t.Errorf("no disk warning:\n%s", h.logs.String())
	}
	// The counters come back: the first pass after the gap has no shares, the next one has.
	setProcStep(t, h.d.procRoot, 3)
	now = now.Add(10 * time.Second)
	s.metricsPass()
	setProcStep(t, h.d.procRoot, 4)
	now = now.Add(5 * time.Second)
	s.metricsPass()
	if rep, _ = snapshot(t, h.d); rep.CPU == nil || rep.CPU.Usage != 0.45 || rep.WindowMs != 5000 {
		t.Errorf("after the gap: %+v", rep)
	}
}

func TestMetricsIntervalFollowsTheStatusInterval(t *testing.T) {
	h := newHarness(t, nil)
	now := time.Now()
	s := metricsSession(t, h, &now)
	s.config.StatusIntervalMs = 200
	if got := s.metricsInterval(); got != 200*time.Millisecond {
		t.Errorf("hello interval: %s", got)
	}
	s.nextStatus.Store(5000)
	if got := s.metricsInterval(); got != 5*time.Second {
		t.Errorf("nextStatusMs: %s", got)
	}
	s.nextStatus.Store(10)
	if got := s.metricsInterval(); got != h.d.t.metricsMinInterval {
		t.Errorf("below the minimum: %s", got)
	}
	s.nextStatus.Store(0)
	s.config.StatusIntervalMs = 0
	if got := s.metricsInterval(); got != defaultStatusInterval {
		t.Errorf("no interval: %s", got)
	}
}

// workerCounters are the stats the fake engine reports for one worker container.
type workerCounters struct {
	cpuNs, rx, tx         uint64
	usage, inactive, pids uint64
	limit                 uint64
	v1, noNet             bool
	read                  time.Time
}

// statsEngine makes the fake engine report counters per container id (guarded by the engine's lock).
func statsEngine(f *fakeDocker, counters map[string]*workerCounters) {
	f.statsOf = func(c *fakeContainer) dcontainer.StatsResponse {
		st := dcontainer.StatsResponse{ID: c.id, Read: time.Now()}
		w := counters[c.id]
		if w == nil {
			return st
		}
		st.Read = w.read
		st.CPUStats.CPUUsage.TotalUsage = w.cpuNs
		key := "inactive_file"
		if w.v1 {
			key = "total_inactive_file"
		}
		st.MemoryStats = dcontainer.MemoryStats{Usage: w.usage, Limit: w.limit, Stats: map[string]uint64{key: w.inactive}}
		if !w.noNet {
			st.Networks = map[string]dcontainer.NetworkStats{"eth0": {RxBytes: w.rx / 2, TxBytes: w.tx}, "eth1": {RxBytes: w.rx - w.rx/2}}
		}
		st.PidsStats.Current = w.pids
		return st
	}
}

// addRunningWorker adds a running worker container and an actor that runs it to an unstarted session.
func addRunningWorker(h *harness, s *session, workerID string, p phase) *fakeContainer {
	c := h.docker.addContainer(workerName(workerID), nil, dcontainer.StateRunning)
	a := newActor(s, workerID, false)
	a.phase, a.containerID = p, c.id
	s.mu.Lock()
	s.actors[workerID] = a
	s.mu.Unlock()
	return c
}

// Worker usage: CPU cores and network rates from the delta to the previous sample of the same container
// (the engine's read times), memory without the reclaimable page cache (v1 and v2 keys), and whatever the
// engine reports as zero left out; restarted counters, failed calls and vanished containers never fail
// the pass.
func TestWorkerUsageFromStatsDeltas(t *testing.T) {
	h := newHarness(t, nil)
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	s := metricsSession(t, h, &now)
	c1 := addRunningWorker(h, s, testWorker1, phaseRunning)
	c2 := addRunningWorker(h, s, testWorker2, phaseRunning)
	addRunningWorker(h, s, "7c6d5e4f-3a2b-4c1d-8e9f-0a1b2c3d4e5f", phaseBackoff) // not running: not sampled
	read := now
	counters := map[string]*workerCounters{
		c1.id: {cpuNs: 1e9, rx: 1000, tx: 2000, usage: 500 << 20, inactive: 100 << 20, limit: 1 << 30, pids: 12, read: read},
		// A rootless engine without the cpu controller: no CPU time; no network.
		c2.id: {usage: 300 << 20, inactive: 50 << 20, v1: true, noNet: true, read: read},
	}
	h.docker.mu.Lock()
	statsEngine(h.docker, counters)
	h.docker.mu.Unlock()

	s.sampleWorkers()
	m := h.d.mm
	first := map[string]api.NodeWorkerMetrics{}
	for _, e := range m.workerEntries {
		first[e.WorkerID] = e
	}
	if len(first) != 2 || h.docker.callCount("stats ") != 2 {
		t.Fatalf("entries = %+v, calls %d", m.workerEntries, h.docker.callCount("stats "))
	}
	if e := first[testWorker1]; e.CPUCores != 0 || e.RxBytesPerSec != 0 || e.MemoryBytes != 400<<20 || e.MemoryLimitBytes != 1<<30 || e.Pids != 12 || !e.At.Equal(now) {
		t.Errorf("first sample of worker 1 = %+v", e)
	}
	if e := first[testWorker2]; e.MemoryBytes != 250<<20 || e.MemoryLimitBytes != 0 || e.Pids != 0 {
		t.Errorf("first sample of worker 2 = %+v", e)
	}

	h.docker.mu.Lock()
	w1 := counters[c1.id]
	w1.cpuNs, w1.rx, w1.read = 2e9, 5000, read.Add(2*time.Second)
	counters[c2.id].read = read.Add(2 * time.Second)
	h.docker.mu.Unlock()
	now = now.Add(2 * time.Second)
	s.sampleWorkers()
	if e := m.workerEntries[slices.IndexFunc(m.workerEntries, func(e api.NodeWorkerMetrics) bool { return e.WorkerID == testWorker1 })]; e.CPUCores != 0.5 || e.RxBytesPerSec != 2000 || e.TxBytesPerSec != 0 {
		t.Errorf("second sample of worker 1 = %+v", e)
	}
	if e := m.workerEntries[slices.IndexFunc(m.workerEntries, func(e api.NodeWorkerMetrics) bool { return e.WorkerID == testWorker2 })]; e.CPUCores != 0 || e.RxBytesPerSec != 0 {
		t.Errorf("second sample of worker 2 = %+v", e)
	}
	if want := (api.NodeWorkersMetrics{Count: 2, CPUCores: 0.5, MemoryBytes: 650 << 20, RxBytesPerSec: 2000}); *m.workerSum != want {
		t.Errorf("sum = %+v, want %+v", *m.workerSum, want)
	}

	// Worker 1's container restarted (its counters went back); worker 2's call fails: its previous sample
	// stays the base of the next rates.
	h.docker.mu.Lock()
	w1.cpuNs, w1.rx, w1.read = 1e8, 10, read.Add(4*time.Second)
	h.docker.statsErr = func(c *fakeContainer) error {
		if c.id == c2.id {
			return errors.New("engine busy")
		}
		return nil
	}
	h.docker.mu.Unlock()
	s.sampleWorkers()
	if len(m.workerEntries) != 1 || m.workerEntries[0].CPUCores != 0 || m.workerEntries[0].RxBytesPerSec != 0 || m.workerSum.Count != 1 {
		t.Errorf("after a restart and a failed call: %+v %+v", m.workerEntries, m.workerSum)
	}
	if !h.logContains("node metrics: cannot read the usage of some workers") {
		t.Errorf("no warning about the failed call:\n%s", h.logs.String())
	}
	if _, ok := m.workers[c2.id]; !ok {
		t.Error("the failed call dropped the previous sample")
	}

	// Worker 2's container is gone: not an error, and no entry.
	h.docker.mu.Lock()
	h.docker.statsErr = func(c *fakeContainer) error {
		if c.id == c2.id {
			return cerrdefs.ErrNotFound
		}
		return nil
	}
	h.docker.mu.Unlock()
	before := strings.Count(h.logs.String(), "cannot read the usage of some workers")
	s.sampleWorkers()
	if len(m.workerEntries) != 1 || strings.Count(h.logs.String(), "cannot read the usage of some workers") != before {
		t.Errorf("a vanished container: %+v\n%s", m.workerEntries, h.logs.String())
	}
}

// At most workerStatsConcurrency stats calls run at once, and every running worker gets an entry, sorted
// by worker id.
func TestWorkerStatsConcurrencyIsBounded(t *testing.T) {
	h := newHarness(t, nil)
	now := time.Now()
	s := metricsSession(t, h, &now)
	var ids []string
	for i := range 20 {
		id := fmt.Sprintf("%08x-0000-4000-8000-%012x", 20-i, i)
		ids = append(ids, id)
		addRunningWorker(h, s, id, phaseRunning)
	}
	h.docker.mu.Lock()
	h.docker.statsDelay = 30 * time.Millisecond
	h.docker.mu.Unlock()
	s.sampleWorkers()
	h.docker.mu.Lock()
	maxInFlight := h.docker.maxStatsInFlight
	h.docker.mu.Unlock()
	if maxInFlight > workerStatsConcurrency || maxInFlight < 2 {
		t.Errorf("max calls in flight = %d", maxInFlight)
	}
	slices.Sort(ids)
	got := make([]string, 0, len(h.d.mm.workerEntries))
	for _, e := range h.d.mm.workerEntries {
		got = append(got, e.WorkerID)
	}
	if !slices.Equal(got, ids) || h.d.mm.workerSum.Count != 20 {
		t.Errorf("entries = %v", got)
	}
}

// A stats call that takes longer than workerStatsTimeout is abandoned: the pass ends and the worker has
// no entry.
func TestWorkerStatsCallsTimeOut(t *testing.T) {
	h := newHarness(t, nil)
	now := time.Now()
	s := metricsSession(t, h, &now)
	addRunningWorker(h, s, testWorker1, phaseRunning)
	h.d.t.workerStatsTimeout = 50 * time.Millisecond
	h.docker.mu.Lock()
	h.docker.statsDelay = time.Hour
	h.docker.mu.Unlock()
	start := time.Now()
	s.sampleWorkers()
	if time.Since(start) > 5*time.Second || len(h.d.mm.workerEntries) != 0 || h.d.mm.workerSum.Count != 0 {
		t.Errorf("after %s: %+v", time.Since(start), h.d.mm.workerEntries)
	}
}

// Every status carries the latest snapshot: the host's memory, load and disk, the helper's state and the
// usage of the running worker.
func TestStatusCarriesNodeMetrics(t *testing.T) {
	h := newHarness(t, nil)
	h.docker.mu.Lock()
	var cpu uint64
	h.docker.statsOf = func(c *fakeContainer) dcontainer.StatsResponse {
		cpu += 1e8
		return dcontainer.StatsResponse{
			Read:        time.Now(),
			CPUStats:    dcontainer.CPUStats{CPUUsage: dcontainer.CPUUsage{TotalUsage: cpu}},
			MemoryStats: dcontainer.MemoryStats{Usage: 64 << 20, Limit: 1 << 30},
		}
	}
	h.docker.mu.Unlock()
	h.start()
	h.orch.setDesired(testAssignment(testWorker1))
	h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	eventually(t, 5*time.Second, "worker metrics in a status", func() bool {
		st := h.orch.lastStatus()
		return st != nil && st.Metrics != nil && len(st.WorkerMetrics) == 1 && st.WorkerMetrics[0].CPUCores > 0
	})
	st := h.orch.lastStatus()
	rep, w := st.Metrics, st.WorkerMetrics[0]
	if rep.V != 1 || rep.Memory == nil || rep.Load == nil || rep.Disk == nil || rep.Disk.AvailBytes != 100<<30 || rep.Network != nil ||
		rep.Helper == nil || rep.Helper.State != api.MetricsHelperDisabled || rep.Workers == nil || rep.Workers.Count != 1 || rep.Workers.MemoryBytes != 64<<20 {
		t.Errorf("metrics = %+v", rep)
	}
	if w.WorkerID != testWorker1 || w.MemoryBytes != 64<<20 || w.MemoryLimitBytes != 1<<30 {
		t.Errorf("worker metrics = %+v", w)
	}
	if time.Since(rep.At.Time) > 5*time.Second {
		t.Errorf("an old snapshot: %s", rep.At)
	}
}

// The status only loads the snapshot: while the metrics loop waits for a stats call that hangs, the
// heartbeat goes on with the snapshot published before.
func TestStatusNeverWaitsForTheMetrics(t *testing.T) {
	h := newHarness(t, nil)
	h.d.t.workerStatsTimeout = time.Hour
	h.start()
	h.orch.setDesired(testAssignment(testWorker1))
	h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	h.docker.mu.Lock()
	h.docker.statsDelay = time.Hour
	h.docker.mu.Unlock()
	eventually(t, 5*time.Second, "a stats call hangs", func() bool {
		h.docker.mu.Lock()
		defer h.docker.mu.Unlock()
		return h.docker.statsInFlight > 0
	})
	rep, _ := h.d.metricsReportAPI()
	before := h.orch.statusCount()
	time.Sleep(time.Second)
	if n := h.orch.statusCount() - before; n < 3 {
		t.Errorf("%d statuses in a second while the metrics loop waits", n)
	}
	if st := h.orch.lastStatus(); st.Metrics == nil || rep == nil || st.Metrics.At.UnixMilli() != rep.At.UnixMilli() {
		t.Errorf("status metrics = %+v, published %+v", st.Metrics, rep)
	}
}

// workerMetricsEntries returns n worker entries with every field at a large value, sorted by worker id.
func workerMetricsEntries(n int) []api.NodeWorkerMetrics {
	entries := make([]api.NodeWorkerMetrics, n)
	for i := range entries {
		entries[i] = api.NodeWorkerMetrics{
			WorkerID: fmt.Sprintf("%08x-0000-4000-8000-%012x", i, i), At: api.NewTime(time.Now()), CPUCores: 1.234, MemoryBytes: 1 << 40,
			MemoryLimitBytes: 1 << 41, RxBytesPerSec: 123456789, TxBytesPerSec: 123456789, Pids: 123456,
		}
	}
	return entries
}

// The worker entries stay within the status's bound of their JSON; the sums count every worker. The
// sizes that come with them are those of their JSON arrays.
func TestWorkerMetricsAreBounded(t *testing.T) {
	entries := workerMetricsEntries(api.MaxWorkerMetrics)
	got, sizes := boundWorkerMetrics(entries)
	data, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) == 0 || len(got) == len(entries) || len(data) > api.MaxWorkerMetricsBytes || got[len(got)-1] != entries[len(got)-1] {
		t.Errorf("%d of %d entries, %d bytes", len(got), len(entries), len(data))
	}
	if len(sizes) != len(got) || sizes[len(sizes)-1]+1 != len(data) {
		t.Errorf("%d sizes for %d entries, last %d for %d bytes", len(sizes), len(got), sizes[len(sizes)-1], len(data))
	}
	for _, n := range []int{1, 2, 77} {
		if part, _ := json.Marshal(got[:n]); sizes[n-1]+1 != len(part) {
			t.Errorf("size of %d entries = %d, JSON %d", n, sizes[n-1]+1, len(part))
		}
	}
	if few, sizes := boundWorkerMetrics(entries[:10]); len(few) != 10 || len(sizes) != 10 {
		t.Errorf("%d of 10 entries", len(few))
	}
}

// The worker entries share the master's cap of the status body with the rest of it: they are cut from the
// end so the whole body stays below it, left out when none fits, and the report always goes along.
func TestStatusKeepsWorkerMetricsWithinTheBodyCap(t *testing.T) {
	h := newHarness(t, nil)
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	s := metricsSession(t, h, &now)
	entries, sizes := boundWorkerMetrics(workerMetricsEntries(api.MaxWorkerMetrics))
	report := &api.NodeMetricsReport{V: api.NodeMetricsVersion, At: api.NewTime(now), Workers: &api.NodeWorkersMetrics{Count: len(entries)}}
	h.d.metrics.Store(&metricsSnapshot{report: report, workers: entries, workerSizes: sizes})
	restarts := 3
	status := func(workers int) api.NodeStatusRequest {
		body := api.NodeStatusRequest{InstanceID: "engine:nonce", AppliedRev: 7, Info: api.NodeStatusInfo{Version: "dev", CPUs: 64}}
		for i := range workers {
			started := api.NewTime(now)
			body.Workers = append(body.Workers, api.NodeWorkerStatus{
				WorkerID: fmt.Sprintf("%08x-0000-4000-8000-%012x", i, i), State: "running", ContainerID: strings.Repeat("c", 64),
				StartedAt: &started, Restarts: &restarts, LastExit: &api.NodeWorkerExit{At: api.NewTime(now), ExitCode: 137},
			})
		}
		return body
	}
	encoded := func(body api.NodeStatusRequest) int {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		return len(data)
	}
	cut := "left out of the status to keep it within the master's limit"

	// A small body takes every entry.
	body := status(10)
	s.addStatusMetrics(&body)
	if body.Metrics != report || len(body.WorkerMetrics) != len(entries) || encoded(body) > api.MaxNodeStatusBytes {
		t.Fatalf("small body: metrics %v, %d of %d entries, %d bytes", body.Metrics != nil, len(body.WorkerMetrics), len(entries), encoded(body))
	}

	// Next to many workers, only the entries that fit, and the next one would not have.
	for range 2 {
		body = status(5000)
		s.addStatusMetrics(&body)
		n := len(body.WorkerMetrics)
		without := body
		without.WorkerMetrics = nil
		rest := encoded(without)
		if n == 0 || n == len(entries) || body.Metrics != report || body.WorkerMetrics[n-1] != entries[n-1] {
			t.Fatalf("large body: %d of %d entries", n, len(entries))
		}
		if size := encoded(body); size > api.MaxNodeStatusBytes-statusSlack || rest+len(workerMetricsKey)+sizes[n]+1 <= api.MaxNodeStatusBytes-statusSlack {
			t.Errorf("large body: %d bytes with %d entries", size, n)
		}
	}
	if got := strings.Count(h.logs.String(), cut); got != 1 {
		t.Errorf("the cut was logged %d times\n%s", got, h.logs.String())
	}

	// A body that leaves no room has no entries, but still the report.
	body = status(10000)
	s.addStatusMetrics(&body)
	if body.WorkerMetrics != nil || body.Metrics != report {
		t.Errorf("full body: %d entries, metrics %v", len(body.WorkerMetrics), body.Metrics != nil)
	}

	// Once every entry fits again, the next cut is logged again.
	body = status(10)
	s.addStatusMetrics(&body)
	body = status(10000)
	s.addStatusMetrics(&body)
	if got := strings.Count(h.logs.String(), cut); got != 2 {
		t.Errorf("the cut was logged %d times after a recovery", got)
	}

	// Without worker entries nothing is encoded twice and none is added.
	h.d.metrics.Store(&metricsSnapshot{report: report})
	body = status(10000)
	s.addStatusMetrics(&body)
	if body.WorkerMetrics != nil || body.Metrics != report {
		t.Errorf("no entries: %d entries", len(body.WorkerMetrics))
	}
}

// Until the helper's manager decided a state (its first pass could not list or inspect the helpers), the
// report carries no helper section: the master accepts only the four states, and an empty one would void
// the whole report.
func TestReportHasNoHelperSectionBeforeItsState(t *testing.T) {
	h := newHarness(t, nil)
	now := time.Now()
	s := metricsSession(t, h, &now)
	h.d.mm.last = &api.NodeMetricsReport{V: 1, At: api.NewTime(now), Memory: &api.NodeMemoryMetrics{TotalBytes: 1}}
	s.publishMetrics()
	if rep, _ := snapshot(t, h.d); rep.Helper != nil || rep.Memory == nil {
		t.Errorf("helper = %+v, memory = %+v before the helper has a state", rep.Helper, rep.Memory)
	}
	h.d.mm.helper.state = api.MetricsHelperStarting
	s.publishMetrics()
	if rep, _ := snapshot(t, h.d); rep.Helper == nil || rep.Helper.State != api.MetricsHelperStarting {
		t.Errorf("helper = %+v once it is starting", rep.Helper)
	}
}
