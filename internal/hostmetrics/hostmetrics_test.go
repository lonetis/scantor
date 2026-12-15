package hostmetrics

import (
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const fixture = "testdata/proc"

// writeProc writes the files of a procfs fixture tree (path → content) into a new directory.
func writeProc(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

func TestReadHostFixture(t *testing.T) {
	h, err := ReadHost(fixture)
	if err != nil {
		t.Fatal(err)
	}
	if h.CPU == nil || h.CPU.Cores != 4 {
		t.Fatalf("cpu = %+v", h.CPU)
	}
	// procfs reports seconds (ticks / USER_HZ = 100).
	if want := (CPUTimes{User: 100, Nice: 5, System: 30, Idle: 800, Iowait: 12, IRQ: 1, SoftIRQ: 2, Steal: 3}); h.CPU.Times != want {
		t.Errorf("cpu times = %+v, want %+v", h.CPU.Times, want)
	}
	want := Memory{TotalBytes: 16384000 << 10, AvailableBytes: 8192000 << 10, SwapTotalBytes: 2097152 << 10, SwapFreeBytes: 1048576 << 10}
	if h.Memory == nil || *h.Memory != want {
		t.Fatalf("memory = %+v, want %+v", h.Memory, want)
	}
	if h.Memory.UsedBytes() != 8192000<<10 || h.Memory.SwapUsedBytes() != 1048576<<10 {
		t.Errorf("used %d, swap used %d", h.Memory.UsedBytes(), h.Memory.SwapUsedBytes())
	}
	if h.Load == nil || *h.Load != (Load{Load1: 1.25, Load5: 0.9, Load15: 0.7}) {
		t.Errorf("load = %+v", h.Load)
	}
}

// Each section is read on its own: a missing or malformed file leaves only its section empty, and a
// parser panic on a garbled line is an error, never a crash of the daemon.
func TestReadHostSectionsFailAlone(t *testing.T) {
	dir := writeProc(t, map[string]string{
		"stat":    "cpu  1 2 3 4 5 6 7 8 0 0\ncpu0 1 2 3 4 5 6 7 8 0 0\n",
		"meminfo": "MemTotal:\n", // no value: procfs indexes a missing field
	})
	h, err := ReadHost(dir)
	if h.CPU == nil || h.CPU.Cores != 1 {
		t.Errorf("cpu = %+v", h.CPU)
	}
	if h.Memory != nil || h.Load != nil {
		t.Errorf("memory %+v, load %+v", h.Memory, h.Load)
	}
	if err == nil || !strings.Contains(err.Error(), "meminfo") || !strings.Contains(err.Error(), "loadavg") || strings.Contains(err.Error(), "stat:") {
		t.Errorf("err = %v", err)
	}
	if _, err := ReadHost(filepath.Join(dir, "missing")); err == nil {
		t.Error("a missing procfs is no error")
	}
}

// Without MemAvailable (kernels before 3.14) MemFree, Buffers and Cached stand in for it.
func TestReadHostMemoryWithoutMemAvailable(t *testing.T) {
	dir := writeProc(t, map[string]string{
		"meminfo": "MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 200 kB\n",
	})
	h, _ := ReadHost(dir)
	if h.Memory == nil || h.Memory.AvailableBytes != 350<<10 || h.Memory.SwapTotalBytes != 0 || h.Memory.UsedBytes() != 650<<10 {
		t.Errorf("memory = %+v", h.Memory)
	}
}

func TestCPUDelta(t *testing.T) {
	prev := CPUTimes{User: 100, Nice: 10, System: 50, Idle: 800, Iowait: 20, IRQ: 5, SoftIRQ: 5, Steal: 10}
	cur := CPUTimes{User: 150, Nice: 10, System: 70, Idle: 900, Iowait: 30, IRQ: 5, SoftIRQ: 15, Steal: 20}
	// Δ: user 50, system 20, idle 100, iowait 10, softirq 10, steal 10 → total 200.
	u, ok := CPUDelta(prev, cur)
	if !ok {
		t.Fatal("no usage")
	}
	for name, got := range map[string][2]float64{
		"usage": {u.Usage, 0.45}, "user": {u.User, 0.25}, "system": {u.System, 0.15}, "iowait": {u.Iowait, 0.05}, "steal": {u.Steal, 0.05},
	} {
		if !near(got[0], got[1]) {
			t.Errorf("%s = %v, want %v", name, got[0], got[1])
		}
	}
	if _, ok := CPUDelta(cur, cur); ok {
		t.Error("usage without elapsed CPU time")
	}
	if _, ok := CPUDelta(cur, prev); ok {
		t.Error("usage across a reset of the counters")
	}
	// iowait going back on some kernels counts as zero and never makes a ratio negative.
	back := cur
	back.User += 100
	back.Iowait -= 5
	u, ok = CPUDelta(cur, back)
	if !ok || u.Iowait != 0 || !near(u.User, 1) || u.Usage < 0 || u.Usage > 1 {
		t.Errorf("iowait going back: %+v %v", u, ok)
	}
}
