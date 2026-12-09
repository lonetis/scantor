package node

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	dcontainer "github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/container"
	"github.com/lonetis/scantor/internal/resolver"
)

const (
	testOptOutSHA2 = "1f0e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0"
	testOptOutSHA3 = "2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70819"
)

func revPtr(n int64) *int64 { return &n }

// optOutDesc returns a descriptor of the list with sha.
func optOutDesc(revision int64, sha string, required *int64, enforcement string) *api.NodeOptOutDescriptor {
	return &api.NodeOptOutDescriptor{Revision: revision, RequiredRevision: required, SHA256: sha, Enforcement: enforcement}
}

// testOptOutList is the list of the docs/api.md example.
func testOptOutList(revision int64, sha string) *api.NodeOptOutList {
	return &api.NodeOptOutList{
		Revision: revision, SHA256: sha, V4: []string{"192.0.2.0/24", "198.51.100.7/32"}, V6: []string{"2001:db8::/32"}, Domains: []string{"example.org"},
	}
}

// netpolSim simulates the netpol helper on the fake engine: it decodes the input from the attached stdin,
// applies it with NetpolApply against a fake nft and fake iptables, prints the result line and exits.
type netpolSim struct {
	mu      sync.Mutex
	nft     *fakeNft
	ipt     *fakeIptables
	inputs  []NetpolInput
	missing map[string]bool
	garbage bool
}

func installNetpolSim(h *harness) *netpolSim {
	sim := &netpolSim{nft: &fakeNft{}, ipt: newFakeIptables("iptables-nft", "ip6tables-nft"), missing: map[string]bool{}}
	h.docker.onStdin = func(f *fakeDocker, c *fakeContainer, data []byte) {
		if !strings.HasPrefix(c.name, "scantor-netpol-") {
			return
		}
		line := sim.handle(data)
		f.mu.Lock()
		f.logs[c.name] = line + "\n"
		f.mu.Unlock()
		f.exit(c.name, 0, false)
	}
	return sim
}

func (n *netpolSim) handle(data []byte) string {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.garbage {
		return "exec /usr/local/bin/scantor: exec format error"
	}
	in, err := DecodeNetpolInput(bytes.NewReader(data))
	if err != nil {
		line, _ := json.Marshal(InvalidNetpolResult(err))
		return string(line)
	}
	n.inputs = append(n.inputs, in)
	res := NetpolApply(context.Background(), in, netpolRunner(n.nft, n.ipt), func(name string) bool { return !n.missing[name] })
	line, _ := json.Marshal(res)
	return string(line)
}

func (n *netpolSim) runs() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return len(n.inputs)
}

func (n *netpolSim) last() NetpolInput {
	n.mu.Lock()
	defer n.mu.Unlock()
	if len(n.inputs) == 0 {
		return NetpolInput{}
	}
	return n.inputs[len(n.inputs)-1]
}

func (n *netpolSim) all() []NetpolInput {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Clone(n.inputs)
}

func (n *netpolSim) setMissing(names ...string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.missing = map[string]bool{}
	for _, name := range names {
		n.missing[name] = true
	}
}

func (n *netpolSim) setGarbage(garbage bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.garbage = garbage
}

// fakeLookup resolves the names of hosts and fails for every other name.
func fakeLookup(hosts map[string][]netip.Addr) func(ctx context.Context, network, host string) ([]netip.Addr, error) {
	return func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if addrs, ok := hosts[host]; ok {
			return addrs, nil
		}
		return nil, fmt.Errorf("lookup %s: no such host", host)
	}
}

// newOptOutHarness returns a harness whose daemon knows its own image (so the netpol helper runs), with
// short opt-out backoffs, no resolv.conf, a fake lookup and the netpol helper simulated.
func newOptOutHarness(t *testing.T, mutate func(*Config)) (*harness, *netpolSim) {
	t.Helper()
	h := newHarness(t, mutate)
	h.withSelf()
	h.d.t.optOutFetchMin, h.d.t.optOutFetchMax = 20*time.Millisecond, 100*time.Millisecond
	h.d.resolvConf = filepath.Join(t.TempDir(), "no-resolv.conf")
	h.d.lookupNetIP = fakeLookup(map[string][]netip.Addr{"registry.example.com": {netip.MustParseAddr("192.0.2.20")}})
	return h, installNetpolSim(h)
}

// waitOptOut waits until a status reports an opt-out report that satisfies cond.
func (h *harness) waitOptOut(msg string, cond func(r *api.NodeOptOutReport) bool) api.NodeOptOutReport {
	h.t.Helper()
	var got api.NodeOptOutReport
	eventually(h.t, 5*time.Second, msg, func() bool {
		st := h.orch.lastStatus()
		if st == nil || st.Info.OptOut == nil || !cond(st.Info.OptOut) {
			return false
		}
		got = *st.Info.OptOut
		return true
	})
	return got
}

func reportIs(state string, revision *int64, errCode string) func(r *api.NodeOptOutReport) bool {
	return func(r *api.NodeOptOutReport) bool {
		e := ""
		if r.Error != nil {
			e = *r.Error
		}
		return r.State == state && sameInt(r.Revision, revision) && e == errCode
	}
}

// helperRuns counts the netpol helper containers created so far.
func (h *harness) helperRuns() int { return h.docker.namedCount("create", "scantor-netpol-") }

// bareSession returns a session of h's daemon that runs no loops: tests call its methods and read its
// kicks from the channels. The daemon is connected (API client, host facts).
func bareSession(t *testing.T, h *harness) *session {
	t.Helper()
	if err := h.d.connect(t.Context()); err != nil {
		t.Fatal(err)
	}
	return newSession(t.Context(), h.d, &api.NodeHelloResponse{Node: api.NodeIdentity{ID: h.orch.nodeID}, Config: h.orch.config})
}

