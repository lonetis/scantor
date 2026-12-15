package node

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"maps"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	cerrdefs "github.com/containerd/errdefs"
	dcontainer "github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/events"
	"github.com/moby/moby/api/types/image"
	"github.com/moby/moby/api/types/jsonstream"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/api/types/system"
	"github.com/moby/moby/client"
)

// fakeDocker is an in-memory Docker engine implementing the subset of client.APIClient the daemon uses.
// Calls to other methods panic through the nil embedded interface.
type fakeDocker struct {
	client.APIClient

	mu         sync.Mutex
	seq        int
	containers map[string]*fakeContainer  // by id
	images     map[string]*fakeImage      // by id
	networks   map[string]network.Inspect // by name
	subs       []chan events.Message
	calls      []string
	named      []string

	// Behaviour knobs.
	// noICC refuses networks with inter-container traffic disabled, like rootless Docker without br_netfilter.
	noICC bool
	// rootless and userns report the security options of a rootless Docker daemon and of user namespace
	// remapping.
	rootless   bool
	userns     bool
	engineID   string
	os, arch   string
	apiVersion string
	ncpu       int
	memTotal   int64
	runtimes   []string
	// pullErr fails pulls of matching references.
	pullErr func(ref string) error
	// pullImage decides the platform of pulled images (default: the engine's).
	pullPlatform func(ref string) (string, string)
	// onStart runs after a container started (for example to let it exit at once); onStartPrefix runs
	// first for containers whose name has the prefix (one hook per container kind).
	onStart       func(f *fakeDocker, c *fakeContainer)
	onStartPrefix map[string]func(f *fakeDocker, c *fakeContainer)
	// networkSeq numbers the subnets of created networks (10.200.<n>.0/24); networkIDs their ids.
	networkSeq int
	networkIDs int
	// updateErr fails ContainerUpdate.
	updateErr error
	// createErr fails ContainerCreate (called with mu held); beforeCreate runs first, without mu, and may
	// block like a slow engine.
	createErr    func(opts client.ContainerCreateOptions) error
	beforeCreate func(opts client.ContainerCreateOptions)
	// logs are the log lines of containers by name.
	logs map[string]string
	// onStdin runs when the standard input attached to a container was half-closed, with the bytes written
	// (without f.mu held): the helper simulations read their input there. stallStdin makes writes to an
	// attached standard input block until the write deadline or the close of the connection; attachErr
	// fails ContainerAttach.
	onStdin    func(f *fakeDocker, c *fakeContainer, data []byte)
	stallStdin bool
	attachErr  error
	// pulls records X-Registry-Auth values per reference.
	pullAuth                        map[string]string
	pullsInFlight, maxPullsInFlight int
	pullDelay                       time.Duration
	// statsOf returns the stats sample of a running container (called with mu held; nil: zeroed counters
	// with the read time now); statsErr fails the stats calls of matching containers; statsDelay makes each
	// call take that long. statsInFlight and maxStatsInFlight count the calls in progress.
	statsOf                         func(c *fakeContainer) dcontainer.StatsResponse
	statsErr                        func(c *fakeContainer) error
	statsDelay                      time.Duration
	statsInFlight, maxStatsInFlight int
}

type fakeContainer struct {
	id       string
	name     string
	config   dcontainer.Config
	host     dcontainer.HostConfig
	netCfg   *network.NetworkingConfig
	state    dcontainer.State
	files    map[string][]byte
	imageID  string
	waiters  []chan dcontainer.WaitResponse
	updates  int
	starts   int
	restarts int
	stopArgs []int
	// health is the healthcheck state of a running container with a healthcheck (setHealth).
	health *dcontainer.Health
	// stdin is the connection of the last ContainerAttach with Stdin.
	stdin *fakeConn
}

type fakeImage struct {
	id          string
	repoTags    []string
	repoDigests []string
	os, arch    string
}

func newFakeDocker() *fakeDocker {
	return &fakeDocker{
		containers: map[string]*fakeContainer{},
		images:     map[string]*fakeImage{},
		networks: map[string]network.Inspect{
			"bridge": {Network: network.Network{Name: "bridge", Driver: "bridge"}},
			"host":   {Network: network.Network{Name: "host", Driver: "host"}},
			"none":   {Network: network.Network{Name: "none", Driver: "null"}},
		},
		engineID:      "4c6f2b1e-9a8d-4e7f-b6c5-3d2e1f0a9b8c",
		os:            "linux",
		arch:          "arm64",
		apiVersion:    "1.56",
		ncpu:          8,
		memTotal:      16 << 30,
		logs:          map[string]string{},
		pullAuth:      map[string]string{},
		onStartPrefix: map[string]func(f *fakeDocker, c *fakeContainer){},
	}
}

