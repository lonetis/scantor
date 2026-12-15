package container

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/netip"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	cerrdefs "github.com/containerd/errdefs"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"

	"github.com/lonetis/scantor/internal/api"
)

// The label set is read from schemas/managed-labels.json; these expectations restate
// docs/architecture.md §7 so a drift in either is caught.
func TestManagedLabelsEveryKind(t *testing.T) {
	set, err := Labels()
	if err != nil {
		t.Fatal(err)
	}
	if got := set.KindNames(); !slices.Equal(got, []string{"build", "editor", "egressHelper", "helper", "metrics", "network", "resolver", "resolverProbe", "scriptRun", "testRun", "worker"}) {
		t.Fatalf("kinds = %v", got)
	}
	full := Identity{Worker: "w", Scan: "s", User: "u", Node: "n", SpecHash: "sha256:x", Op: "commit", ScriptRun: "r"}
	fixed := map[string]string{
		"traefik.enable": "false", "com.docker.compose.project": "scantor-managed",
		"com.docker.compose.service": "", "scantor.managed": "true",
	}
	cases := map[Kind]Identity{
		KindWorker:        {Worker: "w", Scan: "s", User: "u", Node: "n", SpecHash: "sha256:x"},
		KindHelper:        {User: "u", Op: "commit"},
		KindBuild:         {},
		KindTestRun:       {User: "u"},
		KindScriptRun:     {User: "u", ScriptRun: "r"},
		KindEditor:        {User: "u"},
		KindEgressHelper:  {Node: "n"},
		KindResolver:      {Node: "n", SpecHash: "sha256:x"},
		KindResolverProbe: {Node: "n"},
		KindMetrics:       {Node: "n", SpecHash: "sha256:x"},
		KindNetwork:       {},
	}
	for kind, id := range cases {
		labels, err := ManagedLabels(kind, id)
		if err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		for k, v := range fixed {
			if got, ok := labels[k]; !ok || got != v {
				t.Errorf("%s: %s = %q, want %q", kind, k, got, v)
			}
		}
		if labels[LabelKind] != string(kind) {
			t.Errorf("%s: scantor.kind = %q", kind, labels[LabelKind])
		}
		if len(labels) != len(fixed)+1+len(set.IdentityKeysOf(kind)) {
			t.Errorf("%s: unexpected labels %v", kind, labels)
		}
		if _, err := ManagedLabels(kind, full); err == nil {
			t.Errorf("%s: accepted identity labels of other kinds", kind)
		}
	}
	if _, err := ManagedLabels(KindWorker, Identity{Worker: "w"}); err == nil {
		t.Error("worker labels without scan, user, node and spec hash accepted")
	}
	if _, err := ManagedLabels(KindScriptRun, Identity{User: "u"}); err == nil {
		t.Error("script-run labels without the script run id accepted")
	}
	labels, err := ManagedLabels(KindScriptRun, Identity{User: "u", ScriptRun: "r"})
	if err != nil || labels[LabelUser] != "u" || labels[LabelScriptRun] != "r" || labels[LabelKind] != "scriptRun" {
		t.Errorf("script-run labels = %v, %v", labels, err)
	}
	// Every identity key of the shared file has a field in Identity, or ManagedLabels could never set it.
	known := Identity{}.values()
	for key := range set.IdentityKeys {
		if _, ok := known[key]; !ok {
			t.Errorf("identity key %s has no Identity field", key)
		}
	}
	// No container name prefix is a prefix of another, so a name identifies its kind.
	for _, a := range set.KindNames() {
		for _, b := range set.KindNames() {
			pa, pb := set.Kinds[a].NamePrefix, set.Kinds[b].NamePrefix
			if a != b && pa != "" && pb != "" && strings.HasPrefix(pb, pa) {
				t.Errorf("name prefix %s of %s is a prefix of %s of %s", pa, a, pb, b)
			}
		}
	}
	if _, err := ManagedLabels("pod", Identity{}); err == nil {
		t.Error("unknown kind accepted")
	}
}