// kicked reports whether ch holds a kick and consumes it.
func kicked(ch chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func TestOptOutFieldDecoding(t *testing.T) {
	var resp api.NodeAssignments
	if err := json.Unmarshal([]byte(`{"serverTime":1,"rev":2,"workers":[],"logRequests":[]}`), &resp); err != nil || resp.OptOut.Present {
		t.Errorf("missing key: %+v, %v", resp.OptOut, err)
	}
	resp = api.NodeAssignments{}
	if err := json.Unmarshal([]byte(`{"rev":2,"optOut":null}`), &resp); err != nil || !resp.OptOut.Present || resp.OptOut.Value != nil {
		t.Errorf("null: %+v, %v", resp.OptOut, err)
	}
	resp = api.NodeAssignments{}
	err := json.Unmarshal([]byte(`{"rev":2,"optOut":{"revision":7,"requiredRevision":6,"sha256":"`+testOptOutSHA+`","enforcement":"strict"}}`), &resp)
	want := api.NodeOptOutDescriptor{Revision: 7, RequiredRevision: revPtr(6), SHA256: testOptOutSHA, Enforcement: api.OptOutEnforcementStrict}
	if err != nil || !resp.OptOut.Present || resp.OptOut.Value == nil || !sameDescriptor(*resp.OptOut.Value, want) {
		t.Errorf("value: %+v, %v", resp.OptOut.Value, err)
	}
	if err := json.Unmarshal([]byte(`{"optOut":{"revision":"7"}}`), &resp); err == nil {
		t.Error("an invalid descriptor was accepted")
	}
	for _, tc := range []struct {
		field api.OptOutField
		want  string
	}{{api.OptOutField{}, `"optOut":null`}, {api.OptOutField{Present: true, Value: &want}, `"optOut":{"revision":7,"requiredRevision":6,"sha256":"` + testOptOutSHA + `","enforcement":"strict"}`}} {
		data, err := json.Marshal(api.NodeAssignments{OptOut: tc.field})
		if err != nil || !strings.Contains(string(data), tc.want) {
			t.Errorf("marshal %+v = %s, %v", tc.field, data, err)
		}
	}
}

// bigDomainList returns sorted valid names whose Σ(len+1) just exceeds resolver.MaxOptOutDomainBytes.
func bigDomainList() []string {
	label := strings.Repeat("a", 60)
	var names []string
	for i, size := 0, 0; size <= resolver.MaxOptOutDomainBytes; i++ {
		name := fmt.Sprintf("%s.%s.%s.n%05d.example", label, label, label, i)
		names = append(names, name)
		size += len(name) + 1
	}
	return names
}

func TestValidateOptOutList(t *testing.T) {
	l, code, err := validateOptOutList(&api.NodeOptOutList{
		Revision: 7, SHA256: testOptOutSHA, V4: []string{"192.0.2.0/24"}, V6: []string{"2001:db8::/32"}, Domains: []string{"example.org", "a.example.net", "example.org"},
	})
	if err != nil || code != "" || l.Revision != 7 || l.SHA256 != testOptOutSHA || !slices.Equal(l.Domains, []string{"a.example.net", "example.org"}) ||
		!slices.Equal(l.V4, []string{"192.0.2.0/24"}) || !slices.Equal(l.V6, []string{"2001:db8::/32"}) {
		t.Errorf("valid list = %+v, %q, %v", l, code, err)
	}
	if l, _, err := validateOptOutList(&api.NodeOptOutList{SHA256: testOptOutSHA}); err != nil || l.V4 == nil || l.V6 == nil || l.Domains == nil {
		t.Errorf("empty list = %+v, %v", l, err)
	}
	many := make([]string, MaxNetpolPrefixes+1)
	for i := range many {
		many[i] = "192.0.2.0/24"
	}
	manyNames := make([]string, resolver.MaxOptOutDomains+1)
	for i := range manyNames {
		manyNames[i] = fmt.Sprintf("d%d.example", i)
	}
	bigNames := bigDomainList()
	cases := map[string]struct {
		list api.NodeOptOutList
		code string
	}{
		"an uppercase sha256":       {api.NodeOptOutList{SHA256: strings.ToUpper(testOptOutSHA)}, api.OptOutErrFetchFailed},
		"host bits":                 {api.NodeOptOutList{SHA256: testOptOutSHA, V4: []string{"192.0.2.1/24"}}, api.OptOutErrFetchFailed},
		"a prefix without length":   {api.NodeOptOutList{SHA256: testOptOutSHA, V4: []string{"192.0.2.1"}}, api.OptOutErrFetchFailed},
		"an IPv6 prefix in v4":      {api.NodeOptOutList{SHA256: testOptOutSHA, V4: []string{"2001:db8::/32"}}, api.OptOutErrFetchFailed},
		"a mapped prefix in v6":     {api.NodeOptOutList{SHA256: testOptOutSHA, V6: []string{"::ffff:192.0.2.0/120"}}, api.OptOutErrFetchFailed},
		"an uppercase domain":       {api.NodeOptOutList{SHA256: testOptOutSHA, Domains: []string{"Example.org"}}, api.OptOutErrFetchFailed},
		"a trailing dot":            {api.NodeOptOutList{SHA256: testOptOutSHA, Domains: []string{"example.org."}}, api.OptOutErrFetchFailed},
		"too many prefixes":         {api.NodeOptOutList{SHA256: testOptOutSHA, V4: many}, api.OptOutErrTooLarge},
		"too many domains":          {api.NodeOptOutList{SHA256: testOptOutSHA, Domains: manyNames}, api.OptOutErrTooLarge},
		"too many bytes of domains": {api.NodeOptOutList{SHA256: testOptOutSHA, Domains: bigNames}, api.OptOutErrTooLarge},
	}
	for name, tc := range cases {
		if l, code, err := validateOptOutList(&tc.list); err == nil || code != tc.code || l != nil {
			t.Errorf("%s: %q, %v", name, code, err)
		}
	}
	if _, code, err := validateOptOutList(nil); err == nil || code != api.OptOutErrFetchFailed {
		t.Errorf("nil: %q, %v", code, err)
	}
}

func TestBridgeName(t *testing.T) {
	id := "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b"
	cases := []struct {
		n    network.Network
		want string
	}{
		{network.Network{Driver: "bridge", ID: id}, "br-1a2b3c4d5e6f"},
		{network.Network{Driver: "bridge", ID: id, Options: map[string]string{"com.docker.network.bridge.name": "scantor0"}}, "scantor0"},
		{network.Network{Driver: "bridge", ID: id, Options: map[string]string{"com.docker.network.bridge.name": ""}}, "br-1a2b3c4d5e6f"},
		{network.Network{Driver: "bridge", ID: "abc"}, ""},
		{network.Network{Driver: "macvlan", ID: id}, ""},
	}
	for _, tc := range cases {
		if got := bridgeName(tc.n); got != tc.want {
			t.Errorf("bridgeName(%+v) = %q, want %q", tc.n, got, tc.want)
		}
	}
	if got := bridgesOf("scantor-workers", network.Inspect{Network: cases[0].n}, true); !slices.Equal(got, []netBridge{{Network: "scantor-workers", Iface: "br-1a2b3c4d5e6f", Primary: true}}) {
		t.Errorf("bridgesOf = %+v", got)
	}
	if got := bridgesOf("x", network.Inspect{Network: cases[4].n}, false); got != nil {
		t.Errorf("bridgesOf without a bridge = %+v", got)
	}
}

func TestParseDockerResolvConf(t *testing.T) {
	conf := `# Generated by Docker Engine.
# This file can be edited; Docker Engine will not make further changes once it
# has been modified.

nameserver 127.0.0.11
nameserver 203.0.113.5
nameserver fe80::1%eth0
search .
options ndots:0

# Based on host file: '/etc/resolv.conf' (internal resolver)
# ExtServers: [host(192.0.2.53) 198.51.100.53 host(127.0.0.53) 2001:db8::53 [2001:db8::54]:53 bogus]
# Overrides: []
`
	got := parseDockerResolvConf([]byte(conf))
	want := []netip.Addr{
		netip.MustParseAddr("203.0.113.5"), netip.MustParseAddr("192.0.2.53"), netip.MustParseAddr("198.51.100.53"),
		netip.MustParseAddr("2001:db8::53"), netip.MustParseAddr("2001:db8::54"),
	}
	if !slices.Equal(got, want) {
		t.Errorf("nameservers = %v, want %v", got, want)
	}
}

// The table never rejects the master's endpoints and accepts DNS to the host nameservers; a failed lookup keeps
// the last addresses of a host. The node resolver's upstream and root servers are neither: the resolver
// queries them from the host network namespace, so an exemption would only let task code reach them in an
// opted-out range.
func TestExemptAddresses(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Settings.DNS.Upstreams = []string{"1.1.1.1", UpstreamHost, "[2606:4700:4700::1111]:53"}
		c.Settings.DNS.RootServers = []string{"198.41.0.4:53"}
	})
	h.orch.config.EndpointHosts = []string{"api.example.com", "198.51.100.20", "s3.example.com"}
	h.orch.config.Registry.Host = "registry.example.com:5000"
	lookups := map[string][]netip.Addr{
		"api.example.com":      {netip.MustParseAddr("::ffff:192.0.2.10"), netip.MustParseAddr("2001:db8::10")},
		"s3.example.com":       {netip.MustParseAddr("192.0.2.11")},
		"registry.example.com": {netip.MustParseAddr("192.0.2.20")},
	}
	var mu sync.Mutex
	h.d.lookupNetIP = func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		mu.Lock()
		defer mu.Unlock()
		return fakeLookup(lookups)(ctx, network, host)
	}
	conf := filepath.Join(t.TempDir(), "resolv.conf")
	if err := os.WriteFile(conf, []byte("nameserver 127.0.0.11\n# ExtServers: [host(192.0.2.53) 127.0.0.53]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.d.resolvConf = conf
	s := bareSession(t, h)

	// The serving node resolver's host nameservers (loopback dropped).
	spec := "sha256:" + strings.Repeat("ab", 32)
	labels, err := container.ManagedLabels(container.KindResolver, container.Identity{Node: h.orch.nodeID, SpecHash: spec})
	if err != nil {
		t.Fatal(err)
	}
	h.docker.addContainer(resolverName(h.orch.nodeID, spec), labels, dcontainer.StateRunning)
	h.docker.setHealth(resolverName(h.orch.nodeID, spec), dcontainer.Healthy, 0, `{"v":1,"spec":"`+spec+`","hostNameservers":["192.0.2.99","127.0.0.53"]}`)
	h.d.resolver.Store(&resolverReport{report: api.NodeResolverReport{State: api.ResolverReady, Spec: spec}})

	v4, v6 := s.exemptAddresses(t.Context())
	want4 := []string{"127.0.0.1/32", "192.0.2.10/32", "192.0.2.11/32", "192.0.2.20/32", "198.51.100.20/32"}
	want6 := []string{"2001:db8::10/128"}
	if !slices.Equal(v4, want4) || !slices.Equal(v6, want6) {
		t.Errorf("exempt\n v4 = %q\n v6 = %q\nwant\n v4 = %q\n v6 = %q", v4, v6, want4, want6)
	}
	dns4, dns6 := s.nameserverAddresses()
	if want := []string{"192.0.2.53/32", "192.0.2.99/32"}; !slices.Equal(dns4, want) || len(dns6) != 0 || dns6 == nil {
		t.Errorf("nameservers v4 = %q, v6 = %q, want %q and none", dns4, dns6, want)
	}
	for _, server := range []string{"1.1.1.1/32", "198.41.0.4/32", "2606:4700:4700::1111/128"} {
		if slices.Contains(v4, server) || slices.Contains(v6, server) || slices.Contains(dns4, server) || slices.Contains(dns6, server) {
			t.Errorf("the upstream or root server %s is exempt", server)
		}
	}

	// The lookups fail and the resolver is gone: the last addresses stay exempt.
	mu.Lock()
	lookups = map[string][]netip.Addr{}
	mu.Unlock()
	h.docker.mu.Lock()
	for id, c := range h.docker.containers {
		if strings.HasPrefix(c.name, "scantor-dns-") {
			delete(h.docker.containers, id)
		}
	}
	h.docker.mu.Unlock()
	if v4b, v6b := s.exemptAddresses(t.Context()); !slices.Equal(v4b, want4) || !slices.Equal(v6b, want6) {
		t.Errorf("after failed lookups: v4 = %q, v6 = %q", v4b, v6b)
	}
	if dns4b, _ := s.nameserverAddresses(); !slices.Equal(dns4b, dns4) {
		t.Errorf("after the resolver is gone: nameservers %q, want %q", dns4b, dns4)
	}
	// A host that resolves differently now: the old and the new addresses are exempt.
	mu.Lock()
	lookups = map[string][]netip.Addr{"s3.example.com": {netip.MustParseAddr("192.0.2.12")}}
	mu.Unlock()
	if v4c, _ := s.exemptAddresses(t.Context()); !slices.Contains(v4c, "192.0.2.11/32") || !slices.Contains(v4c, "192.0.2.12/32") {
		t.Errorf("after a changed lookup: v4 = %q", v4c)
	}
	if hostWithoutPort("[2001:db8::1]:5000") != "2001:db8::1" || hostWithoutPort("registry.example.com") != "registry.example.com" || hostWithoutPort("[2001:db8::1]") != "2001:db8::1" {
		t.Error("hostWithoutPort")
	}
}

// The descriptor of an assignments response (R29, R40): a missing key changes nothing, null drops the list,
// the sha256 of the held list adopts its new revision without a fetch, any other list is fetched.
func TestSetOptOutWant(t *testing.T) {
	h := newHarness(t, nil)
	s := bareSession(t, h)
	d := s.d
	s.setOptOutWant(api.OptOutField{})
	if d.optOutKnown.Load() || kicked(s.netpolCh) || kicked(s.optOutFetchCh) || kicked(s.resolverCh) {
		t.Fatal("a missing key changed something")
	}
	if _, known := d.optOutDomains(); known {
		t.Fatal("known before any descriptor")
	}

	s.setOptOutWant(api.OptOutField{Present: true})
	if !d.optOutKnown.Load() || !kicked(s.netpolCh) || !kicked(s.resolverCh) || kicked(s.optOutFetchCh) {
		t.Fatal("null: known, netpol and resolver kicked, no fetch")
	}
	s.setOptOutWant(api.OptOutField{Present: true})
	if kicked(s.netpolCh) || kicked(s.resolverCh) {
		t.Error("a repeated null kicked")
	}

	want := optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict)
	s.setOptOutWant(api.OptOutField{Present: true, Value: want})
	if !kicked(s.optOutFetchCh) || kicked(s.netpolCh) || d.optOutWant.Load().Revision != 7 {
		t.Fatal("a new descriptor wakes the fetch loop")
	}
	s.setOptOutWant(api.OptOutField{Present: true, Value: optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict)})
	if kicked(s.optOutFetchCh) {
		t.Error("the same descriptor kicked the fetch again")
	}

	// The list was fetched; a newer revision of the same list is adopted without a fetch.
	held := &optOutList{Revision: 7, SHA256: testOptOutSHA, V4: []string{"192.0.2.0/24"}, V6: []string{}, Domains: []string{"example.org"}}
	d.optOutList.Store(held)
	s.setOptOutWant(api.OptOutField{Present: true, Value: optOutDesc(8, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict)})
	if kicked(s.optOutFetchCh) || !kicked(s.netpolCh) || d.optOutList.Load().Revision != 8 || held.Revision != 7 {
		t.Errorf("adoption: fetch kicked or held revision %d", d.optOutList.Load().Revision)
	}
	// Another list is fetched.
	s.setOptOutWant(api.OptOutField{Present: true, Value: optOutDesc(9, testOptOutSHA2, revPtr(9), api.OptOutEnforcementStrict)})
	if !kicked(s.optOutFetchCh) || kicked(s.netpolCh) {
		t.Error("a list with another sha256 is fetched")
	}
	// null with a held domain list: the resolver is woken.
	s.setOptOutWant(api.OptOutField{Present: true})
	if d.optOutList.Load() != nil || d.optOutWant.Load() != nil || !kicked(s.netpolCh) || !kicked(s.resolverCh) {
		t.Error("null drops the held list and wakes netpol and the resolver")
	}
	if domains, known := d.optOutDomains(); !known || domains != nil {
		t.Errorf("domains after null = %v, %v", domains, known)
	}
}

