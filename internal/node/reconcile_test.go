package node

import (
	"strings"
	"testing"
	"time"

	dcontainer "github.com/moby/moby/api/types/container"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/container"
)

func workerLabels(t *testing.T, workerID, nodeID, specHash string) map[string]string {
	t.Helper()
	labels, err := container.ManagedLabels(container.KindWorker, container.Identity{Worker: workerID, Scan: testScanID, User: testUserID, Node: nodeID, SpecHash: specHash})
	if err != nil {
		t.Fatal(err)
	}
	return labels
}

// LBL-5: a container is a worker only with the managed labels the daemon sets AND the name
// scantor-w-<scantor.worker>.
func TestClassifyWorker(t *testing.T) {
	good := workerLabels(t, testWorker1, testNodeID, "sha256:aa")
	hostile := map[string]string{}
	for k, v := range good {
		hostile[k] = v
	}
	hostile["com.docker.compose.project"] = "scantor"
	cases := []struct {
		name   string
		cname  string
		labels map[string]string
		ok     bool
	}{
		{"worker", "scantor-w-" + testWorker1, good, true},
		{"docker name with slash", "/scantor-w-" + testWorker1, good, true},
		{"copied labels, foreign name", "evil-" + testWorker1, good, false},
		{"copied labels, another worker's name", "scantor-w-" + testWorker2, good, false},
		{"name prefix only", "scantor-w-", good, false},
		{"image labels claiming another project", "scantor-w-" + testWorker1, hostile, false},
		{"no labels", "scantor-w-" + testWorker1, nil, false},
		{"helper kind", "scantor-w-" + testWorker1, map[string]string{"scantor.managed": "true", "scantor.kind": "helper"}, false},
	}
	for _, tc := range cases {
		w, reason := classifyWorker("id", tc.cname, tc.labels)
		if (reason == "") != tc.ok {
			t.Errorf("%s: reason %q, want ok=%v", tc.name, reason, tc.ok)
		}
		if tc.ok && (w.workerID != testWorker1 || w.nodeID != testNodeID || w.specHash != "sha256:aa") {
			t.Errorf("%s: %+v", tc.name, w)
		}
	}
}

// SB-6: a worker container of this node that is not in the desired set is stopped and removed with its
// anonymous volumes; foreign containers stay untouched.
func TestUnassignedWorkersAreRemoved(t *testing.T) {
	h := newHarness(t, nil)
	stale := h.docker.addContainer(workerName(testWorker2), workerLabels(t, testWorker2, h.orch.nodeID, "sha256:aa"), dcontainer.StateExited)
	foreign := h.docker.addContainer("postgres", map[string]string{"scantor.managed": "true"}, dcontainer.StateRunning)
	h.start()
	h.orch.setDesired(testAssignment(testWorker1))
	h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	h.waitWorkerState(testWorker2, api.NodeWorkerRemoved)
	if h.docker.container(stale.id) != nil || h.docker.callCount("remove "+stale.id+" force=true v=true") != 1 {
		t.Errorf("the unassigned container was not removed with its volumes: %v", h.docker.calls)
	}
	if h.docker.container(foreign.id) == nil {
		t.Error("a foreign container was removed")
	}
}

// A corrected assignment is tried at once, even when spec hash and image did not change.
func TestCorrectedAssignmentIsRetried(t *testing.T) {
	h := newHarness(t, nil)
	h.start()
	a := testAssignment(testWorker1)
	a.Env["SCANTOR_WORKER_TOKEN"] = "swt_" + testWorker2 + ".mac"
	h.orch.setDesired(a)
	st := h.waitWorkerState(testWorker1, api.NodeWorkerError)
	if st.Error == nil || !strings.Contains(st.Error.Message, "SCANTOR_WORKER_TOKEN") {
		t.Fatalf("error = %+v", st.Error)
	}
	h.orch.setDesired(testAssignment(testWorker1))
	h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
}

func TestForeignNameConflictIsNeverRemoved(t *testing.T) {
	h := newHarness(t, nil)
	foreign := h.docker.addContainer(workerName(testWorker1), map[string]string{"app": "other"}, dcontainer.StateRunning)
	h.start()
	h.orch.setDesired(testAssignment(testWorker1))
	st := h.waitWorkerState(testWorker1, api.NodeWorkerError)
	if st.Error == nil || st.Error.Code != api.NodeWorkerCreateFailed || !strings.Contains(st.Error.Message, "foreign") {
		t.Errorf("error = %+v", st.Error)
	}
	h.orch.setDesired()
	time.Sleep(300 * time.Millisecond)
	if h.docker.container(foreign.id) == nil || h.docker.workloadCount("stop") != 0 || h.docker.workloadCount("remove") != 0 {
		t.Error("a foreign container was touched")
	}
}

