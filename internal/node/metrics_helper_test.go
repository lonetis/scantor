package node

import (
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	dcontainer "github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/events"
	"github.com/moby/moby/client"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/container"
	"github.com/lonetis/scantor/internal/envconf"
	"github.com/lonetis/scantor/internal/hostmetrics"
)

const helperPrefix = "scantor-metrics-"

// helperEngine makes the fake engine behave like the scantor image for the metrics helper: a running
// helper prints a new sample (with growing counters) every few milliseconds into its log. Tests replace
// the line.
type helperEngine struct {
	h *harness
	// image is the daemon's own image (the helper's).
	image string
	mu    sync.Mutex
	rx    uint64
	// line returns the sample line a helper of node and spec prints at with counter rx.
	line func(node, spec string, at time.Time, rx uint64) string
}

func sampleLine(node, spec string, at time.Time, rx uint64) string {
	b, _ := json.Marshal(hostmetrics.Sample{V: 1, Node: node, Spec: spec, At: at.UTC().Format(time.RFC3339Nano), Net: []hostmetrics.Interface{
		{Name: "eth0", Default: true, RxBytes: rx, TxBytes: rx / 2, RxPackets: rx / 100, TxPackets: rx / 200},
		{Name: "eth1", RxBytes: rx / 10, TxBytes: rx / 10},
	}})
	return string(b)
}

// enableMetricsHelper gives the harness's daemon its own image and simulates the helper's samples.
func enableMetricsHelper(h *harness) *helperEngine {
	h.t.Helper()
	e := &helperEngine{h: h, image: h.withSelf(), line: sampleLine}
	h.docker.onStartPrefix[helperPrefix] = func(_ *fakeDocker, c *fakeContainer) { e.write(c) }
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(40 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
				e.tick()
			}
		}
	}()
	h.t.Cleanup(func() {
		close(stop)
		<-done
	})
	return e
}

func (e *helperEngine) setLine(f func(node, spec string, at time.Time, rx uint64) string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.line = f
}

func (e *helperEngine) tick() {
	f := e.h.docker
	f.mu.Lock()
	var running []*fakeContainer
	for _, c := range f.containers {
		if strings.HasPrefix(c.name, helperPrefix) && c.state.Status == dcontainer.StateRunning {
			running = append(running, c)
		}
	}
	f.mu.Unlock()
	for _, c := range running {
		e.write(c)
	}
}

func (e *helperEngine) write(c *fakeContainer) {
	e.mu.Lock()
	e.rx += 4000
	rx, line := e.rx, e.line
	e.mu.Unlock()
	f := e.h.docker
	f.mu.Lock()
	defer f.mu.Unlock()
	f.logs[c.name] = line(c.config.Labels[container.LabelNode], c.config.Labels[container.LabelSpecHash], time.Now(), rx) + "\n"
}

// helperHarness returns a harness whose daemon runs the metrics helper (not started yet).
func helperHarness(t *testing.T, mutate func(*Config)) (*harness, *helperEngine) {
	t.Helper()
	h := newHarness(t, func(c *Config) {
		c.MetricsHelper = true
		if mutate != nil {
			mutate(c)
		}
	})
	return h, enableMetricsHelper(h)
}

// waitMetrics waits until a status carries node metrics for which cond holds and returns them.
func (h *harness) waitMetrics(msg string, cond func(*api.NodeMetricsReport) bool) api.NodeMetricsReport {
	h.t.Helper()
	var got api.NodeMetricsReport
	eventually(h.t, 5*time.Second, msg, func() bool {
		st := h.orch.lastStatus()
		if st != nil && st.Metrics != nil && st.Metrics.Helper != nil && cond(st.Metrics) {
			got = *st.Metrics
			return true
		}
		return false
	})
	return got
}

func helperIs(state, code string) func(*api.NodeMetricsReport) bool {
	return func(r *api.NodeMetricsReport) bool { return r.Helper.State == state && r.Helper.Error == code }
}

func (f *fakeDocker) helperContainers() []*fakeContainer {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*fakeContainer
	for _, c := range f.containers {
		if strings.HasPrefix(c.name, helperPrefix) {
			cp := *c
			out = append(out, &cp)
		}
	}
	return out
}

// testHelperSpec is the spec hash the daemon of h wants for its helper of image.
func testHelperSpec(h *harness, image string) string {
	return metricsSpecHash(image, []string{"node", "metrics", "serve", "--node", h.orch.nodeID, "--interval", "2s"})
}

