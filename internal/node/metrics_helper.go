package node

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"github.com/moby/moby/api/pkg/stdcopy"
	dcontainer "github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/events"
	"github.com/moby/moby/client"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/container"
	"github.com/lonetis/scantor/internal/envconf"
	"github.com/lonetis/scantor/internal/hostmetrics"
)

// The metrics helper (docs/nodes.md §6.13) reads the network counters of the host network namespace,
// which the daemon's own network namespace (a bridge network) cannot see: one container
// scantor-metrics-<nodeId> of kind metrics per node, from the daemon's own image, on the host network,
// running `scantor node metrics serve` as user 65534 without any capability, port or mount. It prints one
// sample line every two seconds; the daemon reads the newest from the container's log once per pass.
//
// The metrics loop is its manager: it adopts a running helper of the desired spec (sha256 of the image
// and the command), replaces one of another spec, starts an exited one again with a backoff, removes it
// while SCANTOR_NODE_METRICS_HELPER is false and in the purge of unauthorized mode, and the session
// removes it at shutdown: unlike the node resolver, it never outlives the daemon.

// maxHelperLogBytes bounds the log read of one pass (one sample line of at most 4 KiB is expected).
const maxHelperLogBytes = 64 << 10

// helperMemory bounds the helper's memory (no swap); helperPids its processes and threads.
const (
	helperMemory = 64 * envconf.MiB
	helperPids   = 64
)

// helperState is the metrics helper's manager state; only the metrics loop uses it.
type helperState struct {
	// state and code are the reported state and error code (api.MetricsHelper*).
	state, code string
	// failures counts the failed creates and starts and the exits since the last fresh sample; retryAt is
	// when the next attempt may run.
	failures int
	retryAt  time.Time
	// sampleID, sampleAt and sample are the newest sample read (its container and time); rates is the
	// network section derived from the last two samples (nil until a second sample).
	sampleID string
	sampleAt time.Time
	sample   []hostmetrics.Interface
	rates    *api.NodeNetworkMetrics
	// warned is the key of the last warning; ignored the containers already logged as not a helper.
	warned  string
	ignored map[string]bool
}

// helperSpec is the helper the node should run.
type helperSpec struct {
	image, name, hash string
	cmd               []string
}

// helperContainer is a metrics helper container found on the engine.
type helperContainer struct {
	id, name, spec string
	status         dcontainer.ContainerState
	exitCode       int
	startedAt      time.Time
}

// metricsImageID is the image of the helper: the daemon's own image.
func (d *Daemon) metricsImageID() string {
	switch {
	case d.metricsImage != "":
		return d.metricsImage
	case d.self != nil:
		return d.self.imageID
	default:
		return ""
	}
}

func (d *Daemon) metricsNetworkMode() string {
	if d.metricsNetwork != "" {
		return d.metricsNetwork
	}
	return container.NetworkHost
}

// metricsHelperSpec returns the desired helper of image: its command without the spec hash, the hash of
// both, and the full command that names the hash (the helper prints it in every sample).
func (s *session) metricsHelperSpec(image string) helperSpec {
	base := []string{"node", "metrics", "serve", "--node", s.node.ID, "--interval", hostmetrics.DefaultInterval.String()}
	hash := metricsSpecHash(image, base)
	return helperSpec{
		image: image, name: container.Name(container.KindMetrics, s.node.ID), hash: hash,
		cmd: append(slices.Clone(base), "--spec-hash", hash),
	}
}