func TestIsManaged(t *testing.T) {
	labels, _ := ManagedLabels(KindWorker, Identity{Worker: "w1", Scan: "s", User: "u", Node: "n", SpecHash: "h"})
	if !IsManaged(KindWorker, "/scantor-w-w1", labels) {
		t.Fatal("managed worker not recognised")
	}
	// Labels copied into a foreign container (for example through image labels) are not enough.
	if IsManaged(KindWorker, "/my-container", labels) || IsManaged(KindWorker, "scantor-w-", labels) {
		t.Fatal("foreign name recognised")
	}
	if IsManaged(KindHelper, "scantor-w-w1", labels) {
		t.Fatal("wrong kind recognised")
	}
	tampered := map[string]string{}
	for k, v := range labels {
		tampered[k] = v
	}
	tampered["com.docker.compose.project"] = "scantor"
	if IsManaged(KindWorker, "scantor-w-w1", tampered) {
		t.Fatal("tampered fixed label recognised")
	}
	netLabels, _ := ManagedLabels(KindNetwork, Identity{})
	if !IsManaged(KindNetwork, "scantor-workers", netLabels) || IsManaged(KindNetwork, "other", netLabels) {
		t.Fatal("network recognition")
	}
	if Name(KindWorker, "abc") != "scantor-w-abc" || Name(KindEditor, "u") != "scantor-editor-u" || Name(KindEgressHelper, "n") != "scantor-netpol-n" || Name(KindScriptRun, "r") != "scantor-s-r" ||
		Name(KindResolver, "n-abc") != "scantor-dns-n-abc" || Name(KindResolverProbe, "n") != "scantor-dnsprobe-n" || Name(KindMetrics, "n") != "scantor-metrics-n" {
		t.Fatal("names")
	}
	runLabels, _ := ManagedLabels(KindScriptRun, Identity{User: "u", ScriptRun: "r"})
	if !IsManaged(KindScriptRun, "/scantor-s-r", runLabels) || IsManaged(KindScriptRun, "/scantor-t-r", runLabels) || IsManaged(KindTestRun, "/scantor-s-r", runLabels) {
		t.Fatal("script-run recognition")
	}
}

// isolatedNetwork returns a network as EnsureNetwork creates it.
func isolatedNetwork(t *testing.T) network.Network {
	t.Helper()
	labels, err := ManagedLabels(KindNetwork, Identity{})
	if err != nil {
		t.Fatal(err)
	}
	return network.Network{Name: NetworkWorkers, Driver: "bridge", Options: map[string]string{bridgeICCOption: "false"}, Labels: labels}
}

func TestCheckWorkerNetwork(t *testing.T) {
	if isolated, err := CheckWorkerNetwork(network.Inspect{Network: isolatedNetwork(t)}, false); err != nil || !isolated {
		t.Fatalf("an isolated network: isolated = %v, err = %v", isolated, err)
	}
	cases := map[string]func(n *network.Network){
		"its driver is \"overlay\", not bridge":       func(n *network.Network) { n.Driver = "overlay" },
		"inter-container traffic is enabled":          func(n *network.Network) { n.Options = nil },
		"IPv6 is enabled":                             func(n *network.Network) { n.EnableIPv6 = true },
		"it lacks the managed labels of kind network": func(n *network.Network) { n.Labels = map[string]string{"scantor.managed": "true"} },
	}
	for want, mutate := range cases {
		n := isolatedNetwork(t)
		n.Options = maps.Clone(n.Options)
		mutate(&n)
		_, err := CheckWorkerNetwork(network.Inspect{Network: n}, false)
		if err == nil || !strings.Contains(err.Error(), want) || !strings.Contains(err.Error(), NetworkWorkers) {
			t.Errorf("%s: err = %v", want, err)
		}
	}
	n := isolatedNetwork(t)
	n.Options = map[string]string{bridgeICCOption: "true"}
	if _, err := CheckWorkerNetwork(network.Inspect{Network: n}, false); err == nil {
		t.Error("enable_icc=true was accepted")
	}
	// The opt-in accepts inter-container traffic and reports it, but nothing else.
	if isolated, err := CheckWorkerNetwork(network.Inspect{Network: n}, true); err != nil || isolated {
		t.Errorf("enable_icc=true with the opt-in: isolated = %v, err = %v", isolated, err)
	}
	n.EnableIPv6 = true
	if _, err := CheckWorkerNetwork(network.Inspect{Network: n}, true); err == nil || !strings.Contains(err.Error(), "IPv6 is enabled") {
		t.Errorf("IPv6 with the opt-in: err = %v", err)
	}
}