// addHelper places a metrics helper container of node with spec on the fake engine.
func addHelper(h *harness, node, spec, image string, status dcontainer.ContainerState) *fakeContainer {
	h.t.Helper()
	labels, err := container.ManagedLabels(container.KindMetrics, container.Identity{Node: node, SpecHash: spec})
	if err != nil {
		h.t.Fatal(err)
	}
	c := h.docker.addContainer(container.Name(container.KindMetrics, node), labels, status)
	h.docker.mu.Lock()
	c.imageID = image
	c.config.Healthcheck = container.MetricsHealthcheck()
	h.docker.mu.Unlock()
	return c
}

// The daemon creates the helper with the hardened spec, reads its samples from the log and reports the
// host's network traffic from the second sample on: the default-route interfaces first and in the sums.
func TestMetricsHelperRunsAndReportsTheNetwork(t *testing.T) {
	h, e := helperHarness(t, nil)
	h.start()
	rep := h.waitMetrics("network traffic", func(r *api.NodeMetricsReport) bool {
		return r.Helper.State == api.MetricsHelperReady && r.Network != nil && r.Network.RxBytesPerSec > 0
	})
	n := rep.Network
	if len(n.Interfaces) != 2 || n.Interfaces[0].Name != "eth0" || !n.Interfaces[0].Default || n.Interfaces[1].Default ||
		n.RxBytesPerSec != n.Interfaces[0].RxBytesPerSec || n.TxBytesPerSec != n.Interfaces[0].TxBytesPerSec || n.Interfaces[1].RxBytesPerSec <= 0 {
		t.Errorf("network = %+v", n)
	}
	helpers := h.docker.helperContainers()
	if len(helpers) != 1 {
		t.Fatalf("%d helpers", len(helpers))
	}
	c := helpers[0]
	if c.name != "scantor-metrics-"+h.orch.nodeID || c.state.Status != dcontainer.StateRunning {
		t.Errorf("helper %s in %s", c.name, c.state.Status)
	}
	img := e.image
	spec := testHelperSpec(h, img)
	wantCmd := []string{"node", "metrics", "serve", "--node", h.orch.nodeID, "--interval", "2s", "--spec-hash", spec}
	if c.config.Image != img || !slices.Equal(c.config.Cmd, wantCmd) || !slices.Equal(c.config.Entrypoint, []string{container.ImageBinaryPath}) {
		t.Errorf("image %s, entrypoint %v, cmd %v", c.config.Image, c.config.Entrypoint, c.config.Cmd)
	}
	if c.config.Labels[container.LabelKind] != "metrics" || c.config.Labels[container.LabelNode] != h.orch.nodeID || c.config.Labels[container.LabelSpecHash] != spec ||
		c.config.Labels[container.LabelManaged] != "true" {
		t.Errorf("labels = %v", c.config.Labels)
	}
	if c.config.User != "65534:65534" || !slices.Equal(c.config.Env, []string{"GOMAXPROCS=1"}) || c.config.Healthcheck == nil ||
		!slices.Equal(c.config.Healthcheck.Test, container.MetricsHealthcheck().Test) {
		t.Errorf("config = %+v", c.config)
	}
	hc := c.host
	if hc.NetworkMode != "host" || !slices.Equal(hc.CapDrop, []string{"ALL"}) || len(hc.CapAdd) != 0 || hc.Privileged ||
		!slices.Equal(hc.SecurityOpt, []string{"no-new-privileges:true"}) || !hc.ReadonlyRootfs || hc.Tmpfs["/run"] == "" ||
		len(hc.Binds) != 0 || len(hc.Mounts) != 0 || len(hc.PortBindings) != 0 || hc.PidMode != "" || hc.UsernsMode != "" ||
		hc.RestartPolicy.Name != dcontainer.RestartPolicyDisabled || hc.LogConfig.Type != "local" ||
		hc.Memory != 64*envconf.MiB || hc.MemorySwap != hc.Memory || hc.PidsLimit == nil || *hc.PidsLimit != 64 {
		t.Errorf("host config = %+v", hc)
	}
	if h.docker.namedCount("create", helperPrefix) != 1 {
		t.Errorf("%d helper creates", h.docker.namedCount("create", helperPrefix))
	}
}

// Under user namespace remapping the host-network helper shares the host's user namespace.
func TestMetricsHelperSpecUnderUsernsRemap(t *testing.T) {
	want := helperSpec{image: "sha256:abc", name: "scantor-metrics-n", hash: "sha256:" + strings.Repeat("0", 64), cmd: []string{"node"}}
	opts, err := metricsHelperCreateOptions(want, "n", hostInfo{userns: true}, container.NetworkHost)
	if err != nil {
		t.Fatal(err)
	}
	if opts.HostConfig.UsernsMode != "host" || opts.Name != want.name {
		t.Errorf("options = %+v", opts.HostConfig)
	}
}