// metricsSpecHash is "sha256:" + the hex SHA-256 of the canonical JSON of {image, cmd}.
func metricsSpecHash(image string, cmd []string) string {
	data, _ := json.Marshal(struct {
		Image string   `json:"image"`
		Cmd   []string `json:"cmd"`
	}{image, cmd})
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// helperPass is one level-triggered pass of the helper's manager. Its Docker calls run within
// helperCallTimeout each, and the pass keeps the last state when the engine does not answer.
func (s *session) helperPass() {
	h := &s.d.mm.helper
	ctx := s.opCtx
	own, err := s.listMetricsHelpers(ctx)
	if err != nil {
		if s.stopCtx.Err() == nil {
			s.helperWarn("list", "metrics helper: cannot list the helper containers", "err", err)
		}
		return
	}
	if !s.d.cfg.MetricsHelper || s.purged.Load() {
		for _, c := range own {
			s.removeMetricsHelper(ctx, c)
		}
		s.setHelperState(api.MetricsHelperDisabled, "", nil)
		return
	}
	image := s.d.metricsImageID()
	if image == "" {
		for _, c := range own {
			s.removeMetricsHelper(ctx, c)
		}
		s.setHelperState(api.MetricsHelperFailed, api.MetricsHelperErrNoImage, nil)
		return
	}
	want := s.metricsHelperSpec(image)
	var cur *helperContainer
	for _, c := range own {
		if cur == nil && c.name == want.name && c.spec == want.hash && c.status != dcontainer.StateDead {
			cur = c
			continue
		}
		// Another spec (a new daemon image), a dead container or a leftover: the desired one replaces it.
		s.removeMetricsHelper(ctx, c)
	}
	now := s.d.now()
	switch {
	case cur != nil && (cur.status == dcontainer.StateCreated || cur.status == dcontainer.StateExited):
		s.startMetricsHelper(ctx, cur, now)
	case cur != nil:
		s.readHelperSample(ctx, cur, want, now)
	case now.Before(h.retryAt) || !s.mayCreate():
		// The backoff of the last failure, or unauthorized mode: the state stays.
	default:
		s.createMetricsHelper(ctx, want, now)
	}
}

// listMetricsHelpers lists this node's metrics helper containers. A container is one only with the
// managed labels of kind metrics, this node and the name prefix of the kind (LBL-5); a container of
// another node is never touched.
func (s *session) listMetricsHelpers(ctx context.Context) ([]*helperContainer, error) {
	h := &s.d.mm.helper
	filters := client.Filters{}
	filters.Add("label", container.LabelManaged+"=true", container.LabelKind+"="+string(container.KindMetrics), container.LabelNode+"="+s.node.ID)
	filters.Add("name", container.NamePrefix(container.KindMetrics))
	lctx, cancel := context.WithTimeout(ctx, s.d.t.helperCallTimeout)
	defer cancel()
	res, err := s.d.docker.ContainerList(lctx, client.ContainerListOptions{All: true, Filters: filters})
	if err != nil {
		return nil, fmt.Errorf("list metrics helper containers: %w", err)
	}
	var out []*helperContainer
	for _, item := range res.Items {
		name := ""
		if len(item.Names) > 0 {
			name = strings.TrimPrefix(item.Names[0], "/")
		}
		if !container.IsManaged(container.KindMetrics, name, item.Labels) || item.Labels[container.LabelNode] != s.node.ID {
			if !h.ignored[item.ID] {
				h.ignored[item.ID] = true
				s.log.Warn("metrics helper: ignoring a container that is not a metrics helper of this node", "container", shortID(item.ID), "name", name)
			}
			continue
		}
		c, err := s.inspectMetricsHelper(ctx, item.ID)
		if err != nil {
			if container.IsNotFound(err) {
				continue
			}
			return nil, err
		}
		out = append(out, c)
	}
	slices.SortFunc(out, func(a, b *helperContainer) int { return strings.Compare(a.name, b.name) })
	return out, nil
}

func (s *session) inspectMetricsHelper(ctx context.Context, id string) (*helperContainer, error) {
	ictx, cancel := context.WithTimeout(ctx, s.d.t.helperCallTimeout)
	defer cancel()
	res, err := s.d.docker.ContainerInspect(ictx, id, client.ContainerInspectOptions{})
	if err != nil {
		return nil, err
	}
	ctr := res.Container
	c := &helperContainer{id: ctr.ID, name: trimSlash(ctr.Name)}
	if ctr.Config != nil {
		c.spec = ctr.Config.Labels[container.LabelSpecHash]
	}
	if st := ctr.State; st != nil {
		c.status, c.exitCode = st.Status, st.ExitCode
		if t, err := time.Parse(time.RFC3339Nano, st.StartedAt); err == nil {
			c.startedAt = t
		}
	}
	return c, nil
}

// createMetricsHelper creates and starts the desired helper.
func (s *session) createMetricsHelper(ctx context.Context, want helperSpec, now time.Time) {
	opts, err := metricsHelperCreateOptions(want, s.node.ID, s.d.host, s.d.metricsNetworkMode())
	if err != nil {
		s.helperBackoff(now)
		s.helperFailed(now, api.MetricsHelperErrCreateFailed, "metrics helper: cannot create the helper container", err)
		return
	}
	cctx, cancel := context.WithTimeout(ctx, s.d.t.helperCallTimeout)
	defer cancel()
	res, err := s.d.docker.ContainerCreate(cctx, opts)
	if err != nil {
		if s.stopCtx.Err() == nil {
			s.helperBackoff(now)
			s.helperFailed(now, api.MetricsHelperErrCreateFailed, "metrics helper: cannot create the helper container", err)
		}
		return
	}
	if _, err := s.d.docker.ContainerStart(cctx, res.ID, client.ContainerStartOptions{}); err != nil {
		rmCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.d.t.helperCallTimeout)
		defer cancel()
		_, _ = s.d.docker.ContainerRemove(rmCtx, res.ID, client.ContainerRemoveOptions{Force: true})
		if s.stopCtx.Err() == nil {
			s.helperBackoff(now)
			s.helperFailed(now, api.MetricsHelperErrStartFailed, "metrics helper: cannot start the helper container", err)
		}
		return
	}
	s.log.Info("metrics helper created", "container", want.name)
	s.setHelperState(api.MetricsHelperStarting, "", nil)
}