// networkEngine is a Docker engine with one existing network. With noICC it refuses to create a network
// with inter-container traffic disabled, like rootless Docker without br_netfilter.
type networkEngine struct {
	client.APIClient
	existing *network.Network
	noICC    bool
	created  *client.NetworkCreateOptions
}

func (e *networkEngine) NetworkCreate(_ context.Context, name string, opts client.NetworkCreateOptions) (client.NetworkCreateResult, error) {
	if e.existing != nil && e.existing.Name == name {
		return client.NetworkCreateResult{}, cerrdefs.ErrConflict.WithMessage("network with name " + name + " already exists")
	}
	if e.noICC && opts.Options[bridgeICCOption] == "false" {
		return client.NetworkCreateResult{}, cerrdefs.ErrUnknown.WithMessage("cannot restrict inter-container communication or run without the userland proxy")
	}
	e.created = &opts
	return client.NetworkCreateResult{ID: name}, nil
}

func (e *networkEngine) NetworkInspect(_ context.Context, name string, _ client.NetworkInspectOptions) (client.NetworkInspectResult, error) {
	if e.existing == nil || e.existing.Name != name {
		return client.NetworkInspectResult{}, cerrdefs.ErrNotFound.WithMessage("network " + name + " not found")
	}
	return client.NetworkInspectResult{Network: network.Inspect{Network: *e.existing}}, nil
}

func TestEnsureNetwork(t *testing.T) {
	engine := &networkEngine{}
	if isolated, err := EnsureNetwork(t.Context(), engine, NetworkWorkers, false); err != nil || !isolated {
		t.Fatalf("isolated = %v, err = %v", isolated, err)
	}
	if c := engine.created; c == nil || c.Driver != "bridge" || c.Options[bridgeICCOption] != "false" || c.EnableIPv6 == nil || *c.EnableIPv6 || c.Labels[LabelKind] != string(KindNetwork) {
		t.Errorf("create options = %+v", engine.created)
	}
	// A 409 counts as success only for an isolated network.
	isolated := isolatedNetwork(t)
	if ok, err := EnsureNetwork(t.Context(), &networkEngine{existing: &isolated}, NetworkWorkers, false); err != nil || !ok {
		t.Errorf("an existing isolated network: isolated = %v, err = %v", ok, err)
	}
	foreign := network.Network{Name: NetworkWorkers, Driver: "bridge"}
	if _, err := EnsureNetwork(t.Context(), &networkEngine{existing: &foreign}, NetworkWorkers, false); err == nil || !strings.Contains(err.Error(), "inter-container traffic is enabled") {
		t.Errorf("an existing network with inter-container traffic: err = %v", err)
	}
}

func TestEnsureNetworkUnisolated(t *testing.T) {
	// Without the opt-in, a daemon that cannot disable inter-container traffic gets no network.
	engine := &networkEngine{noICC: true}
	if _, err := EnsureNetwork(t.Context(), engine, NetworkWorkers, false); err == nil || !strings.Contains(err.Error(), "SCANTOR_ALLOW_UNISOLATED_NETWORKS") || engine.created != nil {
		t.Fatalf("err = %v, created = %+v", err, engine.created)
	}
	// With it, a plain bridge network with the managed labels and no IPv6.
	isolated, err := EnsureNetwork(t.Context(), engine, NetworkWorkers, true)
	if err != nil || isolated {
		t.Fatalf("isolated = %v, err = %v", isolated, err)
	}
	if c := engine.created; c == nil || c.Driver != "bridge" || len(c.Options) != 0 || c.EnableIPv6 == nil || *c.EnableIPv6 || c.Labels[LabelKind] != string(KindNetwork) {
		t.Errorf("create options = %+v", engine.created)
	}
	// A daemon that can isolate still gets an isolated network with the opt-in.
	if isolated, err := EnsureNetwork(t.Context(), &networkEngine{}, NetworkWorkers, true); err != nil || !isolated {
		t.Errorf("isolating daemon with the opt-in: isolated = %v, err = %v", isolated, err)
	}
	// An existing plain network with the managed labels is accepted and reported.
	plain := isolatedNetwork(t)
	plain.Options = nil
	if isolated, err := EnsureNetwork(t.Context(), &networkEngine{existing: &plain}, NetworkWorkers, true); err != nil || isolated {
		t.Errorf("existing plain network: isolated = %v, err = %v", isolated, err)
	}
}