// fetchOptOut stores a validated list, wakes netpol always and the resolver only when the domains changed;
// a failure keeps the held list and leaves a pending error.
func TestFetchOptOut(t *testing.T) {
	h := newHarness(t, nil)
	s := bareSession(t, h)
	d := s.d
	d.optOutWant.Store(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict))
	h.orch.setOptOut(nil, testOptOutList(7, testOptOutSHA))
	if retry, stop := s.fetchOptOut(); retry || stop {
		t.Fatalf("fetch = retry %v stop %v", retry, stop)
	}
	held := d.optOutList.Load()
	if held == nil || held.Revision != 7 || !slices.Equal(held.Domains, []string{"example.org"}) || !d.optOutKnown.Load() {
		t.Fatalf("held = %+v", held)
	}
	if !kicked(s.netpolCh) || !kicked(s.resolverCh) {
		t.Error("the first fetch wakes netpol and the resolver")
	}
	if domains, known := d.optOutDomains(); !known || !slices.Equal(domains, []string{"example.org"}) {
		t.Errorf("optOutDomains = %v, %v", domains, known)
	}

	// Other prefixes, the same domains: the resolver is not woken.
	next := testOptOutList(8, testOptOutSHA2)
	next.V4 = []string{"203.0.113.0/24"}
	d.optOutWant.Store(optOutDesc(8, testOptOutSHA2, revPtr(8), api.OptOutEnforcementStrict))
	h.orch.setOptOut(nil, next)
	if retry, _ := s.fetchOptOut(); retry || !kicked(s.netpolCh) || kicked(s.resolverCh) {
		t.Errorf("prefix change: retry %v, resolver kicked", retry)
	}
	// Other domains: the resolver is woken.
	next = testOptOutList(9, testOptOutSHA3)
	next.Domains = []string{"example.net"}
	d.optOutWant.Store(optOutDesc(9, testOptOutSHA3, revPtr(9), api.OptOutEnforcementStrict))
	h.orch.setOptOut(nil, next)
	if _, _ = s.fetchOptOut(); !kicked(s.resolverCh) {
		t.Error("a domain change does not wake the resolver")
	}

	// The master compiled another list than the descriptor names: retried.
	d.optOutWant.Store(optOutDesc(10, testOptOutSHA, nil, api.OptOutEnforcementStrict))
	if retry, _ := s.fetchOptOut(); !retry {
		t.Error("a list other than the descriptor's is not retried")
	}

	// A failed request keeps the held list; the error is pending.
	heldBefore := d.optOutList.Load()
	h.orch.fail("opt-out", fakeFailure{status: 500, code: "internal"})
	if retry, stop := s.fetchOptOut(); !retry || stop || d.optOutList.Load() != heldBefore || *d.optOutFetchErr.Load() != api.OptOutErrFetchFailed {
		t.Errorf("failure: retry %v stop %v err %v", retry, stop, d.optOutFetchErr.Load())
	}
	h.orch.clearFailures()
	// A list beyond the domain byte bound is tooLarge.
	big := testOptOutList(11, testOptOutSHA2)
	big.Domains = bigDomainList()
	h.orch.setOptOut(nil, big)
	if retry, _ := s.fetchOptOut(); !retry || d.optOutList.Load() != heldBefore || *d.optOutFetchErr.Load() != api.OptOutErrTooLarge {
		t.Errorf("too large: retry %v err %v", retry, *d.optOutFetchErr.Load())
	}
	// A 401 ends the session's loop.
	h.orch.fail("opt-out", fakeFailure{status: 401, code: "unauthorized"})
	if _, stop := s.fetchOptOut(); !stop {
		t.Error("a 401 does not stop the fetch loop")
	}
}

