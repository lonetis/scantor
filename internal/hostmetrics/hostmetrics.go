// Package hostmetrics measures a Linux host from its procfs with github.com/prometheus/procfs, the
// parser of the Prometheus node_exporter (docs/nodes.md §6.13). It reads the host-wide kernel files that
// no namespace virtualises (/proc/stat, /proc/meminfo, /proc/loadavg; only LXCFS does, inside an LXC
// guest), the interface counters of the reading process's network namespace (/proc/net/dev and
// /proc/net/route), and holds the contract of the metrics helper: its sample line, its state file and its
// healthcheck.
//
// The node daemon reads CPU, memory and load itself; only the network counters need the host network
// namespace, which the metrics helper (`scantor node metrics serve`, a host-network container) shares.
// Everything here is pure apart from the reads of procRoot and the state file, so the tests use fixture
// trees.
package hostmetrics

import (
	"errors"
	"fmt"

	"github.com/prometheus/procfs"
)

// DefaultProcRoot is the mount point of procfs.
const DefaultProcRoot = procfs.DefaultMountPoint

// Host is one reading of the host-wide kernel files. A section is nil when its file could not be read.
type Host struct {
	CPU    *CPU
	Memory *Memory
	Load   *Load
}

// CPU is the aggregate cpu line of /proc/stat and the number of its cpuN lines.
type CPU struct {
	Cores int
	Times CPUTimes
}

// CPUTimes are the cumulative CPU times of the aggregate cpu line in seconds. Guest time is part of User
// and Nice already, so it is left out.
type CPUTimes struct {
	User, Nice, System, Idle, Iowait, IRQ, SoftIRQ, Steal float64
}

func (t CPUTimes) total() float64 {
	return t.User + t.Nice + t.System + t.Idle + t.Iowait + t.IRQ + t.SoftIRQ + t.Steal
}

// CPUUsage are shares of the CPU time that elapsed between two readings, each in [0, 1]: Usage is
// everything but idle and iowait, User includes nice, System includes irq and softirq.
type CPUUsage struct {
	Usage, User, System, Iowait, Steal float64
}

// CPUDelta returns the usage between two readings of the aggregate cpu line. ok is false when no CPU time
// elapsed or the total went back (CPUs taken offline reset their counters): the caller starts a new
// window. A single counter that went back (iowait may on some kernels) counts as zero.
func CPUDelta(prev, cur CPUTimes) (usage CPUUsage, ok bool) {
	total := cur.total() - prev.total()
	if total <= 0 {
		return CPUUsage{}, false
	}
	share := func(d float64) float64 { return clamp01(max(d, 0) / total) }
	idle := max(cur.Idle-prev.Idle, 0) + max(cur.Iowait-prev.Iowait, 0)
	return CPUUsage{
		Usage:  clamp01(1 - idle/total),
		User:   share(cur.User - prev.User + cur.Nice - prev.Nice),
		System: share(cur.System - prev.System + cur.IRQ - prev.IRQ + cur.SoftIRQ - prev.SoftIRQ),
		Iowait: share(cur.Iowait - prev.Iowait),
		Steal:  share(cur.Steal - prev.Steal),
	}, true
}

func clamp01(v float64) float64 { return min(max(v, 0), 1) }

// Memory is the host memory of /proc/meminfo in bytes.
type Memory struct {
	TotalBytes, AvailableBytes, SwapTotalBytes, SwapFreeBytes uint64
}

// UsedBytes is TotalBytes − AvailableBytes, at least 0.
func (m Memory) UsedBytes() uint64 {
	if m.AvailableBytes >= m.TotalBytes {
		return 0
	}
	return m.TotalBytes - m.AvailableBytes
}

// SwapUsedBytes is SwapTotalBytes − SwapFreeBytes, at least 0.
func (m Memory) SwapUsedBytes() uint64 {
	if m.SwapFreeBytes >= m.SwapTotalBytes {
		return 0
	}
	return m.SwapTotalBytes - m.SwapFreeBytes
}

// Load is the load average of /proc/loadavg.
type Load struct {
	Load1, Load5, Load15 float64
}

// ReadHost reads /proc/stat, /proc/meminfo and /proc/loadavg under procRoot. Every section is read on its
// own: err joins the failures of the sections that are nil.
func ReadHost(procRoot string) (Host, error) {
	fs, err := procfs.NewFS(procRoot)
	if err != nil {
		return Host{}, fmt.Errorf("procfs %s: %w", procRoot, err)
	}
	var h Host
	var errs []error
	if err := guard(func() error {
		st, err := fs.Stat()
		if err != nil {
			return err
		}
		t := st.CPUTotal
		h.CPU = &CPU{Cores: len(st.CPU), Times: CPUTimes{
			User: t.User, Nice: t.Nice, System: t.System, Idle: t.Idle, Iowait: t.Iowait, IRQ: t.IRQ, SoftIRQ: t.SoftIRQ, Steal: t.Steal,
		}}
		return nil
	}); err != nil {
		errs = append(errs, fmt.Errorf("stat: %w", err))
	}
	if err := guard(func() error {
		mi, err := fs.Meminfo()
		if err != nil {
			return err
		}
		h.Memory, err = memoryOf(mi)
		return err
	}); err != nil {
		errs = append(errs, fmt.Errorf("meminfo: %w", err))
	}
	if err := guard(func() error {
		l, err := fs.LoadAvg()
		if err != nil {
			return err
		}
		h.Load = &Load{Load1: l.Load1, Load5: l.Load5, Load15: l.Load15}
		return nil
	}); err != nil {
		errs = append(errs, fmt.Errorf("loadavg: %w", err))
	}
	return h, errors.Join(errs...)
}

// memoryOf takes the memory of a meminfo reading. Kernels before 3.14 have no MemAvailable; MemFree plus
// the page cache and buffers stands in for it there.
func memoryOf(mi procfs.Meminfo) (*Memory, error) {
	if mi.MemTotalBytes == nil {
		return nil, errors.New("no MemTotal")
	}
	m := &Memory{TotalBytes: *mi.MemTotalBytes}
	switch {
	case mi.MemAvailableBytes != nil:
		m.AvailableBytes = *mi.MemAvailableBytes
	case mi.MemFreeBytes != nil:
		m.AvailableBytes = *mi.MemFreeBytes + value(mi.BuffersBytes) + value(mi.CachedBytes)
	default:
		return nil, errors.New("neither MemAvailable nor MemFree")
	}
	m.AvailableBytes = min(m.AvailableBytes, m.TotalBytes)
	m.SwapTotalBytes, m.SwapFreeBytes = value(mi.SwapTotalBytes), value(mi.SwapFreeBytes)
	return m, nil
}

func value(p *uint64) uint64 {
	if p == nil {
		return 0
	}
	return *p
}

// guard runs f and turns a panic of a parser (it indexes the fields of malformed lines without checks)
// into an error: a garbled file must never take the node daemon down.
func guard(f func() error) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("malformed file: %v", r)
		}
	}()
	return f()
}