// startMetricsHelper starts a helper that exited (or was created and never started), after the backoff
// of the failures before: an exit counts as a failure, so a helper that keeps exiting is started less and
// less often, and reported failed with exited in between.
func (s *session) startMetricsHelper(ctx context.Context, c *helperContainer, now time.Time) {
	h := &s.d.mm.helper
	exited := c.status == dcontainer.StateExited
	if now.Before(h.retryAt) || !s.mayCreate() {
		if exited {
			s.setHelperState(api.MetricsHelperFailed, api.MetricsHelperErrExited, nil)
		}
		return
	}
	if exited {
		s.helperBackoff(now)
		s.log.Warn("metrics helper: the helper exited; starting it again", "container", c.name, "exitCode", c.exitCode, "failures", h.failures)
	}
	sctx, cancel := context.WithTimeout(ctx, s.d.t.helperCallTimeout)
	defer cancel()
	if _, err := s.d.docker.ContainerStart(sctx, c.id, client.ContainerStartOptions{}); err != nil {
		if s.stopCtx.Err() == nil {
			if !exited { // the exit counted already
				s.helperBackoff(now)
			}
			s.helperFailed(now, api.MetricsHelperErrStartFailed, "metrics helper: cannot start the helper container", err)
		}
		return
	}
	s.setHelperState(api.MetricsHelperStarting, "", nil)
}

// helperBackoff counts a failure (a failed create or start, an exit): the next attempt waits for
// helperRestartBase × 2^(failures−1), at most helperRestartMax.
func (s *session) helperBackoff(now time.Time) {
	h := &s.d.mm.helper
	h.failures++
	h.retryAt = now.Add(expBackoff(s.d.t.helperRestartBase, s.d.t.helperRestartMax, h.failures))
}

// helperFailed reports a failed create or start whose failure helperBackoff counted.
func (s *session) helperFailed(now time.Time, code, msg string, err error) {
	s.helperWarn(code+err.Error(), msg, "err", err, "retryIn", s.d.mm.helper.retryAt.Sub(now))
	s.setHelperState(api.MetricsHelperFailed, code, nil)
}