var errFakeNotFound = cerrdefs.ErrNotFound
var errFakeConflict = cerrdefs.ErrConflict

func (f *fakeDocker) record(call string) {
	f.calls = append(f.calls, call)
}

// recordOn records a call on a container; besides the call itself (callCount) it records
// "<op> <container name>" (namedCount), because most calls name containers by id.
func (f *fakeDocker) recordOn(call, op string, c *fakeContainer) {
	f.calls = append(f.calls, call)
	if c != nil {
		f.named = append(f.named, op+" "+c.name)
	}
}

func (f *fakeDocker) callCount(prefix string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return n
}

// namedCount counts the calls of op (create, start, stop, remove, restart) on containers whose name
// starts with namePrefix, for example the workers' "scantor-w-".
func (f *fakeDocker) namedCount(op, namePrefix string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.named {
		if strings.HasPrefix(c, op+" "+namePrefix) {
			n++
		}
	}
	return n
}

// daemonHelperPrefixes are the name prefixes of the containers the daemon runs for itself: the node
// resolver, its probe, the netpol helper and the metrics helper.
var daemonHelperPrefixes = []string{"scantor-dns-", "scantor-dnsprobe-", "scantor-netpol-", "scantor-metrics-"}

// workloadCount counts the calls of op on every container except the daemon's own helpers: workers and
// any foreign container a test placed.
func (f *fakeDocker) workloadCount(op string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.named {
		name, ok := strings.CutPrefix(c, op+" ")
		if ok && !slices.ContainsFunc(daemonHelperPrefixes, func(p string) bool { return strings.HasPrefix(name, p) }) {
			n++
		}
	}
	return n
}

func (f *fakeDocker) nextID() string {
	f.seq++
	return fmt.Sprintf("%064x", f.seq)
}

// addImage registers a local image.
func (f *fakeDocker) addImage(refs ...string) *fakeImage {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.addImageLocked(f.os, f.arch, refs...)
}

func (f *fakeDocker) addImageLocked(osName, arch string, refs ...string) *fakeImage {
	img := &fakeImage{id: "sha256:" + f.nextID(), os: osName, arch: arch}
	for _, r := range refs {
		if strings.Contains(r, "@") {
			img.repoDigests = append(img.repoDigests, r)
		} else {
			img.repoTags = append(img.repoTags, r)
		}
	}
	f.images[img.id] = img
	return img
}

func (f *fakeDocker) findImage(ref string) *fakeImage {
	for _, img := range f.images {
		if img.id == ref || slices.Contains(img.repoTags, ref) || slices.Contains(img.repoDigests, ref) {
			return img
		}
	}
	return nil
}

func (f *fakeDocker) findContainer(ref string) *fakeContainer {
	ref = strings.TrimPrefix(ref, "/")
	if c, ok := f.containers[ref]; ok {
		return c
	}
	for _, c := range f.containers {
		if c.name == ref || (len(ref) >= 12 && strings.HasPrefix(c.id, ref)) {
			return c
		}
	}
	return nil
}

// addContainer creates a container directly (adoption scenarios, foreign containers).
func (f *fakeDocker) addContainer(name string, labels map[string]string, status dcontainer.ContainerState) *fakeContainer {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := &fakeContainer{
		id: f.nextID(), name: name,
		config: dcontainer.Config{Labels: labels, Image: "img"},
		host:   dcontainer.HostConfig{Resources: dcontainer.Resources{Memory: 1 << 30, NanoCPUs: 1e9}},
		state:  dcontainer.State{Status: status, Running: status == dcontainer.StateRunning, StartedAt: time.Now().UTC().Format(time.RFC3339Nano), FinishedAt: "0001-01-01T00:00:00Z"},
		files:  map[string][]byte{},
	}
	f.containers[c.id] = c
	return c
}

func (f *fakeDocker) container(name string) *fakeContainer {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.findContainer(name)
}

// snapshot returns a copy of a container's fields taken under the lock, for tests that read state the
// daemon changes concurrently (nil when the container does not exist).
func (f *fakeDocker) snapshot(ref string) *fakeContainer {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.findContainer(ref)
	if c == nil {
		return nil
	}
	cp := *c
	cp.stopArgs = slices.Clone(c.stopArgs)
	cp.waiters = nil
	return &cp
}

// stopArgsOf returns the stop timeouts a container got, also after it was removed.
func (f *fakeDocker) stopArgsOf(c *fakeContainer) []int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(c.stopArgs)
}

