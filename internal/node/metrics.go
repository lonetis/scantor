package node

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strings"
	"sync"
	"time"

	dcontainer "github.com/moby/moby/api/types/container"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/container"
	"github.com/lonetis/scantor/internal/hostmetrics"
)

// Node metrics (docs/nodes.md §6.13): every node daemon measures its host and its workers and sends the
// result with each status.
//
// One goroutine per session, the metrics loop, does all of it: every status interval in use it reads the
// host's CPU, memory and load from its own procfs (those files are not namespaced, so they show the host,
// the Docker Desktop VM or the DinD host) and the engine's storage filesystem from statfs("/") of its
// own root file system; it manages the metrics helper and reads its newest sample, the network counters
// of the host network namespace (metrics_helper.go); and at most every workerStatsEvery it takes one
// sample per running worker container from the Docker stats API. It publishes an immutable snapshot that
// the status only loads: the heartbeat never waits for Docker or procfs.

// workerStatsConcurrency bounds the stats calls in flight.
const workerStatsConcurrency = 8

// diskStats is the usage of a filesystem (statfs).
type diskStats struct {
	totalBytes, freeBytes, availBytes int64
}

// metricsSnapshot is the published node metrics: the report and the worker entries of the last worker
// pass with their sizes (workerSizes). It is never changed after it was stored.
type metricsSnapshot struct {
	report      *api.NodeMetricsReport
	workers     []api.NodeWorkerMetrics
	workerSizes []int
}

// metricsReportAPI returns the published node metrics (nil before the first sample).
func (d *Daemon) metricsReportAPI() (*api.NodeMetricsReport, []api.NodeWorkerMetrics) {
	m := d.metrics.Load()
	if m == nil {
		return nil, nil
	}
	return m.report, m.workers
}

// statusSlack is the room a status body keeps below the master's cap (api.MaxNodeStatusBytes).
const statusSlack = 4 << 10

// workerMetricsKey is what the workerMetrics key adds to a status body besides its array.
const workerMetricsKey = `,"workerMetrics":`

// addStatusMetrics adds the published node metrics to a status body that holds everything else. The
// report always goes along (a few KiB). The worker entries share the master's cap of the body with the
// rest of it, which comes first: they are cut from the end so the whole body stays below
// api.MaxNodeStatusBytes, and left out when none fits. Only the body is encoded once more; the entries'
// sizes come with the snapshot.
func (s *session) addStatusMetrics(body *api.NodeStatusRequest) {
	m := s.d.metrics.Load()
	if m == nil {
		return
	}
	body.Metrics = m.report
	if len(m.workers) == 0 {
		return
	}
	n := 0
	if rest, err := json.Marshal(body); err == nil {
		n = fitWorkerMetrics(m.workerSizes, min(api.MaxWorkerMetricsBytes, api.MaxNodeStatusBytes-statusSlack-len(rest)-len(workerMetricsKey)))
	}
	if n < len(m.workers) {
		if s.workerMetricsCut.CompareAndSwap(false, true) {
			s.log.Warn("node metrics: the usage of some workers is left out of the status to keep it within the master's limit",
				"reported", n, "workers", len(m.workers), "limitBytes", api.MaxNodeStatusBytes)
		}
	} else {
		s.workerMetricsCut.Store(false)
	}
	if n > 0 {
		body.WorkerMetrics = m.workers[:n:n]
	}
}

// fitWorkerMetrics returns how many worker entries fit into budget bytes of JSON. sizes (increasing) holds
// at i the size of the first i+1 entries with one separator each, so the array of the first n entries
// takes sizes[n-1] + 1 bytes (the brackets and n − 1 commas): n is the number of sizes below budget.
func fitWorkerMetrics(sizes []int, budget int) int {
	n, _ := slices.BinarySearch(sizes, budget)
	return n
}

// metricsManager is the state of the metrics loop that survives sessions of the same process. Only the
// loop goroutine uses it; sessions never overlap.
type metricsManager struct {
	// prevCPU is the CPU reading of the pass at prevAt (nil when it failed); prevAt is zero before the first
	// pass.
	prevCPU *hostmetrics.CPUTimes
	prevAt  time.Time
	// workers holds the last stats per worker container (by id), workerPass the time of the last worker
	// pass, workerSum, workerEntries and workerSizes (fitWorkerMetrics) its result.
	workers       map[string]workerSample
	workerPass    time.Time
	workerSum     *api.NodeWorkersMetrics
	workerEntries []api.NodeWorkerMetrics
	workerSizes   []int
	// last is the host part of the last pass; the helper's part is added when it is published.
	last   *api.NodeMetricsReport
	helper helperState
	// warned holds the last warning per subject, so a repeat is a debug line.
	warned map[string]string
}