func TestSpecHashChangeRecreates(t *testing.T) {
	h := newHarness(t, nil)
	h.start()
	a := testAssignment(testWorker1)
	h.orch.setDesired(a)
	h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	first := h.docker.container(workerName(testWorker1)).id
	a.SpecHash = "sha256:ffff"
	h.orch.setDesired(a)
	eventually(t, 5*time.Second, "recreated", func() bool {
		c := h.docker.container(workerName(testWorker1))
		return c != nil && c.id != first && c.state.Status == dcontainer.StateRunning
	})
	if c := h.docker.container(workerName(testWorker1)); c.config.Labels[container.LabelSpecHash] != "sha256:ffff" {
		t.Errorf("spec hash label = %q", c.config.Labels[container.LabelSpecHash])
	}
}

func TestRemovalStopsWithGraceAndReportsRemoved(t *testing.T) {
	h := newHarness(t, nil)
	h.start()
	h.orch.setDesired(testAssignment(testWorker1))
	h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	c := h.docker.container(workerName(testWorker1))
	h.orch.setDesired()
	h.waitWorkerState(testWorker1, api.NodeWorkerRemoved)
	if len(c.stopArgs) != 1 || c.stopArgs[0] != 35 {
		t.Errorf("stop timeouts = %v, want [35] (drainGraceMs/1000 + 5)", c.stopArgs)
	}
	if h.docker.callCount("remove "+c.id+" force=true v=true") != 1 {
		t.Errorf("calls = %v", h.docker.calls)
	}
	// Removed workers are reported three times, then dropped.
	eventually(t, 5*time.Second, "removed entry dropped", func() bool {
		st := h.orch.lastStatus()
		return st != nil && len(st.Workers) == 0
	})
	h.orch.mu.Lock()
	removedReports := 0
	for _, st := range h.orch.statuses {
		for _, w := range st.Workers {
			if w.State == api.NodeWorkerRemoved {
				removedReports++
			}
		}
	}
	h.orch.mu.Unlock()
	if removedReports != 3 {
		t.Errorf("removed was reported %d times, want 3", removedReports)
	}
}

func TestAdoptionKeepsRunningContainerAndReissuesLimits(t *testing.T) {
	h := newHarness(t, nil)
	a := testAssignment(testWorker1)
	labels, _ := container.ManagedLabels(container.KindWorker, container.Identity{Worker: testWorker1, Scan: testScanID, User: testUserID, Node: h.orch.nodeID, SpecHash: a.SpecHash})
	c := h.docker.addContainer(workerName(testWorker1), labels, dcontainer.StateRunning)
	c.host.Memory, c.host.NanoCPUs = a.Resources.MemoryBytes, a.Resources.NanoCPUs
	h.orch.setDesired(a)
	h.start()
	st := h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	eventually(t, 5*time.Second, "applied known after adoption", func() bool {
		w := h.orch.workerStatus(testWorker1)
		return w != nil && w.Applied != nil
	})
	if c.updates != 1 {
		t.Errorf("updates after adoption = %d, want exactly 1", c.updates)
	}
	if h.docker.workloadCount("create") != 0 || h.docker.workloadCount("stop") != 0 || c.starts != 0 {
		t.Error("an adopted running container must keep running untouched")
	}
	if st.ContainerID != shortID(c.id) {
		t.Errorf("containerId = %q", st.ContainerID)
	}
}

func TestAdoptedContainersAreOnlyTrackedBeforeTheFirstAssignments(t *testing.T) {
	h := newHarness(t, nil)
	labels, _ := container.ManagedLabels(container.KindWorker, container.Identity{Worker: testWorker1, Scan: testScanID, User: testUserID, Node: h.orch.nodeID, SpecHash: "sha256:aa"})
	c := h.docker.addContainer(workerName(testWorker1), labels, dcontainer.StateRunning)
	h.orch.fail("assignments", fakeFailure{status: 503, code: "unavailable"})
	h.start()
	st := h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	if st.ContainerID != shortID(c.id) {
		t.Errorf("tracked entry = %+v", st)
	}
	time.Sleep(300 * time.Millisecond)
	if h.docker.container(c.id) == nil || h.docker.workloadCount("stop") != 0 {
		t.Fatal("a container was removed before the first assignments response")
	}
	// The first desired set does not list it: now it is removed.
	h.orch.clearFailures()
	h.waitWorkerState(testWorker1, api.NodeWorkerRemoved)
	if h.docker.container(c.id) != nil {
		t.Error("an undesired adopted container was not removed")
	}
}