func (f *fakeDocker) emit(c *fakeContainer, action events.Action) {
	msg := events.Message{Type: events.ContainerEventType, Action: action, Actor: events.Actor{ID: c.id, Attributes: c.config.Labels}}
	for _, ch := range f.subs {
		select {
		case ch <- msg:
		default:
		}
	}
}

// exit lets a running container exit (a container that was removed meanwhile is ignored).
func (f *fakeDocker) exit(name string, code int, oom bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if c := f.findContainer(name); c != nil {
		f.exitLocked(c, code, oom)
	}
}

// exitAt lets the container exit like exit and returns the FinishedAt time the engine recorded for it.
func (f *fakeDocker) exitAt(t *testing.T, name string, code int, oom bool) time.Time {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.findContainer(name)
	f.exitLocked(c, code, oom)
	at, err := time.Parse(time.RFC3339Nano, c.state.FinishedAt)
	if err != nil {
		t.Fatalf("FinishedAt %q: %v", c.state.FinishedAt, err)
	}
	return at
}

func (f *fakeDocker) exitLocked(c *fakeContainer, code int, oom bool) {
	c.state.Status = dcontainer.StateExited
	c.state.Running = false
	c.state.ExitCode = code
	c.state.OOMKilled = oom
	c.state.FinishedAt = time.Now().UTC().Format(time.RFC3339Nano)
	for _, w := range c.waiters {
		w <- dcontainer.WaitResponse{StatusCode: int64(code)}
	}
	c.waiters = nil
	f.emit(c, events.ActionDie)
}

// Engine API subset.

func (f *fakeDocker) ServerVersion(context.Context, client.ServerVersionOptions) (client.ServerVersionResult, error) {
	return client.ServerVersionResult{Version: "29.9.1", APIVersion: f.apiVersion, Os: f.os, Arch: f.arch}, nil
}

func (f *fakeDocker) Info(context.Context, client.InfoOptions) (client.SystemInfoResult, error) {
	rt := map[string]system.RuntimeWithStatus{"runc": {}}
	for _, r := range f.runtimes {
		rt[r] = system.RuntimeWithStatus{}
	}
	info := system.Info{
		ID: f.engineID, Name: "fake-host", KernelVersion: "6.8.0", ServerVersion: "29.9.1",
		NCPU: f.ncpu, MemTotal: f.memTotal, Runtimes: rt, SecurityOptions: []string{"name=seccomp,profile=builtin"},
	}
	if f.rootless {
		info.SecurityOptions = append(info.SecurityOptions, "name=rootless")
	}
	if f.userns {
		info.SecurityOptions = append(info.SecurityOptions, "name=userns")
	}
	return client.SystemInfoResult{Info: info}, nil
}

func (f *fakeDocker) inspectLocked(c *fakeContainer) dcontainer.InspectResponse {
	cfg := c.config
	host := c.host
	state := c.state
	if c.health != nil {
		h := *c.health
		h.Log = slices.Clone(c.health.Log)
		state.Health = &h
	}
	return dcontainer.InspectResponse{ID: c.id, Name: "/" + c.name, Image: c.imageID, Config: &cfg, HostConfig: &host, State: &state}
}

// hasHealthcheck reports whether a container runs a healthcheck (its config sets one other than NONE).
func hasHealthcheck(c *fakeContainer) bool {
	hc := c.config.Healthcheck
	return hc != nil && len(hc.Test) > 0 && hc.Test[0] != "NONE"
}

// setHealth records one healthcheck result of a running container like Docker: the log keeps the last
// five results with the output cut to 4096 bytes, and a change of status emits "health_status: <status>".
func (f *fakeDocker) setHealth(name string, status dcontainer.HealthStatus, exitCode int, output string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.setHealthLocked(f.findContainer(name), status, exitCode, output)
}

func (f *fakeDocker) setHealthLocked(c *fakeContainer, status dcontainer.HealthStatus, exitCode int, output string) {
	if c == nil || c.state.Status != dcontainer.StateRunning {
		return
	}
	if c.health == nil {
		c.health = &dcontainer.Health{Status: dcontainer.Starting}
	}
	if len(output) > 4096 {
		output = output[:4096] + "..."
	}
	now := time.Now()
	c.health.Log = append(c.health.Log, &dcontainer.HealthcheckResult{Start: now, End: now, ExitCode: exitCode, Output: output})
	if len(c.health.Log) > 5 {
		c.health.Log = c.health.Log[len(c.health.Log)-5:]
	}
	if exitCode == 0 {
		c.health.FailingStreak = 0
	} else {
		c.health.FailingStreak++
	}
	if c.health.Status != status {
		c.health.Status = status
		f.emit(c, events.Action(string(events.ActionHealthStatus)+": "+string(status)))
	}
}