// The spec hash follows the image and the command only.
func TestMetricsSpecHash(t *testing.T) {
	a := metricsSpecHash("sha256:img1", []string{"node", "metrics", "serve", "--node", "n"})
	if !validSpecHash(a) || a != metricsSpecHash("sha256:img1", []string{"node", "metrics", "serve", "--node", "n"}) {
		t.Errorf("hash %q", a)
	}
	if a == metricsSpecHash("sha256:img2", []string{"node", "metrics", "serve", "--node", "n"}) || a == metricsSpecHash("sha256:img1", []string{"node", "metrics", "serve", "--node", "m"}) {
		t.Error("the hash ignores the image or the command")
	}
}

// A running helper of the desired spec (a restarted daemon of the same image) is adopted; one of another
// spec (a new daemon image) is replaced, and a stopped one of the desired spec is started.
func TestMetricsHelperIsAdoptedOrReplaced(t *testing.T) {
	t.Run("adopted", func(t *testing.T) {
		h, e := helperHarness(t, nil)
		c := addHelper(h, h.orch.nodeID, testHelperSpec(h, e.image), e.image, dcontainer.StateRunning)
		e.write(c)
		h.start()
		h.waitMetrics("ready", helperIs(api.MetricsHelperReady, ""))
		if h.docker.namedCount("create", helperPrefix) != 0 || h.docker.namedCount("remove", helperPrefix) != 0 || h.docker.container(c.id) == nil {
			t.Errorf("creates %d, removes %d", h.docker.namedCount("create", helperPrefix), h.docker.namedCount("remove", helperPrefix))
		}
	})
	t.Run("replaced", func(t *testing.T) {
		h, e := helperHarness(t, nil)
		old := addHelper(h, h.orch.nodeID, "sha256:"+strings.Repeat("ab", 32), "sha256:older", dcontainer.StateRunning)
		h.start()
		h.waitMetrics("ready", helperIs(api.MetricsHelperReady, ""))
		helpers := h.docker.helperContainers()
		if h.docker.container(old.id) != nil || len(helpers) != 1 || helpers[0].config.Labels[container.LabelSpecHash] != testHelperSpec(h, e.image) {
			t.Errorf("helpers after the replacement: %d", len(helpers))
		}
	})
	t.Run("started", func(t *testing.T) {
		h, e := helperHarness(t, nil)
		c := addHelper(h, h.orch.nodeID, testHelperSpec(h, e.image), e.image, dcontainer.StateExited)
		h.start()
		h.waitMetrics("ready", helperIs(api.MetricsHelperReady, ""))
		if s := h.docker.snapshot(c.id); s == nil || s.starts != 1 || h.docker.namedCount("create", helperPrefix) != 0 {
			t.Errorf("the stopped helper was not started: %+v", s)
		}
	})
}

// A helper that exits is started again at once (its die event wakes the manager); one that keeps exiting
// is started with a growing backoff and reported failed with exited in between.
func TestMetricsHelperIsStartedAgainWhenItExits(t *testing.T) {
	h, _ := helperHarness(t, nil)
	h.d.t.helperRestartBase = 300 * time.Millisecond
	h.d.t.helperRestartMax = 300 * time.Millisecond
	h.start()
	h.waitMetrics("ready", helperIs(api.MetricsHelperReady, ""))
	name := "scantor-metrics-" + h.orch.nodeID
	h.docker.exit(name, 1, false)
	eventually(t, 5*time.Second, "helper started again", func() bool {
		s := h.docker.snapshot(name)
		return s != nil && s.starts == 2 && s.state.Status == dcontainer.StateRunning
	})
	h.waitMetrics("ready again", helperIs(api.MetricsHelperReady, ""))
	if !h.logContains("metrics helper: the helper exited; starting it again") {
		t.Errorf("no log of the exit:\n%s", h.logs.String())
	}
	// From now on it exits right after every start.
	h.docker.mu.Lock()
	h.docker.onStartPrefix[helperPrefix] = func(f *fakeDocker, c *fakeContainer) { f.exit(c.name, 2, false) }
	h.docker.mu.Unlock()
	h.docker.exit(name, 1, false)
	h.waitMetrics("failed with exited", helperIs(api.MetricsHelperFailed, api.MetricsHelperErrExited))
	before := h.docker.snapshot(name).starts
	time.Sleep(time.Second)
	// One start per backoff of 300 ms at most; without it every die event would start it again at once.
	if s := h.docker.snapshot(name); s == nil || s.starts-before > 5 {
		t.Errorf("a crash loop without backoff: %d starts in a second", s.starts-before)
	}
}