// R32: under strict enforcement with a required revision, worker creation waits until the last apply
// covers every current bridge with that revision, at most resolverSettle, then fails.
func TestOptOutWait(t *testing.T) {
	h := newHarness(t, nil)
	s := bareSession(t, h)
	d := s.d
	now := time.Unix(1_800_000_000, 0)
	d.now = func() time.Time { return now }
	d.t.resolverSettle, d.t.resolverPoll = 10*time.Second, time.Second
	s.setBridges([]netBridge{{Network: "scantor-workers", Iface: "br-a", Primary: true}})

	for name, want := range map[string]*api.NodeOptOutDescriptor{
		"no list":              nil,
		"bestEffort":           optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementBestEffort),
		"no required revision": optOutDesc(7, testOptOutSHA, nil, api.OptOutEnforcementStrict),
	} {
		d.optOutWant.Store(want)
		if wait, failed := s.optOutWait(); wait != 0 || failed {
			t.Errorf("%s: wait %v failed %v", name, wait, failed)
		}
	}

	d.optOutWant.Store(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict))
	if wait, failed := s.optOutWait(); wait != time.Second || failed {
		t.Fatalf("not applied: wait %v failed %v", wait, failed)
	}
	now = now.Add(9500 * time.Millisecond)
	if wait, failed := s.optOutWait(); wait != 500*time.Millisecond || failed {
		t.Fatalf("near the end: wait %v failed %v", wait, failed)
	}
	now = now.Add(time.Second)
	if wait, failed := s.optOutWait(); wait != 0 || !failed {
		t.Fatalf("after resolverSettle: wait %v failed %v", wait, failed)
	}
	// An older revision does not cover the required one.
	d.optOutCovered.Store(&optOutCoverage{revision: 6, ifaces: map[string]bool{"br-a": true}})
	if _, failed := s.optOutWait(); !failed {
		t.Error("revision 6 covers required revision 7")
	}
	// Covered: no wait, and the next wait starts anew.
	d.optOutCovered.Store(&optOutCoverage{revision: 8, ifaces: map[string]bool{"br-a": true}})
	if wait, failed := s.optOutWait(); wait != 0 || failed || s.optOutWaitSince.Load() != 0 {
		t.Errorf("covered: wait %v failed %v", wait, failed)
	}
	// A new bridge the table does not match yet.
	s.setBridges([]netBridge{{Network: "scantor-workers", Iface: "br-b", Primary: true}})
	if !kicked(s.netpolCh) {
		t.Error("a bridge change does not wake the netpol loop")
	}
	if wait, failed := s.optOutWait(); wait == 0 || failed {
		t.Errorf("uncovered bridge: wait %v failed %v", wait, failed)
	}
	s.setBridges([]netBridge{{Network: "scantor-workers", Iface: "br-b", Primary: true}})
	if kicked(s.netpolCh) {
		t.Error("unchanged bridges woke the netpol loop")
	}
}