// readHelperSample reads the newest sample of a running helper. A fresh one makes the helper ready and,
// with the sample before it from the same container, gives the network rates. Without a sample the helper
// is starting within helperStartGrace of its start and unreadable after it; an old one is stale.
func (s *session) readHelperSample(ctx context.Context, c *helperContainer, want helperSpec, now time.Time) {
	h := &s.d.mm.helper
	line, err := s.newestHelperLine(ctx, c.id)
	var sample hostmetrics.Sample
	var at time.Time
	if err == nil {
		sample, at, err = hostmetrics.ParseSample(line, s.node.ID, want.hash)
	}
	if err == nil && at.Before(c.startedAt) {
		// The log keeps the lines of earlier runs of the container: this run has printed nothing yet.
		err = errors.New("no sample since the helper started")
	}
	switch {
	case err != nil && now.Sub(c.startedAt) < s.d.t.helperStartGrace:
		s.setHelperState(api.MetricsHelperStarting, "", nil)
		return
	case err != nil:
		s.setHelperState(api.MetricsHelperFailed, api.MetricsHelperErrUnreadable, err)
		return
	case sample.Error != "":
		s.setHelperState(api.MetricsHelperFailed, api.MetricsHelperErrUnreadable, fmt.Errorf("the helper cannot read the interface counters (%s)", sample.Error))
		return
	case now.Sub(at) >= s.d.t.helperStale:
		s.setHelperState(api.MetricsHelperFailed, api.MetricsHelperErrStale, fmt.Errorf("the newest sample is %s old", now.Sub(at).Round(time.Second)))
		return
	}
	h.failures, h.retryAt = 0, time.Time{}
	switch {
	case c.id != h.sampleID:
		h.rates = nil
	case at.After(h.sampleAt):
		h.rates = networkSection(hostmetrics.NetworkRates(h.sample, sample.Net, at.Sub(h.sampleAt)), hostmetrics.HasDefaultRoute(sample.Net))
	}
	if c.id != h.sampleID || at.After(h.sampleAt) {
		h.sampleID, h.sampleAt, h.sample = c.id, at, sample.Net
	}
	s.setHelperState(api.MetricsHelperReady, "", nil)
}

// newestHelperLine returns the last line the helper printed on stdout.
func (s *session) newestHelperLine(ctx context.Context, id string) (string, error) {
	lctx, cancel := context.WithTimeout(ctx, s.d.t.helperCallTimeout)
	defer cancel()
	rc, err := s.d.docker.ContainerLogs(lctx, id, client.ContainerLogsOptions{ShowStdout: true, Tail: "1"})
	if err != nil {
		return "", fmt.Errorf("read the helper's log: %w", err)
	}
	defer rc.Close()
	var out bytes.Buffer
	if _, err := stdcopy.StdCopy(&out, io.Discard, io.LimitReader(rc, maxHelperLogBytes)); err != nil {
		return "", fmt.Errorf("read the helper's log: %w", err)
	}
	line := lastLine(out.String())
	if line == "" {
		return "", errors.New("the helper printed no sample yet")
	}
	return line, nil
}

// networkSection turns interface rates into the report's network section; anyDefault tells whether the
// sample has a default-route interface (hostmetrics.TotalRates).
func networkSection(rates []hostmetrics.InterfaceRate, anyDefault bool) *api.NodeNetworkMetrics {
	rx, tx := hostmetrics.TotalRates(rates, anyDefault)
	n := &api.NodeNetworkMetrics{RxBytesPerSec: rate(rx), TxBytesPerSec: rate(tx), Interfaces: make([]api.NodeNetworkInterface, 0, len(rates))}
	for _, r := range rates {
		n.Interfaces = append(n.Interfaces, api.NodeNetworkInterface{
			Name: r.Name, Default: r.Default, RxBytesPerSec: rate(r.RxBytesPerSec), TxBytesPerSec: rate(r.TxBytesPerSec),
		})
	}
	return n
}

// setHelperState records the helper's state; a change is logged (a failure as a warning with the cause
// and a hint). Every state but ready forgets the samples, so the rates start afresh.
func (s *session) setHelperState(state, code string, cause error) {
	h := &s.d.mm.helper
	if state != api.MetricsHelperReady {
		h.sampleID, h.sampleAt, h.sample, h.rates = "", time.Time{}, nil, nil
	}
	if h.state == state && h.code == code {
		return
	}
	h.state, h.code = state, code
	args := []any{"state", state}
	if code == "" {
		if state == api.MetricsHelperReady {
			h.warned = ""
		}
		s.log.Info("metrics helper state changed", args...)
		return
	}
	args = append(args, "error", code)
	if cause != nil {
		args = append(args, "err", cause)
	}
	if hint := s.helperHint(code); hint != "" {
		args = append(args, "hint", hint)
	}
	s.log.Warn("metrics helper state changed; the node metrics lack the network traffic", args...)
}

func (s *session) helperHint(code string) string {
	name := container.Name(container.KindMetrics, s.node.ID)
	switch code {
	case api.MetricsHelperErrNoImage:
		return "the daemon does not know its own container image (self-inspection failed); run it as a container of this Docker engine"
	case api.MetricsHelperErrExited:
		return "the helper keeps exiting; see docker logs " + name
	case api.MetricsHelperErrStale, api.MetricsHelperErrUnreadable:
		return "see the health log of " + name + " (docker inspect)"
	}
	return ""
}