func TestForbiddenImageLabel(t *testing.T) {
	for key, want := range map[string]bool{
		"traefik.http.routers.x.rule": true, "Traefik.enable": true, "com.docker.compose.project": true,
		"scantor.managed": true, "SCANTOR.kind": true, "label.with.$VAR": true,
		"org.opencontainers.image.source": false, "maintainer": false, "traefik": false,
	} {
		if got := ForbiddenImageLabel(key); got != want {
			t.Errorf("ForbiddenImageLabel(%q) = %v, want %v", key, got, want)
		}
	}
}

func TestHardeningProfile(t *testing.T) {
	mem, cpus := WorkerResources(2, api.Resources{CPUs: 1, MemoryMiB: 512})
	if mem != 1342177280 || cpus != 2000000000 {
		t.Fatalf("WorkerResources = %d, %d", mem, cpus)
	}
	p := Profile{
		CapAdd: []string{"NET_BIND_SERVICE", "NET_RAW"}, PidsLimit: 4096, MemoryBytes: mem, NanoCPUs: cpus,
		ShmSizeBytes: 256 << 20, Nofile: 65536, LogMaxSizeBytes: 20 << 20, LogMaxFiles: 3, NetworkMode: "scantor-workers",
	}
	hc, err := p.HostConfig()
	if err != nil {
		t.Fatal(err)
	}
	// Compare with the Engine API body of docs/nodes.md §6.3.
	b, _ := json.Marshal(hc)
	var got map[string]any
	_ = json.Unmarshal(b, &got)
	want := map[string]any{
		"Init": true, "NetworkMode": "scantor-workers", "CapDrop": []any{"ALL"}, "CapAdd": []any{"NET_BIND_SERVICE", "NET_RAW"},
		"SecurityOpt": []any{"no-new-privileges:true"}, "Privileged": false, "ReadonlyRootfs": false,
		"PidsLimit": float64(4096), "Memory": float64(1342177280), "MemorySwap": float64(1342177280),
		"NanoCpus": float64(2000000000), "ShmSize": float64(268435456),
	}
	for k, v := range want {
		if !jsonEqual(got[k], v) {
			t.Errorf("%s = %v, want %v", k, got[k], v)
		}
	}
	if rp := got["RestartPolicy"].(map[string]any)["Name"]; rp != "no" {
		t.Errorf("RestartPolicy = %v", rp)
	}
	lc := got["LogConfig"].(map[string]any)
	if lc["Type"] != "local" || !jsonEqual(lc["Config"], map[string]any{"max-size": "20m", "max-file": "3"}) {
		t.Errorf("LogConfig = %v", lc)
	}
	if !jsonEqual(got["Ulimits"], []any{map[string]any{"Name": "nofile", "Soft": float64(65536), "Hard": float64(65536)}}) {
		t.Errorf("Ulimits = %v", got["Ulimits"])
	}
	if got["Mounts"] != nil || got["Binds"] != nil {
		t.Errorf("mounts present: %v %v", got["Mounts"], got["Binds"])
	}

	bad := p
	bad.CapAdd = []string{"SYS_ADMIN"}
	if _, err := bad.HostConfig(); err == nil {
		t.Error("capability outside the allowlist accepted")
	}
	missing := p
	missing.PidsLimit = 0
	if _, err := missing.HostConfig(); err == nil {
		t.Error("profile without PIDs limit accepted")
	}

	sysbox := p
	sysbox.DinD = DinDSysbox
	hc, _ = sysbox.HostConfig()
	if hc.Runtime != SysboxRuntime || hc.Privileged || len(hc.CapDrop) != 0 || len(hc.CapAdd) != 0 || len(hc.SecurityOpt) != 0 || len(hc.Mounts) != 1 || hc.Mounts[0].Target != "/var/lib/docker" {
		t.Errorf("sysbox = %+v", hc)
	}
	priv := p
	priv.DinD = DinDPrivileged
	hc, _ = priv.HostConfig()
	if !hc.Privileged || hc.Runtime != "" || len(hc.SecurityOpt) != 0 || len(hc.Mounts) != 1 {
		t.Errorf("privileged = %+v", hc)
	}

	bp := BuildProfile(api.Resources{CPUs: 0.5, MemoryMiB: 512})
	if bp.PidsLimit != 256 || bp.NetworkMode != NetworkNone || len(bp.CapAdd) != 0 || bp.MemoryBytes != 1<<30 || bp.NanoCPUs != 1e9 || bp.DinD != DinDNone {
		t.Errorf("build profile = %+v", bp)
	}
	bp = BuildProfile(api.Resources{CPUs: 2, MemoryMiB: 2048})
	if bp.MemoryBytes != 2048<<20+256<<20 || bp.NanoCPUs != 2e9 {
		t.Errorf("build profile resources = %+v", bp)
	}
	tp := TestRunProfile(api.Resources{CPUs: 1, MemoryMiB: 512}, "scantor-egress", nil)
	if tp.PidsLimit != 4096 || tp.MemoryBytes != 768<<20 || tp.NetworkMode != "scantor-egress" {
		t.Errorf("test-run profile = %+v", tp)
	}
	if tp.DNS != nil || bp.DNS != nil {
		t.Error("test runs and describe/check containers must keep Docker's DNS")
	}
}