// The daemon removes its helper when it stops: unlike the node resolver, it never outlives the daemon.
func TestMetricsHelperIsRemovedAtShutdown(t *testing.T) {
	h, _ := helperHarness(t, nil)
	h.start()
	h.waitMetrics("ready", helperIs(api.MetricsHelperReady, ""))
	if err := h.stop(); err != nil {
		t.Fatal(err)
	}
	if n := len(h.docker.helperContainers()); n != 0 {
		t.Errorf("%d helpers after the shutdown", n)
	}
	if !h.logContains("metrics helper removed") {
		t.Errorf("no log of the removal:\n%s", h.logs.String())
	}
}

// Unauthorized mode creates no helper, and its purge removes the helper with the workers.
func TestMetricsHelperIsPurgedInUnauthorizedMode(t *testing.T) {
	h, _ := helperHarness(t, nil)
	h.orch.config.OfflineAfterMs = 400
	h.start()
	h.waitMetrics("ready", helperIs(api.MetricsHelperReady, ""))
	h.orch.mu.Lock()
	h.orch.token = "snt_rotatedrotatedrotatedrotatedrotatedrotate"
	h.orch.mu.Unlock()
	eventually(t, 5*time.Second, "unauthorized mode", func() bool { return h.logContains("not creating containers") })
	eventually(t, 5*time.Second, "helper removed", func() bool { return len(h.docker.helperContainers()) == 0 })
	time.Sleep(300 * time.Millisecond)
	if n := len(h.docker.helperContainers()); n != 0 || h.docker.namedCount("create", helperPrefix) != 1 {
		t.Errorf("%d helpers, %d creates after the purge", n, h.docker.namedCount("create", helperPrefix))
	}
	if rep, _ := h.d.metricsReportAPI(); rep == nil || rep.Helper.State != api.MetricsHelperDisabled {
		t.Errorf("helper report = %+v", rep)
	}
}

// With SCANTOR_NODE_METRICS_HELPER=false no helper runs (a leftover is removed) and the node metrics lack
// the network; without its own image the daemon cannot run one.
func TestMetricsHelperDisabledOrWithoutImage(t *testing.T) {
	t.Run("disabled", func(t *testing.T) {
		h := newHarness(t, nil)
		img := h.withSelf()
		c := addHelper(h, h.orch.nodeID, testHelperSpec(h, img), img, dcontainer.StateRunning)
		h.start()
		rep := h.waitMetrics("disabled", helperIs(api.MetricsHelperDisabled, ""))
		if rep.Network != nil || h.docker.container(c.id) != nil || h.docker.namedCount("create", helperPrefix) != 0 {
			t.Errorf("network %+v, leftover removed: %v", rep.Network, h.docker.container(c.id) == nil)
		}
	})
	t.Run("no image", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.MetricsHelper = true })
		h.start()
		h.waitMetrics("no image", helperIs(api.MetricsHelperFailed, api.MetricsHelperErrNoImage))
		if h.docker.namedCount("create", helperPrefix) != 0 {
			t.Error("a helper was created without the daemon's image")
		}
	})
}