// The daemon applies the opt-out table with SCANTOR_NODE_EGRESS_DENY=none, on the bridge of its worker
// network, with the master's endpoints exempt and the upstream servers not, and reports it (docs/nodes.md
// §9.4).
func TestNetpolLoopAppliesTheOptOutTable(t *testing.T) {
	h, sim := newOptOutHarness(t, nil)
	h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
	h.start()
	rep := h.waitOptOut("applied", reportIs(api.OptOutApplied, revPtr(7), ""))
	if *rep.SHA256 != testOptOutSHA || rep.V4 != 2 || rep.V6 != 1 || rep.Domains != 1 || !slices.Equal(rep.Networks, []string{container.NetworkWorkers}) {
		t.Errorf("report = %+v", rep)
	}
	in := sim.last()
	n, err := h.docker.NetworkInspect(t.Context(), container.NetworkWorkers, client.NetworkInspectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	bridge := "br-" + n.Network.ID[:12]
	if len(in.EgressDeny) != 0 || in.OptOutMode != NetpolOptOutApply || in.OptOut == nil || in.OptOut.Primary != bridge || !slices.Equal(in.OptOut.Interfaces, []string{bridge}) {
		t.Fatalf("input = %+v", in)
	}
	for _, addr := range []string{"127.0.0.1/32", "192.0.2.20/32"} {
		if !slices.Contains(in.OptOut.Exempt4, addr) {
			t.Errorf("exempt4 %q lacks %s", in.OptOut.Exempt4, addr)
		}
	}
	for _, upstream := range []string{"1.1.1.1/32", "8.8.8.8/32"} {
		if slices.Contains(in.OptOut.Exempt4, upstream) || slices.Contains(in.OptOut.DNS4, upstream) {
			t.Errorf("the upstream server %s is exempt: exempt4 %q, dns4 %q", upstream, in.OptOut.Exempt4, in.OptOut.DNS4)
		}
	}
	if table := sim.nft.current(); !strings.Contains(table, "192.0.2.0-192.0.2.255, 198.51.100.7") || !strings.Contains(table, `"`+bridge+`"`) {
		t.Errorf("table:\n%s", table)
	}
	// The first hello came before any list was known (R29).
	h.orch.mu.Lock()
	first := h.orch.hellos[0].Info.OptOut
	h.orch.mu.Unlock()
	if first != nil {
		t.Errorf("the first hello reported %+v", first)
	}
	if h.d.optOutReportAPI() == nil || h.d.helloRequest(nil).Info.OptOut == nil || !slices.Equal(h.d.helloRequest(nil).Info.OptOut.Networks, rep.Networks) {
		t.Error("hello does not carry the report")
	}
}

// The netpol loop runs on a new list, a bridge change and a reconnect of the Docker event stream; since
// changes only with state or error.
func TestNetpolLoopKicks(t *testing.T) {
	h, sim := newOptOutHarness(t, nil)
	h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
	h.start()
	first := h.waitOptOut("applied 7", reportIs(api.OptOutApplied, revPtr(7), ""))

	next := testOptOutList(8, testOptOutSHA2)
	next.V4 = []string{"203.0.113.0/24"}
	h.orch.setOptOut(optOutDesc(8, testOptOutSHA2, revPtr(8), api.OptOutEnforcementStrict), next)
	rep := h.waitOptOut("applied 8", reportIs(api.OptOutApplied, revPtr(8), ""))
	if !rep.Since.Equal(first.Since.Time) || rep.V4 != 1 {
		t.Errorf("report %+v, since %v → %v", rep, first.Since, rep.Since)
	}
	if !strings.Contains(sim.nft.current(), "203.0.113.0-203.0.113.255") {
		t.Errorf("table:\n%s", sim.nft.current())
	}

	// A recreated worker network has a new bridge.
	runs := sim.runs()
	h.docker.mu.Lock()
	n := h.docker.networks[container.NetworkWorkers]
	n.ID = "c0ffee0000aa" + strings.Repeat("0", 52)
	h.docker.networks[container.NetworkWorkers] = n
	h.docker.mu.Unlock()
	eventually(t, 5*time.Second, "applied on the new bridge", func() bool {
		in := sim.last()
		return sim.runs() > runs && in.OptOut != nil && in.OptOut.Primary == "br-c0ffee0000aa"
	})

	// A reconnect of the event stream (a restarted dockerd has no table) applies it again.
	eventually(t, 5*time.Second, "an event stream", func() bool {
		h.docker.mu.Lock()
		defer h.docker.mu.Unlock()
		return len(h.docker.subs) > 0
	})
	runs = sim.runs()
	h.docker.endEvents()
	eventually(t, 5*time.Second, "applied after the reconnect", func() bool { return sim.runs() > runs })
}

// R30, R13: the rows of the report table of docs/nodes.md §9.4.
func TestOptOutReport(t *testing.T) {
	t.Run("not known", func(t *testing.T) {
		h, sim := newOptOutHarness(t, nil)
		h.start()
		eventually(t, 5*time.Second, "statuses", func() bool { return h.orch.statusCount() > 3 })
		if st := h.orch.lastStatus(); st.Info.OptOut != nil || sim.runs() != 0 || h.helperRuns() != 0 {
			t.Errorf("report %+v, helper runs %d", st.Info.OptOut, h.helperRuns())
		}
	})
	t.Run("the first fetch failed", func(t *testing.T) {
		h, _ := newOptOutHarness(t, nil)
		h.orch.fail("opt-out", fakeFailure{status: 500, code: "internal"})
		h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
		h.start()
		h.waitOptOut("failed", reportIs(api.OptOutFailed, nil, api.OptOutErrFetchFailed))
		eventually(t, 5*time.Second, "fetch retries", func() bool { return h.orch.optOutFetches() >= 3 })
		h.orch.clearFailures()
		h.waitOptOut("applied", reportIs(api.OptOutApplied, revPtr(7), ""))
	})
	t.Run("a domain-only list", func(t *testing.T) {
		h, sim := newOptOutHarness(t, nil)
		list := &api.NodeOptOutList{Revision: 3, SHA256: testOptOutSHA, V4: []string{}, V6: []string{}, Domains: []string{"example.org", "example.net"}}
		h.orch.setOptOut(optOutDesc(3, testOptOutSHA, nil, api.OptOutEnforcementStrict), list)
		h.start()
		rep := h.waitOptOut("applied", reportIs(api.OptOutApplied, revPtr(3), ""))
		if rep.V4 != 0 || rep.V6 != 0 || rep.Domains != 2 || len(rep.Networks) != 0 || rep.Networks == nil {
			t.Errorf("report = %+v", rep)
		}
		if sim.runs() != 1 || sim.last().OptOutMode != NetpolOptOutRemove {
			t.Errorf("helper inputs = %+v", sim.all())
		}
		// A newer revision of the same list: adopted and reported, without a helper run.
		h.orch.setOptOut(optOutDesc(4, testOptOutSHA, nil, api.OptOutEnforcementStrict), nil)
		h.waitOptOut("applied 4", reportIs(api.OptOutApplied, revPtr(4), ""))
		if sim.runs() != 1 || h.orch.optOutFetches() != 1 {
			t.Errorf("helper runs %d, fetches %d", sim.runs(), h.orch.optOutFetches())
		}
	})
	t.Run("a domain-only list whose removal fails", func(t *testing.T) {
		h, sim := newOptOutHarness(t, nil)
		sim.nft.set(true, "")
		h.orch.setOptOut(optOutDesc(3, testOptOutSHA, nil, api.OptOutEnforcementStrict), &api.NodeOptOutList{Revision: 3, SHA256: testOptOutSHA, Domains: []string{"example.org"}})
		h.start()
		h.waitOptOut("applied", reportIs(api.OptOutApplied, revPtr(3), ""))
		time.Sleep(300 * time.Millisecond)
		if sim.runs() != 1 || strings.Count(h.logs.String(), "cannot remove the opt-out table") != 1 {
			t.Errorf("helper runs %d, removal logs %d", sim.runs(), strings.Count(h.logs.String(), "cannot remove the opt-out table"))
		}
	})
	t.Run("no list", func(t *testing.T) {
		h, sim := newOptOutHarness(t, nil)
		h.orch.setOptOut(nil, nil)
		h.start()
		rep := h.waitOptOut("disabled", reportIs(api.OptOutDisabled, nil, ""))
		if rep.SHA256 != nil || rep.Domains != 0 || rep.Networks == nil || len(rep.Networks) != 0 {
			t.Errorf("report = %+v", rep)
		}
		// Once removed, an idle node starts no helper.
		h.docker.endEvents()
		time.Sleep(300 * time.Millisecond)
		if sim.runs() != 1 || sim.last().OptOutMode != NetpolOptOutRemove {
			t.Errorf("helper inputs = %+v", sim.all())
		}
	})
	t.Run("no list and no nft", func(t *testing.T) {
		h, sim := newOptOutHarness(t, nil)
		sim.nft.set(true, "")
		h.orch.setOptOut(nil, nil)
		h.start()
		h.waitOptOut("disabled", reportIs(api.OptOutDisabled, nil, ""))
		time.Sleep(300 * time.Millisecond)
		if sim.runs() != 1 {
			t.Errorf("removal attempts = %d, want 1", sim.runs())
		}
	})
	t.Run("a table of this process that cannot be removed", func(t *testing.T) {
		h, sim := newOptOutHarness(t, nil)
		h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
		h.start()
		h.waitOptOut("applied", reportIs(api.OptOutApplied, revPtr(7), ""))
		sim.nft.set(false, "Error: Could not process rule: Operation not permitted")
		h.orch.setOptOut(nil, nil)
		rep := h.waitOptOut("failed", reportIs(api.OptOutFailed, nil, api.OptOutErrNftFailed))
		if rep.SHA256 != nil || len(rep.Networks) != 0 {
			t.Errorf("report = %+v", rep)
		}
		runs := sim.runs()
		eventually(t, 5*time.Second, "removal retried", func() bool { return sim.runs() >= runs+3 })
		sim.nft.set(false, "")
		h.waitOptOut("disabled", reportIs(api.OptOutDisabled, nil, ""))
	})
	t.Run("apply failures", func(t *testing.T) {
		h, sim := newOptOutHarness(t, nil)
		sim.nft.set(false, "Error: syntax error")
		h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
		h.start()
		h.waitOptOut("failed without a revision", reportIs(api.OptOutFailed, nil, api.OptOutErrNftFailed))
		sim.nft.set(false, "")
		h.waitOptOut("applied", reportIs(api.OptOutApplied, revPtr(7), ""))
		// A newer list fails: the report keeps the revision this process applied.
		sim.nft.set(true, "")
		h.orch.setOptOut(optOutDesc(8, testOptOutSHA2, revPtr(8), api.OptOutEnforcementStrict), testOptOutList(8, testOptOutSHA2))
		rep := h.waitOptOut("failed with revision 7", reportIs(api.OptOutFailed, revPtr(7), api.OptOutErrNoNft))
		if *rep.SHA256 != testOptOutSHA || rep.V4 != 2 || !slices.Equal(rep.Networks, []string{container.NetworkWorkers}) {
			t.Errorf("report = %+v", rep)
		}
		sim.nft.set(false, "")
		sim.setMissing(sim.last().OptOut.Primary)
		h.waitOptOut("bridgeNotFound", reportIs(api.OptOutFailed, revPtr(7), api.OptOutErrBridgeNotFound))
		sim.setMissing()
		sim.setGarbage(true)
		h.waitOptOut("helperFailed", reportIs(api.OptOutFailed, revPtr(7), api.OptOutErrHelperFailed))
		sim.setGarbage(false)
		h.waitOptOut("applied 8", reportIs(api.OptOutApplied, revPtr(8), ""))
	})
	t.Run("skipped without the daemon's image", func(t *testing.T) {
		h := newHarness(t, nil)
		h.d.t.optOutFetchMin, h.d.t.optOutFetchMax = 20*time.Millisecond, 100*time.Millisecond
		h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
		h.start()
		h.waitOptOut("skipped", reportIs(api.OptOutFailed, nil, api.OptOutErrSkipped))
		if h.helperRuns() != 0 {
			t.Error("a helper ran")
		}
	})
	t.Run("no bridge", func(t *testing.T) {
		h, sim := newOptOutHarness(t, func(c *Config) { c.BuiltIn = true; c.EgressDeny = prefixes("169.254.0.0/16") })
		h.docker.addNetwork(network.Network{Name: container.NetworkSandbox, Driver: "macvlan"})
		h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
		h.start()
		h.waitOptOut("noBridge", reportIs(api.OptOutFailed, nil, api.OptOutErrNoBridge))
		// The egress part still runs.
		eventually(t, 5*time.Second, "egress applied", func() bool {
			st := h.orch.lastStatus()
			return st != nil && st.Info.EgressDenyApplied
		})
		for _, in := range sim.all() {
			if in.OptOutMode != NetpolOptOutKeep || len(in.EgressDeny) != 1 {
				t.Errorf("input %+v", in)
			}
		}
	})
	t.Run("a stale list", func(t *testing.T) {
		h, sim := newOptOutHarness(t, nil)
		h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
		h.start()
		first := h.waitOptOut("applied", reportIs(api.OptOutApplied, revPtr(7), ""))
		table := sim.nft.current()
		h.orch.fail("opt-out", fakeFailure{status: 503, code: "unavailable"})
		h.orch.setOptOut(optOutDesc(8, testOptOutSHA2, revPtr(8), api.OptOutEnforcementStrict), testOptOutList(8, testOptOutSHA2))
		rep := h.waitOptOut("stale", reportIs(api.OptOutApplied, revPtr(7), api.OptOutErrFetchFailed))
		if rep.Since.Equal(first.Since.Time) {
			t.Error("since did not change with the error")
		}
		// The same descriptor: the fetch loop retries on its own.
		big := testOptOutList(8, testOptOutSHA2)
		big.Domains = make([]string, resolver.MaxOptOutDomains+1)
		h.orch.setOptOut(optOutDesc(8, testOptOutSHA2, revPtr(8), api.OptOutEnforcementStrict), big)
		h.orch.clearFailures()
		h.waitOptOut("tooLarge", reportIs(api.OptOutApplied, revPtr(7), api.OptOutErrTooLarge))
		if sim.nft.current() != table || h.d.optOutList.Load().Revision != 7 {
			t.Error("the held list was replaced")
		}
		h.orch.setOptOut(optOutDesc(8, testOptOutSHA2, revPtr(8), api.OptOutEnforcementStrict), testOptOutList(8, testOptOutSHA2))
		h.waitOptOut("applied 8", reportIs(api.OptOutApplied, revPtr(8), ""))
	})
}

// The built-in node's table matches scantor-sandbox (the primary bridge) and scantor-egress, where the
// master's test runs and git helpers run.
func TestNetpolLoopOnTheBuiltInNode(t *testing.T) {
	h, sim := newOptOutHarness(t, func(c *Config) { c.BuiltIn = true })
	h.docker.addNetwork(network.Network{Name: container.NetworkSandbox, Driver: "bridge"})
	h.docker.addNetwork(network.Network{Name: container.NetworkEgress, Driver: "bridge", Options: map[string]string{"com.docker.network.bridge.name": "scantor-egr0"}})
	h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
	h.start()
	rep := h.waitOptOut("applied", reportIs(api.OptOutApplied, revPtr(7), ""))
	if !slices.Equal(rep.Networks, []string{container.NetworkEgress, container.NetworkSandbox}) {
		t.Errorf("networks = %q", rep.Networks)
	}
	in := sim.last()
	n, err := h.docker.NetworkInspect(t.Context(), container.NetworkSandbox, client.NetworkInspectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	sandbox := "br-" + n.Network.ID[:12]
	if in.OptOut.Primary != sandbox || !slices.Equal(in.OptOut.Interfaces, sorted(sandbox, "scantor-egr0")) {
		t.Errorf("input = %+v", in.OptOut)
	}
}

func sorted(s ...string) []string {
	slices.Sort(s)
	return s
}

// A pass whose opt-out part failed is retried with backoff instead of after egressEvery (R30).
func TestNetpolLoopBacksOffAfterAFailure(t *testing.T) {
	h, sim := newOptOutHarness(t, nil)
	sim.nft.set(false, "Error: Could not process rule: No such file or directory")
	h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
	h.start()
	eventually(t, 5*time.Second, "three attempts", func() bool { return sim.runs() >= 3 })
	sim.nft.set(false, "")
	h.waitOptOut("applied", reportIs(api.OptOutApplied, revPtr(7), ""))
	runs := sim.runs()
	time.Sleep(300 * time.Millisecond)
	if sim.runs() != runs {
		t.Errorf("%d runs after the success, want none before egressEvery", sim.runs()-runs)
	}
	if !h.logContains("the opt-out list is enforced again") {
		t.Error("the recovery was not logged")
	}
}

// The first failure and each change of its reason are errors under strict enforcement and warnings
// otherwise (with the rootless hint); repeats are debug lines.
func TestOptOutFailureLogLevels(t *testing.T) {
	for _, tc := range []struct {
		enforcement, level string
	}{{api.OptOutEnforcementStrict, "level=ERROR"}, {api.OptOutEnforcementBestEffort, "level=WARN"}} {
		h, sim := newOptOutHarness(t, nil)
		h.docker.rootless = true
		sim.nft.set(true, "")
		h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), tc.enforcement), testOptOutList(7, testOptOutSHA))
		h.start()
		eventually(t, 5*time.Second, "three attempts", func() bool { return sim.runs() >= 3 })
		var loud, debug int
		for _, line := range strings.Split(h.logs.String(), "\n") {
			if !strings.Contains(line, "the opt-out list is not enforced on this node") {
				continue
			}
			switch {
			case strings.Contains(line, tc.level):
				loud++
				if !strings.Contains(line, "error=noNft") || !strings.Contains(line, "DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false") {
					t.Errorf("%s: %s", tc.enforcement, line)
				}
			case strings.Contains(line, "level=DEBUG"):
				debug++
			default:
				t.Errorf("%s: unexpected level: %s", tc.enforcement, line)
			}
		}
		if loud != 1 || debug < 1 {
			t.Errorf("%s: %d %s lines, %d debug lines", tc.enforcement, loud, tc.level, debug)
		}
	}
}