// One-shot helper containers log with the local driver (readable by ContainerLogs whatever the engine's
// default driver), at most one uncompressed file of 1 MiB; every call returns its own map.
func TestOneShotLogConfig(t *testing.T) {
	lc := OneShotLogConfig()
	b, _ := json.Marshal(lc)
	if string(b) != `{"Type":"local","Config":{"compress":"false","max-file":"1","max-size":"1m"}}` {
		t.Errorf("log config = %s", b)
	}
	lc.Config["max-size"] = "1g"
	if OneShotLogConfig().Config["max-size"] != "1m" {
		t.Error("OneShotLogConfig shares its map")
	}
}

// Workers resolve through the node resolver: Profile.DNS becomes HostConfig.Dns ("Dns" in the Engine
// API body); without it Docker's default applies.
func TestHardeningProfileDNS(t *testing.T) {
	p := Profile{
		PidsLimit: 4096, MemoryBytes: 1 << 30, NanoCPUs: 1e9, Nofile: 65536, LogMaxSizeBytes: 20 << 20, LogMaxFiles: 3,
		NetworkMode: "scantor-workers",
	}
	hc, err := p.HostConfig()
	if err != nil {
		t.Fatal(err)
	}
	if len(hc.DNS) != 0 {
		t.Errorf("Dns = %v without a resolver", hc.DNS)
	}
	p.DNS = []netip.Addr{netip.MustParseAddr("10.10.0.1")}
	hc, err = p.HostConfig()
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(hc)
	var got map[string]any
	_ = json.Unmarshal(b, &got)
	if !jsonEqual(got["Dns"], []any{"10.10.0.1"}) {
		t.Errorf("Dns = %v", got["Dns"])
	}
	p.DNS[0] = netip.MustParseAddr("10.10.0.2") // the HostConfig keeps its own copy
	if hc.DNS[0].String() != "10.10.0.1" {
		t.Error("HostConfig shares the profile's DNS slice")
	}
	for _, bad := range []netip.Addr{{}, netip.MustParseAddr("fe80::1%eth0")} {
		p.DNS = []netip.Addr{bad}
		if _, err := p.HostConfig(); err == nil {
			t.Errorf("DNS server %q accepted", bad)
		}
	}
}

func jsonEqual(a, b any) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return bytes.Equal(x, y)
}