func (f *fakeDocker) ContainerInspect(_ context.Context, ref string, _ client.ContainerInspectOptions) (client.ContainerInspectResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record("inspect " + ref)
	c := f.findContainer(ref)
	if c == nil {
		return client.ContainerInspectResult{}, fmt.Errorf("no such container %s: %w", ref, errFakeNotFound)
	}
	return client.ContainerInspectResult{Container: f.inspectLocked(c)}, nil
}

func (f *fakeDocker) ContainerList(_ context.Context, opts client.ContainerListOptions) (client.ContainerListResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []dcontainer.Summary
	for _, c := range f.containers {
		if !opts.All && c.state.Status != dcontainer.StateRunning {
			continue
		}
		if !matchesFilters(c, opts.Filters) {
			continue
		}
		out = append(out, dcontainer.Summary{ID: c.id, Names: []string{"/" + c.name}, Labels: c.config.Labels, State: c.state.Status, ImageID: c.imageID})
	}
	return client.ContainerListResult{Items: out}, nil
}

func matchesFilters(c *fakeContainer, filters client.Filters) bool {
	for term, values := range filters {
		for v := range values {
			switch term {
			case "label":
				k, val, _ := strings.Cut(v, "=")
				if c.config.Labels[k] != val {
					return false
				}
			case "name":
				if !strings.Contains(c.name, v) {
					return false
				}
			}
		}
	}
	return true
}