// R29: a new daemon process leaves the table of the previous one alone until it knows the list; a missing
// optOut key (an older orchestrator) keeps it, only an explicit null removes it.
func TestRestartKeepsTheTableUntilTheListIsKnown(t *testing.T) {
	h, sim := newOptOutHarness(t, func(c *Config) { c.EgressDeny = prefixes("169.254.0.0/16") })
	h.start()
	eventually(t, 5*time.Second, "egress applied", func() bool {
		st := h.orch.lastStatus()
		return st != nil && st.Info.EgressDenyApplied
	})
	h.docker.endEvents()
	eventually(t, 5*time.Second, "two helper runs", func() bool { return sim.runs() >= 2 })
	for _, in := range sim.all() {
		if in.OptOutMode != NetpolOptOutKeep {
			t.Errorf("input before the list is known: %+v", in)
		}
	}
	if len(sim.nft.runs()) != 0 {
		t.Errorf("nft ran: %q", sim.nft.runs())
	}
	if _, known := h.d.optOutDomains(); known {
		t.Error("the resolver's domains are known")
	}
	if st := h.orch.lastStatus(); st.Info.OptOut != nil {
		t.Errorf("report %+v before the list is known", st.Info.OptOut)
	}
	h.orch.setOptOut(nil, nil)
	h.waitOptOut("disabled", reportIs(api.OptOutDisabled, nil, ""))
	if runs := sim.nft.runs(); !slices.Equal(runs, []string{optOutRemovalScript}) {
		t.Errorf("nft scripts = %q", runs)
	}
	if domains, known := h.d.optOutDomains(); !known || domains != nil {
		t.Errorf("domains = %v, %v", domains, known)
	}
}

// R40: a descriptor of the held list with a newer revision is adopted without a fetch and reported; a
// revision with another sha256 is fetched.
func TestOptOutDescriptorAdoptsTheSameList(t *testing.T) {
	h, _ := newOptOutHarness(t, nil)
	h.orch.setOptOut(optOutDesc(7, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), testOptOutList(7, testOptOutSHA))
	h.start()
	h.waitOptOut("applied 7", reportIs(api.OptOutApplied, revPtr(7), ""))
	h.orch.setOptOut(optOutDesc(8, testOptOutSHA, revPtr(7), api.OptOutEnforcementStrict), nil)
	h.waitOptOut("applied 8", reportIs(api.OptOutApplied, revPtr(8), ""))
	if n := h.orch.optOutFetches(); n != 1 {
		t.Errorf("fetches = %d, want 1", n)
	}
	h.orch.setOptOut(optOutDesc(9, testOptOutSHA2, revPtr(9), api.OptOutEnforcementStrict), testOptOutList(9, testOptOutSHA2))
	h.waitOptOut("applied 9", reportIs(api.OptOutApplied, revPtr(9), ""))
	if n := h.orch.optOutFetches(); n != 2 {
		t.Errorf("fetches = %d, want 2", n)
	}
}
