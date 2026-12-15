//go:build integration

package node

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	dcontainer "github.com/moby/moby/api/types/container"
	"github.com/moby/moby/client"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/container"
	"github.com/lonetis/scantor/internal/hostmetrics"
)

// TestMetricsHelperReadsTheHostNetwork runs the real metrics helper (the scantor binary in a test image)
// for a daemon on the real engine: the hardened host-network container passes its healthcheck, the daemon
// reports the traffic of the host network namespace from its samples, and the daemon removes it when it
// stops.
func TestMetricsHelperReadsTheHostNetwork(t *testing.T) {
	docker := integrationClient(t)
	ctx := t.Context()
	_, arch, err := container.DaemonPlatform(ctx, docker)
	if err != nil {
		t.Fatal(err)
	}
	tag := *namePrefix + "metrics:" + uuid.NewString()[:8]
	buildImage(t, docker, tag, "FROM "+integrationBase+"\nCOPY scantor /usr/local/bin/scantor\n", map[string][]byte{"scantor": buildLinuxBinary(t, arch)})
	img, err := docker.ImageInspect(ctx, tag)
	if err != nil {
		t.Fatal(err)
	}
	network := *namePrefix + "workers-" + uuid.NewString()[:8]
	orch := newFakeOrchestrator(t, testToken)
	orch.nodeID = uuid.NewString()
	t.Cleanup(func() {
		bg := context.Background()
		filters := client.Filters{}
		filters.Add("label", container.LabelNode+"="+orch.nodeID)
		if res, err := docker.ContainerList(bg, client.ContainerListOptions{All: true, Filters: filters}); err == nil {
			for _, c := range res.Items {
				_, _ = docker.ContainerRemove(bg, c.ID, client.ContainerRemoveOptions{Force: true})
			}
		}
		_, _ = docker.NetworkRemove(bg, network, client.NetworkRemoveOptions{})
	})
	daemon := startIntegrationDaemonWith(t, docker, orch, network, func(c *Config) { c.MetricsHelper = true }, func(d *Daemon) {
		d.metricsImage = img.ID
		real := defaultTimings()
		d.t.helperStartGrace, d.t.helperStale = real.helperStartGrace, real.helperStale
	})

	var rep api.NodeMetricsReport
	eventually(t, 90*time.Second, "the host's network traffic", func() bool {
		st := orch.lastStatus()
		if st != nil && st.Metrics != nil && st.Metrics.Network != nil {
			rep = *st.Metrics
			return true
		}
		return false
	})
	if rep.Helper == nil || rep.Helper.State != api.MetricsHelperReady || rep.Memory == nil || rep.Memory.TotalBytes <= 0 || rep.Disk == nil || rep.Disk.TotalBytes <= 0 {
		t.Errorf("metrics = %+v", rep)
	}
	for _, i := range rep.Network.Interfaces {
		if !hostmetrics.ValidInterfaceName(i.Name) || hostmetrics.Excluded(i.Name) {
			t.Errorf("interface %q reported", i.Name)
		}
	}
	name := container.Name(container.KindMetrics, orch.nodeID)
	var ctr dcontainer.InspectResponse
	eventually(t, 60*time.Second, "the helper is healthy", func() bool {
		res, err := docker.ContainerInspect(ctx, name, client.ContainerInspectOptions{})
		if err != nil {
			return false
		}
		ctr = res.Container
		return ctr.State != nil && ctr.State.Health != nil && ctr.State.Health.Status == dcontainer.Healthy
	})
	hc := ctr.HostConfig
	if string(hc.NetworkMode) != "host" || ctr.Config.User != "65534:65534" || !slices.Equal(hc.CapDrop, []string{"ALL"}) || len(hc.CapAdd) != 0 ||
		!hc.ReadonlyRootfs || len(ctr.Mounts) != 0 || len(hc.PortBindings) != 0 || hc.Privileged {
		t.Errorf("helper container: network %q, user %q, host config %+v, mounts %v", hc.NetworkMode, ctr.Config.User, hc, ctr.Mounts)
	}

	daemon.stop(t)
	if _, err := docker.ContainerInspect(ctx, name, client.ContainerInspectOptions{}); !container.IsNotFound(err) {
		t.Errorf("the helper outlived the daemon: %v", err)
	}
}