func newMetricsManager() *metricsManager {
	return &metricsManager{workers: map[string]workerSample{}, warned: map[string]string{}, helper: helperState{ignored: map[string]bool{}}}
}

// kickMetrics asks the metrics loop for a pass of the metrics helper's manager (non-blocking).
func (s *session) kickMetrics() {
	select {
	case s.metricsCh <- struct{}{}:
	default:
	}
}

// metricsLoop samples every status interval in use. A kick (a Docker event of the metrics helper) runs
// only the helper's part, so the windows of the host's rates stay one interval long.
func (s *session) metricsLoop() {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-s.stopCtx.Done():
			return
		case <-s.metricsCh:
			s.helperPass()
			s.publishMetrics()
			continue
		case <-timer.C:
		}
		s.metricsPass()
		resetTimer(timer, s.metricsInterval())
	}
}

// metricsInterval is the status interval in use (the last nextStatusMs, or the hello's interval), at least
// metricsMinInterval.
func (s *session) metricsInterval() time.Duration {
	ms := s.nextStatus.Load()
	if ms <= 0 {
		ms = s.config.StatusIntervalMs
	}
	every := time.Duration(ms) * time.Millisecond
	if every <= 0 {
		every = defaultStatusInterval
	}
	return max(every, s.d.t.metricsMinInterval)
}

// metricsPass samples the host, runs the metrics helper's manager, samples the workers when due and
// publishes the snapshot.
func (s *session) metricsPass() {
	m := s.d.mm
	now := s.d.now()
	rep := &api.NodeMetricsReport{V: api.NodeMetricsVersion, At: api.NewTime(now)}
	s.sampleHost(now, rep)
	s.helperPass()
	if m.workerPass.IsZero() || s.d.now().Sub(m.workerPass) >= s.d.t.workerStatsEvery {
		s.sampleWorkers()
	}
	rep.Workers = m.workerSum
	m.last = rep
	s.publishMetrics()
}

// publishMetrics stores the snapshot: the host part of the last pass with the helper's current state and
// network traffic, and the workers of the last worker pass.
func (s *session) publishMetrics() {
	m := s.d.mm
	if m.last == nil {
		return
	}
	rep := *m.last
	// Before the helper's manager decided a state (its first pass failed to list or inspect the helpers), the report
	// carries no helper section: an empty state is no state the master accepts, and it would void the whole report.
	if m.helper.state != "" {
		rep.Helper = &api.NodeMetricsHelper{State: m.helper.state, Error: m.helper.code}
	}
	if m.helper.state == api.MetricsHelperReady {
		rep.Network = m.helper.rates
	}
	s.d.metrics.Store(&metricsSnapshot{report: &rep, workers: m.workerEntries, workerSizes: m.workerSizes})
}

// sampleHost reads the host's CPU, memory and load from procfs and the storage filesystem from statfs.
// The CPU shares need the reading of the previous pass: the first pass has none.
func (s *session) sampleHost(now time.Time, rep *api.NodeMetricsReport) {
	m := s.d.mm
	host, err := hostmetrics.ReadHost(s.d.procRoot)
	if err != nil {
		s.metricsWarn("host", "node metrics: cannot read the host's kernel counters", "err", err)
	} else {
		s.metricsRecovered("host")
	}
	if !m.prevAt.IsZero() && now.After(m.prevAt) {
		rep.WindowMs = now.Sub(m.prevAt).Milliseconds()
	}
	if c := host.CPU; c != nil {
		if m.prevCPU != nil && rep.WindowMs > 0 {
			if u, ok := hostmetrics.CPUDelta(*m.prevCPU, c.Times); ok {
				rep.CPU = &api.NodeCPUMetrics{
					Cores: c.Cores, Usage: share(u.Usage), User: share(u.User), System: share(u.System), Iowait: share(u.Iowait), Steal: share(u.Steal),
				}
			}
		}
		times := c.Times
		m.prevCPU = &times
	} else {
		m.prevCPU = nil
	}
	m.prevAt = now
	if mem := host.Memory; mem != nil {
		rep.Memory = &api.NodeMemoryMetrics{
			TotalBytes: clampInt64(mem.TotalBytes), AvailableBytes: clampInt64(mem.AvailableBytes), UsedBytes: clampInt64(mem.UsedBytes()),
			SwapTotalBytes: clampInt64(mem.SwapTotalBytes), SwapUsedBytes: clampInt64(mem.SwapUsedBytes()),
		}
	}
	if l := host.Load; l != nil {
		rep.Load = &api.NodeLoadMetrics{Load1: nonNegative(l.Load1), Load5: nonNegative(l.Load5), Load15: nonNegative(l.Load15)}
	}
	disk, err := s.d.diskStats()
	if err != nil {
		s.metricsWarn("disk", "node metrics: cannot measure the disk", "err", err)
		return
	}
	s.metricsRecovered("disk")
	rep.Disk = &api.NodeDiskMetrics{TotalBytes: max(disk.totalBytes, 0), FreeBytes: max(disk.freeBytes, 0), AvailBytes: max(disk.availBytes, 0)}
}