func TestInjectionArchive(t *testing.T) {
	var buf bytes.Buffer
	spec := []byte(`{"v":1}`)
	if err := InjectionArchive(&buf, NewBinary([]byte("ELF")), LocalModeFiles(spec, map[string][]byte{"u2": []byte("b"), "u1": []byte("a")})); err != nil {
		t.Fatal(err)
	}
	type entry struct {
		mode     int64
		typeflag byte
		data     string
	}
	got := map[string]entry{}
	var order []string
	tr := tar.NewReader(&buf)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if hdr.Uid != 0 || hdr.Gid != 0 {
			t.Errorf("%s owned by %d:%d", hdr.Name, hdr.Uid, hdr.Gid)
		}
		data, _ := io.ReadAll(tr)
		got[hdr.Name] = entry{hdr.Mode, hdr.Typeflag, string(data)}
		order = append(order, hdr.Name)
	}
	want := map[string]entry{
		"scantor/":              {0o755, tar.TypeDir, ""},
		"scantor/scantor":       {0o755, tar.TypeReg, "ELF"},
		"scantor/in/":           {0o755, tar.TypeDir, ""},
		"scantor/in/spec.json":  {0o644, tar.TypeReg, `{"v":1}`},
		"scantor/in/uploads/":   {0o755, tar.TypeDir, ""},
		"scantor/in/uploads/u1": {0o644, tar.TypeReg, "a"},
		"scantor/in/uploads/u2": {0o644, tar.TypeReg, "b"},
		"scantor/out/":          {0o1777, tar.TypeDir, ""},
	}
	if len(got) != len(want) {
		t.Fatalf("entries = %v", order)
	}
	for name, w := range want {
		if got[name] != w {
			t.Errorf("%s = %+v, want %+v", name, got[name], w)
		}
	}
	if order[0] != "scantor/" || order[1] != "scantor/in/" {
		t.Errorf("directories must precede their contents: %v", order)
	}

	for _, bad := range []File{{Path: "etc/passwd"}, {Path: "scantor/../etc"}, {Path: "/scantor/x"}} {
		if err := InjectionArchive(io.Discard, NewBinary([]byte("x")), []File{bad}); err == nil {
			t.Errorf("accepted path %q", bad.Path)
		}
	}
	if err := InjectionArchive(io.Discard, nil, nil); err == nil {
		t.Error("accepted a missing binary")
	}
}

// copyEngine records the archive of CopyToContainer, or fails the request after reading readBytes.
type copyEngine struct {
	client.APIClient
	calls     int
	streamed  bool
	files     map[string]string
	readBytes int64
}

func (e *copyEngine) CopyToContainer(_ context.Context, _ string, opts client.CopyToContainerOptions) (client.CopyToContainerResult, error) {
	e.calls++
	_, e.streamed = opts.Content.(*io.PipeReader)
	if e.readBytes > 0 {
		if _, err := io.CopyN(io.Discard, opts.Content, e.readBytes); err != nil {
			return client.CopyToContainerResult{}, err
		}
		return client.CopyToContainerResult{}, errors.New("Error response from daemon: no space left on device")
	}
	e.files = map[string]string{}
	tr := tar.NewReader(opts.Content)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return client.CopyToContainerResult{}, nil
		}
		if err != nil {
			return client.CopyToContainerResult{}, err
		}
		data, _ := io.ReadAll(tr)
		e.files[hdr.Name] = string(data)
	}
}

// Inject streams the archive (the runtime binary is never copied into a buffer of its own), reports
// invalid entries before any request, and returns when the engine fails the copy midway.
func TestInjectStreamsTheArchive(t *testing.T) {
	bin := NewBinary(bytes.Repeat([]byte("E"), 1<<20))
	engine := &copyEngine{}
	if err := Inject(t.Context(), engine, "0123456789abcdef", bin, LocalModeFiles([]byte(`{"v":1}`), nil)); err != nil {
		t.Fatal(err)
	}
	if !engine.streamed {
		t.Error("the archive was not streamed through a pipe")
	}
	if len(engine.files["scantor/scantor"]) != 1<<20 || engine.files["scantor/in/spec.json"] != `{"v":1}` {
		t.Errorf("injected %d entries, binary of %d bytes", len(engine.files), len(engine.files["scantor/scantor"]))
	}

	invalid := &copyEngine{}
	if err := Inject(t.Context(), invalid, "0123456789abcdef", bin, []File{{Path: "etc/passwd"}}); err == nil || invalid.calls != 0 {
		t.Errorf("an invalid entry: err = %v after %d requests", err, invalid.calls)
	}

	failing := &copyEngine{readBytes: 4096}
	done := make(chan error, 1)
	go func() { done <- Inject(t.Context(), failing, "0123456789abcdef", bin, nil) }()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "no space left on device") || !strings.Contains(err.Error(), "0123456789ab") {
			t.Errorf("a failed copy: err = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Inject did not return after the engine failed the copy midway")
	}
}