// A helper whose newest sample is old is stale; one that prints no parsable sample after its start grace
// is unreadable, as is one that cannot read the counters or whose newest sample is from before its start
// (the log keeps earlier runs); a fresh sample makes it ready again.
func TestMetricsHelperStaleAndUnreadable(t *testing.T) {
	h, e := helperHarness(t, nil)
	h.start()
	h.waitMetrics("ready", helperIs(api.MetricsHelperReady, ""))
	// The helper stops printing: its newest sample gets old.
	var frozen string
	var once sync.Once
	e.setLine(func(node, spec string, at time.Time, rx uint64) string {
		once.Do(func() { frozen = sampleLine(node, spec, at, rx) })
		return frozen
	})
	if rep := h.waitMetrics("stale", helperIs(api.MetricsHelperFailed, api.MetricsHelperErrStale)); rep.Network != nil {
		t.Errorf("network of a stale helper: %+v", rep.Network)
	}
	e.setLine(func(string, string, time.Time, uint64) string { return "panic: something went wrong" })
	h.waitMetrics("unreadable", helperIs(api.MetricsHelperFailed, api.MetricsHelperErrUnreadable))
	e.setLine(sampleLine)
	h.waitMetrics("ready again", helperIs(api.MetricsHelperReady, ""))
	e.setLine(func(node, spec string, at time.Time, _ uint64) string {
		b, _ := json.Marshal(hostmetrics.Sample{V: 1, Node: node, Spec: spec, At: at.UTC().Format(time.RFC3339Nano), Net: []hostmetrics.Interface{}, Error: hostmetrics.ErrCodeUnreadable})
		return string(b)
	})
	h.waitMetrics("counters unreadable", helperIs(api.MetricsHelperFailed, api.MetricsHelperErrUnreadable))
	e.setLine(sampleLine)
	h.waitMetrics("ready again", helperIs(api.MetricsHelperReady, ""))
	e.setLine(func(node, spec string, at time.Time, rx uint64) string {
		return sampleLine(node, spec, at.Add(-time.Hour), rx)
	})
	h.waitMetrics("a sample of an earlier run", helperIs(api.MetricsHelperFailed, api.MetricsHelperErrUnreadable))
	if !h.logContains("metrics helper state changed; the node metrics lack the network traffic") {
		t.Errorf("no warning:\n%s", h.logs.String())
	}
}

// A helper that cannot be created is reported, retried with a backoff, and created once the engine lets
// it.
func TestMetricsHelperCreateFailure(t *testing.T) {
	h, _ := helperHarness(t, nil)
	h.docker.createErr = func(opts client.ContainerCreateOptions) error {
		if strings.HasPrefix(opts.Name, helperPrefix) {
			return errFakeConflict
		}
		return nil
	}
	h.start()
	h.waitMetrics("create failed", helperIs(api.MetricsHelperFailed, api.MetricsHelperErrCreateFailed))
	h.docker.mu.Lock()
	h.docker.createErr = nil
	h.docker.mu.Unlock()
	h.waitMetrics("ready", helperIs(api.MetricsHelperReady, ""))
}

// The helper of another node on the same engine is never touched, and neither is a container with this
// node's helper labels but a name without the kind's prefix (LBL-5).
func TestMetricsHelperOfAnotherNodeIsNotTouched(t *testing.T) {
	h, e := helperHarness(t, nil)
	const otherNode = "11111111-2222-4333-8444-555555555555"
	foreign := addHelper(h, otherNode, "sha256:"+strings.Repeat("cd", 32), e.image, dcontainer.StateRunning)
	labels, err := container.ManagedLabels(container.KindMetrics, container.Identity{Node: h.orch.nodeID, SpecHash: "sha256:" + strings.Repeat("ef", 32)})
	if err != nil {
		t.Fatal(err)
	}
	misnamed := h.docker.addContainer("copied-"+container.Name(container.KindMetrics, h.orch.nodeID), labels, dcontainer.StateRunning)
	h.start()
	h.waitMetrics("ready", helperIs(api.MetricsHelperReady, ""))
	if err := h.stop(); err != nil {
		t.Fatal(err)
	}
	if s := h.docker.snapshot(foreign.id); s == nil || s.state.Status != dcontainer.StateRunning || s.starts != 0 {
		t.Errorf("the other node's helper was touched: %+v", s)
	}
	if s := h.docker.snapshot(misnamed.id); s == nil || s.state.Status != dcontainer.StateRunning || s.starts != 0 {
		t.Errorf("a misnamed container was touched: %+v", s)
	}
}

// Every event of this node's helper wakes the manager except the exec events of its healthcheck.
func TestMetricsEvent(t *testing.T) {
	labels, _ := container.ManagedLabels(container.KindMetrics, container.Identity{Node: "n", SpecHash: "sha256:x"})
	for action, want := range map[events.Action]bool{
		events.ActionDie: true, events.ActionStart: true, events.ActionDestroy: true, "health_status: unhealthy": true,
		events.ActionExecCreate: false, events.ActionExecStart: false, events.ActionExecDie: false,
	} {
		if got := metricsEvent(labels, action, "n"); got != want {
			t.Errorf("%s: %v", action, got)
		}
	}
	if metricsEvent(labels, events.ActionDie, "other") {
		t.Error("an event of another node's helper")
	}
	resolverLabels, _ := container.ManagedLabels(container.KindResolver, container.Identity{Node: "n", SpecHash: "sha256:x"})
	if metricsEvent(resolverLabels, events.ActionDie, "n") {
		t.Error("an event of the resolver")
	}
}