func TestForeignContainersAreIgnored(t *testing.T) {
	h := newHarness(t, nil)
	// LBL-5: copied labels but a foreign name, and a worker name with another node's label.
	copied, _ := container.ManagedLabels(container.KindWorker, container.Identity{Worker: testWorker1, Scan: testScanID, User: testUserID, Node: h.orch.nodeID, SpecHash: "sha256:aa"})
	evil := h.docker.addContainer("evil-scantor-w-x", copied, dcontainer.StateRunning)
	otherNode, _ := container.ManagedLabels(container.KindWorker, container.Identity{Worker: testWorker2, Scan: testScanID, User: testUserID, Node: "11111111-2222-4333-8444-555555555555", SpecHash: "sha256:aa"})
	other := h.docker.addContainer(workerName(testWorker2), otherNode, dcontainer.StateRunning)
	h.start()
	h.orch.setDesired()
	eventually(t, 5*time.Second, "a status after the first desired set", func() bool { return h.orch.statusCount() > 2 })
	time.Sleep(200 * time.Millisecond)
	if h.docker.container(evil.id) == nil || h.docker.container(other.id) == nil || h.docker.workloadCount("stop") != 0 || h.docker.workloadCount("remove") != 0 {
		t.Error("a container that is not a worker of this node was touched")
	}
	if st := h.orch.lastStatus(); len(st.Workers) != 0 {
		t.Errorf("foreign containers were reported: %+v", st.Workers)
	}
	if !h.logContains("ignoring a container that is not a worker of this node") {
		t.Error("ignored containers are not logged")
	}
}

// R32: under strict enforcement with a required revision a worker is created only once the opt-out table
// covers the worker bridge. The create waits at most resolverSettle, then fails with createFailed
// (optOutNotApplied) and is retried; it proceeds at once when the table is applied.
func TestStrictOptOutDelaysWorkerCreation(t *testing.T) {
	h, sim := newOptOutHarness(t, nil)
	h.d.t.resolverSettle = 300 * time.Millisecond
	sim.nft.set(false, "Error: Could not process rule: Operation not supported")
	h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
	h.start()
	h.orch.setDesired(testAssignment(testWorker1))
	st := h.waitWorkerState(testWorker1, api.NodeWorkerError)
	if st.Error == nil || st.Error.Code != api.NodeWorkerCreateFailed || !strings.Contains(st.Error.Message, optOutNotApplied) {
		t.Fatalf("error = %+v", st.Error)
	}
	if h.docker.callCount("create "+workerName(testWorker1)) != 0 {
		t.Fatal("a worker was created before the opt-out table was applied")
	}
	sim.nft.set(false, "")
	h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	if !strings.Contains(sim.nft.current(), "192.0.2.0-192.0.2.255") {
		t.Error("the worker runs without the table")
	}

	// A running worker keeps running when the table fails later.
	sim.nft.set(true, "")
	h.orch.setOptOut(optOutDesc(8, testOptOutSHA2, revPtr(8), api.OptOutEnforcementStrict), testOptOutList(8, testOptOutSHA2))
	h.waitOptOut("failed", reportIs(api.OptOutFailed, revPtr(7), api.OptOutErrNoNft))
	time.Sleep(200 * time.Millisecond)
	if w := h.orch.workerStatus(testWorker1); w == nil || w.State != api.NodeWorkerRunning || h.docker.workloadCount("stop") != 0 {
		t.Errorf("worker = %+v after the table failed", w)
	}
}

// R32: a restart is a start too. After a host reboot or a restart of a rootless dockerd the table is gone
// and the new daemon process has not applied it yet, while the exited (or only created) worker containers
// are still assigned: under strict enforcement they are not started until the table covers the bridge.
func TestStrictOptOutDelaysRestarts(t *testing.T) {
	for _, state := range []dcontainer.ContainerState{dcontainer.StateExited, dcontainer.StateCreated} {
		t.Run(string(state), func(t *testing.T) {
			h, sim := newOptOutHarness(t, nil)
			h.d.t.resolverSettle = 300 * time.Millisecond
			sim.nft.set(false, "Error: Could not process rule: Operation not supported")
			a := testAssignment(testWorker1)
			c := h.docker.addContainer(workerName(testWorker1), workerLabels(t, testWorker1, h.orch.nodeID, a.SpecHash), state)
			h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
			h.orch.setDesired(a)
			h.start()
			st := h.waitWorkerState(testWorker1, api.NodeWorkerError)
			if st.Error == nil || st.Error.Code != api.NodeWorkerCreateFailed || !strings.Contains(st.Error.Message, optOutNotApplied) {
				t.Fatalf("error = %+v", st.Error)
			}
			if got := h.docker.snapshot(c.id); got == nil || got.starts != 0 {
				t.Fatal("the worker container was started before the opt-out table was applied")
			}
			sim.nft.set(false, "")
			h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
			if got := h.docker.snapshot(c.id); got == nil || got.starts != 1 || h.docker.workloadCount("create") != 0 {
				t.Errorf("the existing container was not started in place: %+v", got)
			}
			if !strings.Contains(sim.nft.current(), "192.0.2.0-192.0.2.255") {
				t.Error("the worker runs without the table")
			}
		})
	}
}