// helperWarn logs a warning once per key until another key is warned about; a repeat is a debug line.
func (s *session) helperWarn(key, msg string, args ...any) {
	h := &s.d.mm.helper
	if h.warned == key {
		s.log.Debug(msg, args...)
		return
	}
	h.warned = key
	s.log.Warn(msg, args...)
}

// removeMetricsHelper removes a helper container (it holds no state, so it is killed at once).
func (s *session) removeMetricsHelper(ctx context.Context, c *helperContainer) {
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.d.t.helperCallTimeout)
	defer cancel()
	if _, err := s.d.docker.ContainerRemove(rctx, c.id, client.ContainerRemoveOptions{Force: true}); err != nil && !container.IsNotFound(err) {
		s.log.Warn("metrics helper: cannot remove a helper container", "container", c.name, "err", err)
		return
	}
	s.log.Info("metrics helper removed", "container", c.name)
}

// removeMetricsHelpers removes this node's helpers when the daemon stops (session.shutdown): the helper
// never outlives the daemon.
func (s *session) removeMetricsHelpers() {
	ctx, cancel := context.WithTimeout(context.Background(), s.d.t.helperCallTimeout)
	defer cancel()
	own, err := s.listMetricsHelpers(ctx)
	if err != nil {
		s.log.Warn("metrics helper: cannot remove the helper at shutdown", "err", err)
		return
	}
	for _, c := range own {
		s.removeMetricsHelper(ctx, c)
	}
}

// metricsEvent reports whether a container event concerns this node's metrics helper. Every one of them
// wakes the manager (an exit restarts the helper at once) except the exec events of its healthcheck.
func metricsEvent(attrs map[string]string, action events.Action, nodeID string) bool {
	return attrs[container.LabelKind] == string(container.KindMetrics) && attrs[container.LabelNode] == nodeID &&
		!strings.HasPrefix(string(action), "exec_")
}

// metricsHelperCreateOptions is the container spec of the metrics helper (docs/nodes.md §6.13): the
// daemon's own image, host network (the namespace whose counters it reads), user 65534 without any
// capability, no new privileges, a read-only root file system with a tmpfs for its state file, no mount
// and no port, small memory and pids limits, one thread of Go, the local log driver whatever the engine's
// default (the daemon reads the samples from the log) and no restart policy: the manager restarts it.
func metricsHelperCreateOptions(want helperSpec, nodeID string, host hostInfo, networkMode string) (client.ContainerCreateOptions, error) {
	labels, err := container.ManagedLabels(container.KindMetrics, container.Identity{Node: nodeID, SpecHash: want.hash})
	if err != nil {
		return client.ContainerCreateOptions{}, err
	}
	memory := helperMemory
	pids := int64(helperPids)
	stop := 2
	hc := &dcontainer.HostConfig{
		NetworkMode:    dcontainer.NetworkMode(networkMode),
		CapDrop:        []string{"ALL"},
		SecurityOpt:    []string{"no-new-privileges:true"},
		ReadonlyRootfs: true,
		Tmpfs:          map[string]string{"/run": "size=1m,mode=1777"},
		RestartPolicy:  dcontainer.RestartPolicy{Name: dcontainer.RestartPolicyDisabled},
		LogConfig:      dcontainer.LogConfig{Type: "local", Config: map[string]string{"max-size": "1m", "max-file": "2", "compress": "false"}},
		Resources:      dcontainer.Resources{Memory: memory, MemorySwap: memory, PidsLimit: &pids},
	}
	if host.userns {
		// User namespace remapping refuses host-network containers that do not share the host's user
		// namespace.
		hc.UsernsMode = "host"
	}
	return client.ContainerCreateOptions{
		Name: want.name,
		Config: &dcontainer.Config{
			Image:       want.image,
			Entrypoint:  []string{container.ImageBinaryPath},
			Cmd:         slices.Clone(want.cmd),
			User:        "65534:65534",
			Env:         []string{"GOMAXPROCS=1"},
			Labels:      labels,
			StopTimeout: &stop,
			Healthcheck: container.MetricsHealthcheck(),
		},
		HostConfig: hc,
	}, nil
}