// Worker usage.

// workerSample is the last stats sample of one worker container, the base of the next one's rates.
type workerSample struct {
	cpuNs uint64
	read  time.Time
	rx    uint64
	tx    uint64
	net   bool
}

type workerTarget struct{ workerID, containerID string }

// sampleWorkers takes one stats sample of every running worker container (at most
// workerStatsConcurrency at a time, each within workerStatsTimeout) and derives each worker's usage: CPU
// cores and network rates from the delta to the previous sample of the same container, memory without
// the reclaimable page cache. Values an engine does not measure (zero, such as CPU on a rootless engine
// without a delegated cpu controller) are left out, and a failed call is skipped: the usage never fails
// the pass.
func (s *session) sampleWorkers() {
	m := s.d.mm
	now := s.d.now()
	m.workerPass = now
	var targets []workerTarget
	for _, a := range s.actorList() {
		if id, ok := a.runningContainer(); ok {
			targets = append(targets, workerTarget{workerID: a.workerID, containerID: id})
		}
	}
	slices.SortFunc(targets, func(a, b workerTarget) int { return strings.Compare(a.workerID, b.workerID) })
	if len(targets) > api.MaxWorkerMetrics {
		targets = targets[:api.MaxWorkerMetrics]
	}
	stats, failed := s.workerStats(targets)
	if s.stopCtx.Err() != nil {
		return
	}
	if failed > 0 {
		s.metricsWarn("workers", "node metrics: cannot read the usage of some workers", "failed", failed, "workers", len(targets))
	} else {
		s.metricsRecovered("workers")
	}
	next := make(map[string]workerSample, len(targets))
	entries := make([]api.NodeWorkerMetrics, 0, len(targets))
	sum := &api.NodeWorkersMetrics{}
	for i, t := range targets {
		st := stats[i]
		prev, hasPrev := m.workers[t.containerID]
		if st == nil {
			if hasPrev {
				next[t.containerID] = prev
			}
			continue
		}
		cur := workerSample{cpuNs: st.CPUStats.CPUUsage.TotalUsage, read: st.Read}
		if cur.read.IsZero() {
			cur.read = now
		}
		for _, n := range st.Networks {
			cur.rx, cur.tx, cur.net = cur.rx+n.RxBytes, cur.tx+n.TxBytes, true
		}
		next[t.containerID] = cur
		e := workerUsage(t.workerID, now, st, cur, prev, hasPrev)
		entries = append(entries, e)
		sum.Count++
		sum.CPUCores += e.CPUCores
		sum.MemoryBytes += e.MemoryBytes
		sum.RxBytesPerSec += e.RxBytesPerSec
		sum.TxBytesPerSec += e.TxBytesPerSec
	}
	sum.CPUCores = coreCount(sum.CPUCores)
	bounded, sizes := boundWorkerMetrics(entries)
	if len(bounded) < len(entries) {
		s.metricsWarn("workerMetrics", "node metrics: the usage of some workers is left out of the status", "reported", len(bounded), "workers", len(entries))
	} else {
		s.metricsRecovered("workerMetrics")
	}
	m.workers, m.workerSum, m.workerEntries, m.workerSizes = next, sum, bounded, sizes
}