func TestRuntimeContainerCreateOptions(t *testing.T) {
	labels, _ := ManagedLabels(KindBuild, Identity{})
	rc := RuntimeContainer{
		Name: "scantor-b-1", Image: "sha256:abc", Mode: ModeDescribe, Args: []string{"--entry", "main.py"},
		Labels: labels, Profile: BuildProfile(api.Resources{CPUs: 1, MemoryMiB: 512}),
	}
	opts, err := rc.CreateOptions()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(opts.Config.Entrypoint, " ") != "/scantor/scantor runtime describe --entry main.py" || opts.Config.Cmd == nil || len(opts.Config.Cmd) != 0 {
		t.Fatalf("entrypoint/cmd = %v / %#v", opts.Config.Entrypoint, opts.Config.Cmd)
	}
	if opts.Config.User != "" || opts.Config.WorkingDir != "" || opts.NetworkingConfig != nil || opts.HostConfig.NetworkMode != "none" {
		t.Fatalf("options = %+v", opts)
	}
	// One-shot containers disable a HEALTHCHECK of the task image (Dockerfile policy W1).
	if hc := opts.Config.Healthcheck; hc == nil || strings.Join(hc.Test, " ") != "NONE" {
		t.Fatalf("describe healthcheck = %+v", hc)
	}
	rc.Mode, rc.Args = ModeLocal, []string{"--spec", SpecPath}
	rc.Profile = TestRunProfile(api.Resources{CPUs: 1, MemoryMiB: 512}, "scantor-egress", nil)
	opts, _ = rc.CreateOptions()
	if _, ok := opts.NetworkingConfig.EndpointsConfig["scantor-egress"]; !ok {
		t.Fatalf("network endpoints = %+v", opts.NetworkingConfig)
	}
	if hc := opts.Config.Healthcheck; hc == nil || strings.Join(hc.Test, " ") != "CMD /scantor/scantor runtime healthcheck" ||
		hc.Interval != HealthInterval || hc.Timeout != HealthTimeout || hc.Retries != HealthRetries ||
		hc.StartPeriod != HealthStartPeriod || hc.StartInterval != HealthStartInterval {
		t.Fatalf("local healthcheck = %+v", hc)
	}
	rc.Labels = map[string]string{"foo": "bar"}
	if _, err := rc.CreateOptions(); err == nil {
		t.Fatal("container without managed labels accepted")
	}
}

func TestRuntimeHealthcheck(t *testing.T) {
	for mode, want := range map[string]string{
		ModeWorker:   "CMD /scantor/scantor runtime healthcheck",
		ModeLocal:    "CMD /scantor/scantor runtime healthcheck",
		ModeDescribe: "NONE",
		ModeCheck:    "NONE",
	} {
		if got := strings.Join(RuntimeHealthcheck(mode).Test, " "); got != want {
			t.Errorf("%s: %q, want %q", mode, got, want)
		}
	}
}

// The node resolver's healthcheck runs the binary of the daemon's image (docs/nodes.md §6.11).
func TestResolverHealthcheck(t *testing.T) {
	hc := ResolverHealthcheck()
	if got := strings.Join(hc.Test, " "); got != "CMD /usr/local/bin/scantor node resolver healthcheck" {
		t.Errorf("Test = %q", got)
	}
	if hc.Interval != 10*time.Second || hc.Timeout != 5*time.Second || hc.Retries != 3 || hc.StartPeriod != 30*time.Second || hc.StartInterval != time.Second {
		t.Errorf("healthcheck = %+v", hc)
	}
}

// The metrics helper's healthcheck runs the binary of the daemon's image (docs/nodes.md §6.13).
func TestMetricsHealthcheck(t *testing.T) {
	hc := MetricsHealthcheck()
	if got := strings.Join(hc.Test, " "); got != "CMD /usr/local/bin/scantor node metrics healthcheck" {
		t.Errorf("Test = %q", got)
	}
	if hc.Interval != 10*time.Second || hc.Timeout != 5*time.Second || hc.Retries != 3 || hc.StartPeriod != 30*time.Second || hc.StartInterval != time.Second {
		t.Errorf("healthcheck = %+v", hc)
	}
}

// statsEngine answers the stats API with body, or fails with err; it records the options.
type statsEngine struct {
	client.APIClient
	body string
	err  error
	opts []client.ContainerStatsOptions
	ids  []string
}