// A reconnect of the Docker event stream (a restarted dockerd; a rootless one has a new network namespace
// without the table) voids the coverage of the last apply: under strict enforcement a crashed worker is
// restarted only once the table is applied again.
func TestStrictOptOutCoverageEndsWithTheEventStream(t *testing.T) {
	h, sim := newOptOutHarness(t, nil)
	h.d.t.resolverSettle = 300 * time.Millisecond
	h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
	h.start()
	h.orch.setDesired(testAssignment(testWorker1))
	h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	c := h.docker.container(workerName(testWorker1))
	eventually(t, 5*time.Second, "an event stream", func() bool {
		h.docker.mu.Lock()
		defer h.docker.mu.Unlock()
		return len(h.docker.subs) > 0
	})

	sim.nft.set(false, "Error: Could not process rule: Operation not supported")
	h.docker.endEvents()
	h.waitOptOut("failed after the reconnect", reportIs(api.OptOutFailed, revPtr(7), api.OptOutErrNftFailed))
	if h.d.optOutCovered.Load() != nil {
		t.Fatal("the coverage outlived the reconnect")
	}
	starts := h.docker.snapshot(c.id).starts
	h.docker.exit(workerName(testWorker1), 1, false)
	st := h.waitWorkerState(testWorker1, api.NodeWorkerError)
	if st.Error == nil || !strings.Contains(st.Error.Message, optOutNotApplied) {
		t.Fatalf("error = %+v", st.Error)
	}
	if got := h.docker.snapshot(c.id).starts; got != starts {
		t.Fatal("the worker was restarted without the table")
	}

	sim.nft.set(false, "")
	h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
	if got := h.docker.snapshot(c.id).starts; got != starts+1 {
		t.Errorf("starts = %d, want %d", got, starts+1)
	}
}

// A start that failed with optOutNotApplied is retried at once when the gate opens without a new table
// (the descriptor switches to bestEffort, or its required revision goes away), not after its failure
// backoff.
func TestStrictOptOutRelaxationWakesBlockedStarts(t *testing.T) {
	for name, relaxed := range map[string]*api.NodeOptOutDescriptor{
		"bestEffort":           optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementBestEffort),
		"no required revision": optOutDesc(7, testOptOutSHA, nil, api.OptOutEnforcementStrict),
	} {
		t.Run(name, func(t *testing.T) {
			h, sim := newOptOutHarness(t, nil)
			h.d.t.resolverSettle = 300 * time.Millisecond
			// A backoff far longer than the test waits: only the wake can start the worker in time.
			h.d.t.failureBase = time.Minute
			h.d.t.failureMax = time.Minute
			sim.nft.set(false, "Error: Could not process rule: Operation not supported")
			h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
			h.start()
			h.orch.setDesired(testAssignment(testWorker1))
			st := h.waitWorkerState(testWorker1, api.NodeWorkerError)
			if st.Error == nil || !strings.Contains(st.Error.Message, optOutNotApplied) {
				t.Fatalf("error = %+v", st.Error)
			}
			h.orch.setOptOut(relaxed, nil)
			h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
		})
	}
}

// Without strict enforcement, or without a required revision (no address is opted out), workers are
// created whatever the table's state.
func TestOptOutDoesNotDelayWorkersOtherwise(t *testing.T) {
	for name, desc := range map[string]*api.NodeOptOutDescriptor{
		"bestEffort":           optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementBestEffort),
		"no required revision": optOutDesc(7, testOptOutSHA, nil, api.OptOutEnforcementStrict),
	} {
		t.Run(name, func(t *testing.T) {
			h, sim := newOptOutHarness(t, nil)
			sim.nft.set(true, "")
			h.orch.setOptOut(desc, testOptOutList(7, testOptOutSHA))
			h.start()
			h.waitOptOut("failed", reportIs(api.OptOutFailed, nil, api.OptOutErrNoNft))
			h.orch.setDesired(testAssignment(testWorker1))
			h.waitWorkerState(testWorker1, api.NodeWorkerRunning)
		})
	}
}