// boundWorkerMetrics cuts entries (sorted by worker id) so their JSON stays within
// api.MaxWorkerMetricsBytes, and returns the kept entries with their cumulative sizes (fitWorkerMetrics);
// the sums of the workers section still count every worker.
func boundWorkerMetrics(entries []api.NodeWorkerMetrics) ([]api.NodeWorkerMetrics, []int) {
	sizes := make([]int, 0, len(entries))
	size := 0
	for i, e := range entries {
		b, err := json.Marshal(e)
		if err != nil {
			return entries[:i], sizes
		}
		if size += len(b) + 1; size+1 > api.MaxWorkerMetricsBytes {
			return entries[:i], sizes
		}
		sizes = append(sizes, size)
	}
	return entries, sizes
}

// workerStats calls the stats API for every target with bounded concurrency; a failed call leaves its
// entry nil and is counted, except for a container that is gone meanwhile.
func (s *session) workerStats(targets []workerTarget) ([]*dcontainer.StatsResponse, int) {
	stats := make([]*dcontainer.StatsResponse, len(targets))
	errs := make([]bool, len(targets))
	sem := make(chan struct{}, workerStatsConcurrency)
	var wg sync.WaitGroup
launch:
	for i, t := range targets {
		select {
		case sem <- struct{}{}:
		case <-s.stopCtx.Done():
			break launch
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			ctx, cancel := context.WithTimeout(s.stopCtx, s.d.t.workerStatsTimeout)
			defer cancel()
			st, err := container.OneShotStats(ctx, s.d.docker, t.containerID)
			switch {
			case err == nil:
				stats[i] = &st
			case !container.IsNotFound(err) && s.stopCtx.Err() == nil:
				errs[i] = true
			}
		}()
	}
	wg.Wait()
	failed := 0
	for _, e := range errs {
		if e {
			failed++
		}
	}
	return stats, failed
}

// workerUsage derives one worker's entry from its stats sample cur (st) and the previous sample of the
// same container. Counters that went back (the container restarted) give no rate in this window.
func workerUsage(workerID string, now time.Time, st *dcontainer.StatsResponse, cur, prev workerSample, hasPrev bool) api.NodeWorkerMetrics {
	e := api.NodeWorkerMetrics{WorkerID: workerID, At: api.NewTime(now)}
	if hasPrev {
		if dt := cur.read.Sub(prev.read); dt > 0 {
			if cur.cpuNs > 0 && cur.cpuNs >= prev.cpuNs {
				e.CPUCores = coreCount(float64(cur.cpuNs-prev.cpuNs) / float64(dt.Nanoseconds()))
			}
			if cur.net && prev.net && cur.rx >= prev.rx && cur.tx >= prev.tx {
				e.RxBytesPerSec = rate(float64(cur.rx-prev.rx) / dt.Seconds())
				e.TxBytesPerSec = rate(float64(cur.tx-prev.tx) / dt.Seconds())
			}
		}
	}
	mem := st.MemoryStats
	// The reclaimable page cache counts against usage: total_inactive_file on cgroup v1, inactive_file on
	// cgroup v2 (as `docker stats` computes it).
	inactive, ok := mem.Stats["total_inactive_file"]
	if !ok {
		inactive = mem.Stats["inactive_file"]
	}
	if mem.Usage > inactive {
		e.MemoryBytes = clampInt64(mem.Usage - inactive)
	}
	e.MemoryLimitBytes = clampInt64(mem.Limit)
	e.Pids = clampInt64(st.PidsStats.Current)
	return e
}

// share rounds a CPU share to four decimals.
func share(v float64) float64 { return math.Round(min(max(v, 0), 1)*1e4) / 1e4 }

// coreCount rounds a number of CPU cores to three decimals.
func coreCount(v float64) float64 { return math.Round(max(v, 0)*1e3) / 1e3 }

// rate rounds a rate to whole bytes per second.
func rate(v float64) float64 { return math.Round(max(v, 0)) }

func nonNegative(v float64) float64 {
	if math.IsNaN(v) || v < 0 {
		return 0
	}
	return v
}

func clampInt64(v uint64) int64 {
	if v > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(v) //nolint:gosec // bounded above
}

// metricsWarn logs a problem of subject once as a warning; a repeat of the same problem is a debug line.
func (s *session) metricsWarn(subject, msg string, args ...any) {
	m := s.d.mm
	key := msg
	for _, a := range args {
		if err, ok := a.(error); ok {
			key += " " + err.Error()
		}
	}
	if m.warned[subject] == key {
		s.log.Debug(msg, args...)
		return
	}
	m.warned[subject] = key
	s.log.Warn(msg, args...)
}

// metricsRecovered forgets the last warning of subject.
func (s *session) metricsRecovered(subject string) { delete(s.d.mm.warned, subject) }