func (e *statsEngine) ContainerStats(_ context.Context, id string, opts client.ContainerStatsOptions) (client.ContainerStatsResult, error) {
	e.opts = append(e.opts, opts)
	e.ids = append(e.ids, id)
	if e.err != nil {
		return client.ContainerStatsResult{}, e.err
	}
	return client.ContainerStatsResult{Body: io.NopCloser(strings.NewReader(e.body))}, nil
}

// OneShotStats asks for one sample without streaming and without the engine's previous sample (the
// engine answers at once) and decodes it.
func TestOneShotStats(t *testing.T) {
	e := &statsEngine{body: `{"read":"2026-12-14T10:00:00.5Z","cpu_stats":{"cpu_usage":{"total_usage":1500000000}},` +
		`"memory_stats":{"usage":300,"limit":1000,"stats":{"inactive_file":100}},"networks":{"eth0":{"rx_bytes":7,"tx_bytes":9}},"pids_stats":{"current":12}}`}
	st, err := OneShotStats(context.Background(), e, "abc")
	if err != nil {
		t.Fatal(err)
	}
	if len(e.opts) != 1 || e.opts[0].Stream || e.opts[0].IncludePreviousSample || e.ids[0] != "abc" {
		t.Errorf("options %+v %v", e.opts, e.ids)
	}
	if st.CPUStats.CPUUsage.TotalUsage != 1500000000 || st.MemoryStats.Usage != 300 || st.MemoryStats.Stats["inactive_file"] != 100 ||
		st.Networks["eth0"].TxBytes != 9 || st.PidsStats.Current != 12 || st.Read.Nanosecond() != 500000000 {
		t.Errorf("stats = %+v", st)
	}
	if _, err := OneShotStats(context.Background(), &statsEngine{err: cerrdefs.ErrNotFound}, "gone"); !IsNotFound(err) {
		t.Errorf("not found: %v", err)
	}
	if _, err := OneShotStats(context.Background(), &statsEngine{body: "{"}, "abc"); err == nil {
		t.Error("a truncated document decoded")
	}
}

func TestRegistryAuthPadding(t *testing.T) {
	// Lengths chosen so that the JSON is not a multiple of 3 bytes: padding must be present.
	for _, pw := range []string{"snt_a", "snt_ab", "snt_abc"} {
		enc, err := RegistryAuth("node", pw, "registry.example.com")
		if err != nil {
			t.Fatal(err)
		}
		raw, err := base64.URLEncoding.DecodeString(enc) // strict: requires padding
		if err != nil {
			t.Fatalf("not padded base64url: %q: %v", enc, err)
		}
		var cfg map[string]string
		if err := json.Unmarshal(raw, &cfg); err != nil || cfg["username"] != "node" || cfg["password"] != pw || cfg["serveraddress"] != "registry.example.com" {
			t.Fatalf("auth config = %s", raw)
		}
		if strings.ContainsAny(enc, "+/") {
			t.Fatalf("not URL-safe: %q", enc)
		}
	}
}

func TestFirstRegularFile(t *testing.T) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	_ = tw.WriteHeader(&tar.Header{Name: "dir/", Typeflag: tar.TypeDir, Mode: 0o755})
	_ = tw.WriteHeader(&tar.Header{Name: "scantor", Typeflag: tar.TypeReg, Mode: 0o755, Size: 4})
	_, _ = tw.Write([]byte("ELF!"))
	_ = tw.Close()
	var out bytes.Buffer
	if err := firstRegularFile(&buf, &out); err != nil || out.String() != "ELF!" {
		t.Fatalf("firstRegularFile = %q, %v", out.String(), err)
	}
	var empty bytes.Buffer
	_ = tar.NewWriter(&empty).Close()
	if err := firstRegularFile(&empty, io.Discard); err == nil {
		t.Fatal("empty archive accepted")
	}
}

func TestLoadBinary(t *testing.T) {
	path := t.TempDir() + "/bin"
	if _, err := LoadBinary(path); err == nil {
		t.Fatal("missing file accepted")
	}
	_ = os.WriteFile(path, []byte("x"), 0o755)
	if b, err := LoadBinary(path); err != nil || b.Size() != 1 {
		t.Fatalf("LoadBinary = %v, %v", b, err)
	}
}