func (f *fakeDocker) ContainerCreate(_ context.Context, opts client.ContainerCreateOptions) (client.ContainerCreateResult, error) {
	f.mu.Lock()
	before := f.beforeCreate
	f.mu.Unlock()
	if before != nil {
		before(opts)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.recordOn("create "+opts.Name, "create", &fakeContainer{name: opts.Name})
	if f.createErr != nil {
		if err := f.createErr(opts); err != nil {
			return client.ContainerCreateResult{}, err
		}
	}
	if f.findContainer(opts.Name) != nil {
		return client.ContainerCreateResult{}, fmt.Errorf("the container name %q is already in use: %w", opts.Name, errFakeConflict)
	}
	img := f.findImage(opts.Config.Image)
	if img == nil {
		return client.ContainerCreateResult{}, fmt.Errorf("no such image %s: %w", opts.Config.Image, errFakeNotFound)
	}
	if hc := opts.HostConfig; hc != nil && hc.NetworkMode != "" && !strings.HasPrefix(string(hc.NetworkMode), "container:") {
		if _, ok := f.networks[string(hc.NetworkMode)]; !ok {
			return client.ContainerCreateResult{}, fmt.Errorf("network %s not found: %w", hc.NetworkMode, errFakeNotFound)
		}
	}
	c := &fakeContainer{
		id: f.nextID(), name: opts.Name, config: *opts.Config, netCfg: opts.NetworkingConfig,
		state: dcontainer.State{Status: dcontainer.StateCreated, StartedAt: "0001-01-01T00:00:00Z", FinishedAt: "0001-01-01T00:00:00Z"},
		files: map[string][]byte{}, imageID: img.id,
	}
	if opts.HostConfig != nil {
		c.host = *opts.HostConfig
	}
	f.containers[c.id] = c
	f.emit(c, events.ActionCreate)
	return client.ContainerCreateResult{ID: c.id}, nil
}

func (f *fakeDocker) ContainerStart(_ context.Context, ref string, _ client.ContainerStartOptions) (client.ContainerStartResult, error) {
	f.mu.Lock()
	c := f.findContainer(ref)
	f.recordOn("start "+ref, "start", c)
	if c == nil {
		f.mu.Unlock()
		return client.ContainerStartResult{}, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	if c.state.Status == dcontainer.StateRunning {
		f.mu.Unlock()
		return client.ContainerStartResult{}, nil
	}
	if _, ok := c.files["/scantor/scantor"]; !ok && len(c.config.Entrypoint) > 0 && c.config.Entrypoint[0] == "/scantor/scantor" {
		f.mu.Unlock()
		return client.ContainerStartResult{}, errors.New("exec: /scantor/scantor: no such file or directory")
	}
	f.startLocked(c)
	f.mu.Unlock()
	f.runOnStart(c)
	return client.ContainerStartResult{}, nil
}

func (f *fakeDocker) startLocked(c *fakeContainer) {
	c.starts++
	c.state.Status = dcontainer.StateRunning
	c.state.Running = true
	c.state.ExitCode = 0
	c.state.OOMKilled = false
	c.state.StartedAt = time.Now().UTC().Format(time.RFC3339Nano)
	c.health = nil
	if hasHealthcheck(c) {
		c.health = &dcontainer.Health{Status: dcontainer.Starting}
	}
	f.emit(c, events.ActionStart)
}

// runOnStart runs the start hooks of c (without f.mu held).
func (f *fakeDocker) runOnStart(c *fakeContainer) {
	f.mu.Lock()
	var hooks []func(*fakeDocker, *fakeContainer)
	for prefix, hook := range f.onStartPrefix {
		if strings.HasPrefix(c.name, prefix) {
			hooks = append(hooks, hook)
		}
	}
	if f.onStart != nil {
		hooks = append(hooks, f.onStart)
	}
	f.mu.Unlock()
	for _, hook := range hooks {
		hook(f, c)
	}
}

// ContainerRestart stops a running container (exit 0) and starts it again.
func (f *fakeDocker) ContainerRestart(_ context.Context, ref string, opts client.ContainerRestartOptions) (client.ContainerRestartResult, error) {
	f.mu.Lock()
	c := f.findContainer(ref)
	f.recordOn("restart "+ref, "restart", c)
	if c == nil {
		f.mu.Unlock()
		return client.ContainerRestartResult{}, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	if opts.Timeout != nil {
		c.stopArgs = append(c.stopArgs, *opts.Timeout)
	}
	if c.state.Status == dcontainer.StateRunning {
		f.exitLocked(c, 0, false)
	}
	c.restarts++
	f.startLocked(c)
	f.mu.Unlock()
	f.runOnStart(c)
	return client.ContainerRestartResult{}, nil
}

func (f *fakeDocker) ContainerStop(_ context.Context, ref string, opts client.ContainerStopOptions) (client.ContainerStopResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.findContainer(ref)
	f.recordOn("stop "+ref, "stop", c)
	if c == nil {
		return client.ContainerStopResult{}, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	if opts.Timeout != nil {
		c.stopArgs = append(c.stopArgs, *opts.Timeout)
	}
	if c.state.Status == dcontainer.StateRunning {
		f.exitLocked(c, 0, false)
	}
	return client.ContainerStopResult{}, nil
}

func (f *fakeDocker) ContainerRemove(_ context.Context, ref string, opts client.ContainerRemoveOptions) (client.ContainerRemoveResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.findContainer(ref)
	f.recordOn(fmt.Sprintf("remove %s force=%v v=%v", ref, opts.Force, opts.RemoveVolumes), "remove", c)
	if c == nil {
		return client.ContainerRemoveResult{}, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	if c.state.Status == dcontainer.StateRunning && !opts.Force {
		return client.ContainerRemoveResult{}, fmt.Errorf("container is running: %w", errFakeConflict)
	}
	delete(f.containers, c.id)
	f.emit(c, events.ActionDestroy)
	return client.ContainerRemoveResult{}, nil
}

func (f *fakeDocker) ContainerUpdate(_ context.Context, ref string, opts client.ContainerUpdateOptions) (client.ContainerUpdateResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record("update " + ref)
	if f.updateErr != nil {
		return client.ContainerUpdateResult{}, f.updateErr
	}
	c := f.findContainer(ref)
	if c == nil {
		return client.ContainerUpdateResult{}, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	c.updates++
	if r := opts.Resources; r != nil {
		c.host.Memory, c.host.MemorySwap, c.host.NanoCPUs = r.Memory, r.MemorySwap, r.NanoCPUs
	}
	return client.ContainerUpdateResult{}, nil
}

func (f *fakeDocker) ContainerWait(_ context.Context, ref string, _ client.ContainerWaitOptions) client.ContainerWaitResult {
	f.mu.Lock()
	defer f.mu.Unlock()
	res := make(chan dcontainer.WaitResponse, 1)
	errs := make(chan error, 1)
	c := f.findContainer(ref)
	if c == nil {
		errs <- fmt.Errorf("no such container: %w", errFakeNotFound)
		return client.ContainerWaitResult{Result: res, Error: errs}
	}
	c.waiters = append(c.waiters, res)
	return client.ContainerWaitResult{Result: res, Error: errs}
}

// ContainerStats answers like the stats API without streaming and without the engine's previous sample
// (the only form the daemon uses): one document at once, zeroed counters for a container that does not
// run.
func (f *fakeDocker) ContainerStats(ctx context.Context, ref string, opts client.ContainerStatsOptions) (client.ContainerStatsResult, error) {
	f.mu.Lock()
	f.record("stats " + ref)
	f.statsInFlight++
	f.maxStatsInFlight = max(f.maxStatsInFlight, f.statsInFlight)
	delay := f.statsDelay
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		f.statsInFlight--
		f.mu.Unlock()
	}()
	if opts.Stream || opts.IncludePreviousSample {
		return client.ContainerStatsResult{}, fmt.Errorf("unexpected stats options %+v", opts)
	}
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return client.ContainerStatsResult{}, ctx.Err()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.findContainer(ref)
	if c == nil {
		return client.ContainerStatsResult{}, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	if f.statsErr != nil {
		if err := f.statsErr(c); err != nil {
			return client.ContainerStatsResult{}, err
		}
	}
	st := dcontainer.StatsResponse{ID: c.id, Name: "/" + c.name, Read: time.Now()}
	if c.state.Status == dcontainer.StateRunning && f.statsOf != nil {
		st = f.statsOf(c)
	}
	body, err := json.Marshal(st)
	if err != nil {
		return client.ContainerStatsResult{}, err
	}
	return client.ContainerStatsResult{Body: io.NopCloser(bytes.NewReader(body))}, nil
}

// ContainerLogs returns the configured log text of the container in Docker's multiplexed format.
func (f *fakeDocker) ContainerLogs(_ context.Context, ref string, _ client.ContainerLogsOptions) (client.ContainerLogsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.findContainer(ref)
	if c == nil {
		return nil, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	var buf bytes.Buffer
	text := f.logs[c.name]
	for len(text) > 0 {
		chunk := text[:min(len(text), 1000)]
		text = text[len(chunk):]
		hdr := [8]byte{1}
		binary.BigEndian.PutUint32(hdr[4:], uint32(len(chunk))) //nolint:gosec // test data
		buf.Write(hdr[:])
		buf.WriteString(chunk)
	}
	return io.NopCloser(&buf), nil
}

func (f *fakeDocker) CopyToContainer(_ context.Context, ref string, opts client.CopyToContainerOptions) (client.CopyToContainerResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record("copy " + ref)
	c := f.findContainer(ref)
	if c == nil {
		return client.CopyToContainerResult{}, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	tr := tar.NewReader(opts.Content)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return client.CopyToContainerResult{}, err
		}
		data, _ := io.ReadAll(tr)
		c.files[strings.TrimSuffix(opts.DestinationPath, "/")+"/"+strings.TrimSuffix(hdr.Name, "/")] = data
	}
	return client.CopyToContainerResult{}, nil
}

func (f *fakeDocker) ContainerStatPath(_ context.Context, ref string, opts client.ContainerStatPathOptions) (client.ContainerStatPathResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.findContainer(ref)
	if c == nil {
		return client.ContainerStatPathResult{}, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	if _, ok := c.files[opts.Path]; !ok {
		return client.ContainerStatPathResult{}, fmt.Errorf("no such file: %w", errFakeNotFound)
	}
	return client.ContainerStatPathResult{Stat: dcontainer.PathStat{Name: opts.Path}}, nil
}

func (f *fakeDocker) ImageInspect(_ context.Context, ref string, _ ...client.ImageInspectOption) (client.ImageInspectResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	img := f.findImage(ref)
	if img == nil {
		return client.ImageInspectResult{}, fmt.Errorf("no such image %s: %w", ref, errFakeNotFound)
	}
	return client.ImageInspectResult{InspectResponse: image.InspectResponse{ID: img.id, RepoTags: img.repoTags, RepoDigests: img.repoDigests, Os: img.os, Architecture: img.arch}}, nil
}

type fakePull struct {
	io.Reader
	msgs []jsonstream.Message
}

func (p *fakePull) Close() error { return nil }
func (p *fakePull) JSONMessages(context.Context) iter.Seq2[jsonstream.Message, error] {
	return func(yield func(jsonstream.Message, error) bool) {
		for _, m := range p.msgs {
			if !yield(m, nil) {
				return
			}
		}
	}
}
func (p *fakePull) Wait(context.Context) error { return nil }

func (f *fakeDocker) ImagePull(ctx context.Context, ref string, opts client.ImagePullOptions) (client.ImagePullResponse, error) {
	f.mu.Lock()
	f.record("pull " + ref)
	f.pullAuth[ref] = opts.RegistryAuth
	f.pullsInFlight++
	f.maxPullsInFlight = max(f.maxPullsInFlight, f.pullsInFlight)
	delay := f.pullDelay
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		f.pullsInFlight--
		f.mu.Unlock()
	}()
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.pullErr != nil {
		if err := f.pullErr(ref); err != nil {
			return &fakePull{Reader: strings.NewReader(""), msgs: []jsonstream.Message{{Error: &jsonstream.Error{Message: err.Error()}}}}, nil
		}
	}
	if f.findImage(ref) == nil {
		osName, arch := f.os, f.arch
		if f.pullPlatform != nil {
			osName, arch = f.pullPlatform(ref)
		}
		f.addImageLocked(osName, arch, ref)
	}
	return &fakePull{Reader: strings.NewReader(""), msgs: []jsonstream.Message{{Status: "Pull complete"}}}, nil
}

func (f *fakeDocker) ImageList(context.Context, client.ImageListOptions) (client.ImageListResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []image.Summary
	for _, img := range f.images {
		out = append(out, image.Summary{ID: img.id, RepoTags: img.repoTags, RepoDigests: img.repoDigests})
	}
	return client.ImageListResult{Items: out}, nil
}

func (f *fakeDocker) ImageRemove(_ context.Context, ref string, opts client.ImageRemoveOptions) (client.ImageRemoveResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record(fmt.Sprintf("rmi %s force=%v", ref, opts.Force))
	img := f.findImage(ref)
	if img == nil {
		return client.ImageRemoveResult{}, fmt.Errorf("no such image: %w", errFakeNotFound)
	}
	if ref == img.id && len(img.repoTags) > 1 && !opts.Force {
		return client.ImageRemoveResult{}, fmt.Errorf("image is referenced in multiple repositories: %w", errFakeConflict)
	}
	if ref != img.id {
		img.repoTags = slices.DeleteFunc(img.repoTags, func(t string) bool { return t == ref })
		if len(img.repoTags) > 0 {
			return client.ImageRemoveResult{}, nil
		}
	}
	delete(f.images, img.id)
	return client.ImageRemoveResult{}, nil
}

func (f *fakeDocker) NetworkInspect(_ context.Context, name string, _ client.NetworkInspectOptions) (client.NetworkInspectResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n, ok := f.networks[name]
	if !ok {
		return client.NetworkInspectResult{}, fmt.Errorf("network %s not found: %w", name, errFakeNotFound)
	}
	return client.NetworkInspectResult{Network: n}, nil
}

func (f *fakeDocker) NetworkCreate(_ context.Context, name string, opts client.NetworkCreateOptions) (client.NetworkCreateResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record("network create " + name)
	if _, ok := f.networks[name]; ok {
		return client.NetworkCreateResult{}, fmt.Errorf("network with name %s already exists: %w", name, errFakeConflict)
	}
	if f.noICC && opts.Options["com.docker.network.bridge.enable_icc"] == "false" {
		return client.NetworkCreateResult{}, errors.New("cannot restrict inter-container communication or run without the userland proxy: " +
			"stat /proc/sys/net/bridge/bridge-nf-call-iptables: no such file or directory")
	}
	f.networks[name] = network.Inspect{Network: network.Network{
		Name: name, ID: f.networkIDLocked(), Driver: opts.Driver, EnableIPv6: opts.EnableIPv6 != nil && *opts.EnableIPv6,
		Options: maps.Clone(opts.Options), Labels: maps.Clone(opts.Labels), IPAM: f.allocateIPAMLocked(),
	}}
	return client.NetworkCreateResult{ID: name}, nil
}

// networkIDLocked returns a new network id (64 hex digits, so its bridge is br-<first 12>).
func (f *fakeDocker) networkIDLocked() string {
	f.networkIDs++
	return fmt.Sprintf("%012x%052x", 0xb000+f.networkIDs, 0)
}

// allocateIPAMLocked returns the next subnet 10.200.<n>.0/24 with gateway 10.200.<n>.1, as Docker fills
// IPAM for a bridge network created without an IPAM configuration.
func (f *fakeDocker) allocateIPAMLocked() network.IPAM {
	f.networkSeq++
	return network.IPAM{Driver: "default", Config: []network.IPAMConfig{{
		Subnet:  netip.MustParsePrefix(fmt.Sprintf("10.200.%d.0/24", f.networkSeq)),
		Gateway: netip.MustParseAddr(fmt.Sprintf("10.200.%d.1", f.networkSeq)),
	}}}
}

// addNetwork adds a network that the daemon did not create (compose, an operator or another tool). A
// bridge network without IPAM configuration gets a subnet and gateway like on Docker.
func (f *fakeDocker) addNetwork(n network.Network) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if n.Driver == "bridge" && len(n.IPAM.Config) == 0 {
		if old, ok := f.networks[n.Name]; ok && len(old.IPAM.Config) > 0 {
			n.IPAM = old.IPAM // replacing a network's options keeps its addresses
		} else {
			n.IPAM = f.allocateIPAMLocked()
		}
	}
	if n.ID == "" {
		if old, ok := f.networks[n.Name]; ok && old.ID != "" {
			n.ID = old.ID
		} else {
			n.ID = f.networkIDLocked()
		}
	}
	f.networks[n.Name] = network.Inspect{Network: n}
}

// endEvents ends every open event stream, like a restart of the Docker daemon: the daemon reconnects.
func (f *fakeDocker) endEvents() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, ch := range f.subs {
		close(ch)
	}
	f.subs = nil
}

func (f *fakeDocker) Events(ctx context.Context, _ client.EventsListOptions) client.EventsResult {
	f.mu.Lock()
	defer f.mu.Unlock()
	ch := make(chan events.Message, 64)
	errs := make(chan error, 1)
	f.subs = append(f.subs, ch)
	go func() {
		<-ctx.Done()
		errs <- ctx.Err()
	}()
	return client.EventsResult{Messages: ch, Err: errs}
}

// ContainerAttach attaches to a container's standard input: the returned connection records the bytes
// written and the half-close, which runs onStdin.
func (f *fakeDocker) ContainerAttach(_ context.Context, ref string, opts client.ContainerAttachOptions) (client.ContainerAttachResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := f.findContainer(ref)
	f.recordOn("attach "+ref, "attach", c)
	if f.attachErr != nil {
		return client.ContainerAttachResult{}, f.attachErr
	}
	if c == nil {
		return client.ContainerAttachResult{}, fmt.Errorf("no such container: %w", errFakeNotFound)
	}
	if !opts.Stream || !opts.Stdin || !c.config.OpenStdin {
		return client.ContainerAttachResult{}, fmt.Errorf("unexpected attach %+v to a container with OpenStdin=%v", opts, c.config.OpenStdin)
	}
	conn := &fakeConn{stall: f.stallStdin, closed: make(chan struct{})}
	conn.onCloseWrite = func(data []byte) {
		f.mu.Lock()
		hook := f.onStdin
		f.mu.Unlock()
		if hook != nil {
			hook(f, c, data)
		}
	}
	c.stdin = conn
	return client.ContainerAttachResult{HijackedResponse: client.NewHijackedResponse(conn, "")}, nil
}

// fakeConn is the hijacked connection of an attached standard input. It records the bytes written, the
// half-close (a net.Pipe cannot show it) and the close, in order.
type fakeConn struct {
	mu            sync.Mutex
	buf           bytes.Buffer
	ops           []string
	writeDeadline time.Time
	stall         bool
	closed        chan struct{}
	closeOnce     sync.Once
	onCloseWrite  func(data []byte)
}

var _ net.Conn = (*fakeConn)(nil)

func (c *fakeConn) record(op string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ops = append(c.ops, op)
}

// events returns the operations on the connection so far ("write", "closeWrite", "close").
func (c *fakeConn) events() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.ops)
}

// written returns the bytes written so far.
func (c *fakeConn) written() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return bytes.Clone(c.buf.Bytes())
}

func (c *fakeConn) Write(p []byte) (int, error) {
	if c.stall {
		c.mu.Lock()
		deadline := c.writeDeadline
		c.mu.Unlock()
		var timeout <-chan time.Time
		if !deadline.IsZero() {
			t := time.NewTimer(time.Until(deadline))
			defer t.Stop()
			timeout = t.C
		}
		select {
		case <-timeout:
			c.record("write timeout")
			return 0, os.ErrDeadlineExceeded
		case <-c.closed:
			c.record("write closed")
			return 0, net.ErrClosed
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ops = append(c.ops, "write")
	return c.buf.Write(p)
}

// CloseWrite half-closes the connection, like *net.UnixConn: the container sees EOF.
func (c *fakeConn) CloseWrite() error {
	c.record("closeWrite")
	if c.onCloseWrite != nil {
		c.onCloseWrite(c.written())
	}
	return nil
}

func (c *fakeConn) Close() error {
	c.closeOnce.Do(func() {
		c.record("close")
		close(c.closed)
	})
	return nil
}

func (c *fakeConn) Read([]byte) (int, error) {
	<-c.closed
	return 0, io.EOF
}

func (c *fakeConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.writeDeadline = t
	return nil
}

func (c *fakeConn) SetDeadline(t time.Time) error   { return c.SetWriteDeadline(t) }
func (c *fakeConn) SetReadDeadline(time.Time) error { return nil }
func (c *fakeConn) LocalAddr() net.Addr             { return fakeAddr{} }
func (c *fakeConn) RemoteAddr() net.Addr            { return fakeAddr{} }

type fakeAddr struct{}

func (fakeAddr) Network() string { return "fake" }
func (fakeAddr) String() string  { return "fake" }
