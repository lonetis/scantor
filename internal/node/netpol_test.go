package node

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/netip"
	"os/exec"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	dcontainer "github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/mount"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/container"
)

// fakeIptables simulates iptables binaries and their -restore counterparts: chains per binary, with
// DOCKER-USER present for the binaries listed in withDockerUser.
type fakeIptables struct {
	withDockerUser []string
	chains         map[string]map[string][]string // binary → chain → rules
	failRestore    bool
	calls          []string
}

func newFakeIptables(withDockerUser ...string) *fakeIptables {
	f := &fakeIptables{withDockerUser: withDockerUser, chains: map[string]map[string][]string{}}
	for _, b := range withDockerUser {
		f.chains[b] = map[string][]string{dockerUserChain: {"-j RETURN"}}
	}
	return f
}

func (f *fakeIptables) run(_ context.Context, stdin, name string, args ...string) (string, error) {
	f.calls = append(f.calls, strings.TrimSpace(name+" "+strings.Join(args, " ")))
	if len(args) == 0 || args[0] != "-w" {
		return "", errors.New("missing -w")
	}
	args = args[1:]
	if binary, ok := strings.CutSuffix(name, "-restore"); ok {
		return f.restore(binary, stdin, args)
	}
	if stdin != "" {
		return "", fmt.Errorf("unexpected stdin for %s", name)
	}
	chains, ok := f.chains[name]
	if !ok {
		return "iptables: No chain/target/match by that name.", errors.New("exit status 1")
	}
	switch args[0] {
	case "-n":
		if _, ok := chains[args[2]]; !ok {
			return "No chain/target/match by that name.", errors.New("exit status 1")
		}
		return "Chain " + args[2], nil
	case "-S":
		rules, ok := chains[args[1]]
		if !ok {
			return "iptables: No chain/target/match by that name.", errors.New("exit status 1")
		}
		out := "# Warning: iptables-legacy tables present, use iptables-legacy to see them\n-N " + args[1] + "\n"
		for _, r := range rules {
			out += "-A " + args[1] + " " + r + "\n"
		}
		return out, nil
	case "-C":
		if !slices.Contains(chains[args[1]], strings.Join(args[2:], " ")) {
			return "Bad rule", errors.New("exit status 1")
		}
	case "-I":
		chains[args[1]] = append([]string{strings.Join(args[3:], " ")}, chains[args[1]]...)
	default:
		return "", fmt.Errorf("unexpected %v", args)
	}
	return "", nil
}

// restore applies an iptables-restore --noflush input to the filter table as one transaction: a
// declared chain is created or emptied, the -A lines are appended, and nothing changes on an error.
func (f *fakeIptables) restore(binary, input string, args []string) (string, error) {
	if !slices.Equal(args, []string{"--noflush"}) {
		return "", fmt.Errorf("unexpected restore arguments %v", args)
	}
	if f.failRestore {
		return binary + "-restore v1.8.13 (nf_tables): unknown option \"--reject-with\"\nError occurred at line: 3", errors.New("exit status 2")
	}
	chains, ok := f.chains[binary]
	if !ok {
		return "", errors.New("exit status 1")
	}
	next := maps.Clone(chains)
	lines := strings.Split(strings.TrimSuffix(input, "\n"), "\n")
	if len(lines) < 2 || lines[0] != "*filter" || lines[len(lines)-1] != "COMMIT" {
		return "", fmt.Errorf("malformed restore input %q", input)
	}
	for _, line := range lines[1 : len(lines)-1] {
		switch {
		case strings.HasPrefix(line, ":"):
			chain, rest, _ := strings.Cut(line[1:], " ")
			if rest != "- [0:0]" {
				return "", fmt.Errorf("unexpected chain line %q", line)
			}
			next[chain] = []string{}
		case strings.HasPrefix(line, "-A "):
			chain, rule, _ := strings.Cut(strings.TrimPrefix(line, "-A "), " ")
			if _, ok := next[chain]; !ok {
				return "iptables-restore: line 2 failed", errors.New("exit status 1")
			}
			next[chain] = append(next[chain], rule)
		default:
			return "", fmt.Errorf("unexpected restore line %q", line)
		}
	}
	f.chains[binary] = next
	return "", nil
}

// restores returns the -restore calls made so far.
func (f *fakeIptables) restores() []string {
	var out []string
	for _, c := range f.calls {
		if strings.Contains(c, "-restore ") {
			out = append(out, c)
		}
	}
	return out
}

func prefixes(s ...string) []netip.Prefix {
	var out []netip.Prefix
	for _, p := range s {
		out = append(out, netip.MustParsePrefix(p))
	}
	return out
}

func TestEgressApplyNft(t *testing.T) {
	ipt := newFakeIptables("iptables-nft", "ip6tables-nft")
	deny := prefixes("169.254.0.0/16", "fd00:ec2::254/128", "100.100.100.200/32")
	res := EgressApply(t.Context(), deny, ipt.run)
	if !res.Applied || res.Families["ipv4"] != "iptables-nft" || res.Families["ipv6"] != "ip6tables-nft" || len(res.Errors) != 0 {
		t.Fatalf("result = %+v", res)
	}
	want4 := []string{"-d 169.254.0.0/16 -j REJECT --reject-with icmp-admin-prohibited", "-d 100.100.100.200/32 -j REJECT --reject-with icmp-admin-prohibited"}
	if got := ipt.chains["iptables-nft"][EgressChain]; !slices.Equal(got, want4) {
		t.Errorf("ipv4 chain = %q", got)
	}
	if got := ipt.chains["ip6tables-nft"][EgressChain]; !slices.Equal(got, []string{"-d fd00:ec2::254/128 -j REJECT --reject-with icmp6-adm-prohibited"}) {
		t.Errorf("ipv6 chain = %q", got)
	}
	if got := ipt.chains["iptables-nft"][dockerUserChain]; !slices.Equal(got, []string{"-j " + EgressChain, "-j RETURN"}) {
		t.Errorf("DOCKER-USER = %q, want the jump first", got)
	}
	// The chain is filled before the jump to it is inserted.
	restoreAt := slices.Index(ipt.calls, "iptables-nft-restore -w --noflush")
	jumpAt := slices.Index(ipt.calls, "iptables-nft -w -I DOCKER-USER 1 -j SCANTOR-EGRESS")
	if restoreAt < 0 || jumpAt < restoreAt {
		t.Errorf("calls = %q, want the restore before the jump", ipt.calls)
	}
	// Re-applying an intact chain writes nothing and does not duplicate the jump.
	ipt.calls = nil
	res = EgressApply(t.Context(), deny, ipt.run)
	if !res.Applied || len(ipt.chains["iptables-nft"][EgressChain]) != 2 || len(ipt.chains["iptables-nft"][dockerUserChain]) != 2 {
		t.Errorf("second run: %+v %v", res, ipt.chains)
	}
	if r := ipt.restores(); len(r) != 0 {
		t.Errorf("an intact chain was rewritten: %q", r)
	}
}

// The chain is never flushed on its own: a re-apply that has to change it (a firewall tool edited it,
// or the deny list changed) replaces its rules in a single restore transaction, so DOCKER-USER never
// jumps to an empty chain.
func TestEgressApplyReplacesTheChainAtomically(t *testing.T) {
	ipt := newFakeIptables("iptables-nft")
	if res := EgressApply(t.Context(), prefixes("169.254.0.0/16", "100.100.100.200/32"), ipt.run); !res.Applied {
		t.Fatalf("first run = %+v", res)
	}
	ipt.chains["iptables-nft"][EgressChain] = []string{"-d 169.254.0.0/16 -j REJECT --reject-with icmp-admin-prohibited"}
	ipt.calls = nil
	if res := EgressApply(t.Context(), prefixes("169.254.0.0/16", "100.100.100.200/32"), ipt.run); !res.Applied {
		t.Fatalf("repair = %+v", res)
	}
	want := []string{"-d 169.254.0.0/16 -j REJECT --reject-with icmp-admin-prohibited", "-d 100.100.100.200/32 -j REJECT --reject-with icmp-admin-prohibited"}
	if got := ipt.chains["iptables-nft"][EgressChain]; !slices.Equal(got, want) {
		t.Errorf("repaired chain = %q", got)
	}
	if r := ipt.restores(); len(r) != 1 {
		t.Errorf("restores = %q, want exactly one", r)
	}
	for _, c := range ipt.calls {
		if strings.Contains(c, " -F") || strings.Contains(c, " -N") || strings.Contains(c, " -A") {
			t.Errorf("the chain was changed outside the restore transaction: %s", c)
		}
	}
	if n := len(ipt.chains["iptables-nft"][dockerUserChain]); n != 2 {
		t.Errorf("DOCKER-USER has %d rules, want the jump once plus RETURN", n)
	}
}

func TestEgressApplyBackendDetection(t *testing.T) {
	// Docker on iptables-legacy: the nft binary has no DOCKER-USER chain, legacy has.
	ipt := newFakeIptables("iptables-legacy")
	res := EgressApply(t.Context(), prefixes("169.254.0.0/16"), ipt.run)
	if !res.Applied || res.Families["ipv4"] != "iptables-legacy" || ipt.chains["iptables-legacy"][EgressChain] == nil {
		t.Errorf("legacy: %+v", res)
	}
	if _, touched := ipt.chains["iptables-nft"]; touched {
		t.Error("the nft backend was modified")
	}
	// No DOCKER-USER for IPv6 (IPv6 disabled in Docker): the IPv4 rules apply, the result is not applied.
	ipt = newFakeIptables("iptables-nft")
	res = EgressApply(t.Context(), prefixes("169.254.0.0/16", "fd00:ec2::254/128"), ipt.run)
	if res.Applied || res.Families["ipv4"] != "iptables-nft" || res.Families["ipv6"] != "DOCKER-USER chain not found" || len(res.Errors) != 1 {
		t.Errorf("ipv6 missing: %+v", res)
	}
	// Families without CIDRs are not touched.
	ipt = newFakeIptables("iptables-nft")
	res = EgressApply(t.Context(), prefixes("169.254.0.0/16"), ipt.run)
	if _, ok := res.Families["ipv6"]; ok || !res.Applied {
		t.Errorf("ipv4 only: %+v", res)
	}
	for _, c := range ipt.calls {
		if strings.HasPrefix(c, "ip6tables") {
			t.Errorf("ip6tables called without IPv6 CIDRs: %s", c)
		}
	}
}

func TestEgressApplyReportsCommandErrors(t *testing.T) {
	ipt := newFakeIptables("iptables-nft")
	ipt.failRestore = true
	res := EgressApply(t.Context(), prefixes("169.254.0.0/16"), ipt.run)
	if res.Applied || len(res.Errors) != 1 || !strings.Contains(res.Errors[0], "iptables-nft-restore --noflush") || !strings.Contains(res.Errors[0], "reject-with") {
		t.Errorf("result = %+v", res)
	}
	// A failed transaction leaves no jump to a missing or partial chain.
	if got := ipt.chains["iptables-nft"][dockerUserChain]; !slices.Equal(got, []string{"-j RETURN"}) {
		t.Errorf("DOCKER-USER = %q", got)
	}
}

// fakeNft simulates `nft -f -`: it records the scripts and keeps the opt-out table that the last one
// installed ("" when there is none).
type fakeNft struct {
	mu sync.Mutex
	// missing: no nft binary; failOut: every run fails with this output.
	missing bool
	failOut string
	scripts []string
	table   string
}

func (n *fakeNft) run(_ context.Context, stdin, name string, args ...string) (string, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if name != "nft" || !slices.Equal(args, []string{"-f", "-"}) {
		return "", fmt.Errorf("unexpected command %s %v", name, args)
	}
	if n.missing {
		return "", &exec.Error{Name: name, Err: exec.ErrNotFound}
	}
	n.scripts = append(n.scripts, stdin)
	if n.failOut != "" {
		return n.failOut, errors.New("exit status 1")
	}
	if stdin == optOutRemovalScript {
		n.table = ""
	} else {
		n.table = stdin
	}
	return "", nil
}

func (n *fakeNft) set(missing bool, failOut string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.missing, n.failOut = missing, failOut
}

// runs returns the scripts nft got so far.
func (n *fakeNft) runs() []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Clone(n.scripts)
}

func (n *fakeNft) current() string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.table
}

// netpolRunner dispatches nft to nft and everything else to ipt (nil: refused).
func netpolRunner(nft *fakeNft, ipt *fakeIptables) CommandRunner {
	return func(ctx context.Context, stdin, name string, args ...string) (string, error) {
		if name == "nft" {
			return nft.run(ctx, stdin, name, args...)
		}
		if ipt == nil {
			return "", fmt.Errorf("unexpected command %s", name)
		}
		return ipt.run(ctx, stdin, name, args...)
	}
}

func allInterfaces(string) bool { return true }

const testOptOutSHA = "952f3d93a19b846591b916ef1625b1fb24a09ab2616f4b56937195d4da788e8d"

// exampleOptOut is the table of the example in docs/nodes.md §9.4.
func exampleOptOut() *NetpolOptOut {
	return &NetpolOptOut{
		Revision: 7, SHA256: testOptOutSHA, Primary: "br-1a2b3c4d5e6f", Interfaces: []string{"br-1a2b3c4d5e6f"},
		Exempt4: []string{"203.0.113.10/32"}, Exempt6: []string{}, DNS4: []string{"198.51.100.53/32"}, DNS6: []string{},
		V4: []string{"192.0.2.0/24", "198.51.100.7/32"}, V6: []string{"2001:db8::/32"},
	}
}

// renderOptOutRuleset validates a table and renders it, as the helper does before it runs nft.
func renderOptOutRuleset(o *NetpolOptOut) (string, error) {
	parsed, err := parseNetpolOptOut(o)
	if err != nil {
		return "", err
	}
	return renderOptOut(o, parsed), nil
}

// The exact ruleset of docs/nodes.md §9.4: one transaction that creates, deletes and defines the table.
func TestRenderOptOutRuleset(t *testing.T) {
	got, err := renderOptOutRuleset(exampleOptOut())
	if err != nil {
		t.Fatal(err)
	}
	want := `table inet scantor_optout
delete table inet scantor_optout
table inet scantor_optout {
	set ifs {
		type ifname
		elements = { "br-1a2b3c4d5e6f" }
	}
	set exempt4 {
		type ipv4_addr
		flags interval
		elements = { 203.0.113.10 }
	}
	set exempt6 {
		type ipv6_addr
		flags interval
	}
	set dns4 {
		type ipv4_addr
		flags interval
		elements = { 198.51.100.53 }
	}
	set dns6 {
		type ipv6_addr
		flags interval
	}
	set v4 {
		type ipv4_addr
		flags interval
		elements = { 192.0.2.0-192.0.2.255, 198.51.100.7 }
	}
	set v6 {
		type ipv6_addr
		flags interval
		elements = { 2001:db8::-2001:db8:ffff:ffff:ffff:ffff:ffff:ffff }
	}
	chain forward {
		type filter hook forward priority filter - 10; policy accept;
		iifname != @ifs accept
		ct direction reply accept
		ip daddr @dns4 meta l4proto { tcp, udp } th dport 53 accept
		ip6 daddr @dns6 meta l4proto { tcp, udp } th dport 53 accept
		ip daddr @v4 ip daddr != @exempt4 counter reject with icmpx type admin-prohibited
		ip6 daddr @v6 ip6 daddr != @exempt6 counter reject with icmpx type admin-prohibited
	}
}
`
	if got != want {
		t.Errorf("ruleset:\n%s\nwant:\n%s", got, want)
	}
	if optOutRemovalScript != "table inet scantor_optout\ndelete table inet scantor_optout\n" {
		t.Errorf("removal script = %q", optOutRemovalScript)
	}
}

// Overlapping and adjacent prefixes are merged (nft refuses overlapping interval elements), single
// addresses render without a range, interfaces keep their order without duplicates, and an empty set has
// no elements line.
func TestRenderOptOutRulesetMergesRanges(t *testing.T) {
	o := &NetpolOptOut{
		Revision: 1, SHA256: testOptOutSHA, Primary: "br-b", Interfaces: []string{"br-b", "br-a", "br-b"},
		Exempt4: []string{"192.0.2.53", "192.0.2.53/32"}, DNS6: []string{"2001:db8::53", "2001:db8::52/127"},
		V4: []string{
			"10.0.1.0/24", "10.0.0.128/25", "10.0.0.0/25", "10.0.0.5/32", // adjacent and nested: one range
			"192.0.2.8/32", "192.0.2.7", // adjacent addresses
			"203.0.113.9/32",                           // a single address
			"255.255.255.255/32", "255.255.255.254/32", // the end of the family
		},
		V6: []string{"2001:db8::/48", "2001:db8::/32", "2001:db8:1::1/128"},
	}
	got, err := renderOptOutRuleset(o)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"\t\telements = { \"br-b\", \"br-a\" }\n",
		"\tset exempt4 {\n\t\ttype ipv4_addr\n\t\tflags interval\n\t\telements = { 192.0.2.53 }\n\t}\n",
		"\tset exempt6 {\n\t\ttype ipv6_addr\n\t\tflags interval\n\t}\n",
		"\tset dns4 {\n\t\ttype ipv4_addr\n\t\tflags interval\n\t}\n",
		"\tset dns6 {\n\t\ttype ipv6_addr\n\t\tflags interval\n\t\telements = { 2001:db8::52-2001:db8::53 }\n\t}\n",
		"\t\telements = { 10.0.0.0-10.0.1.255, 192.0.2.7-192.0.2.8, 203.0.113.9, 255.255.255.254-255.255.255.255 }\n",
		"\t\telements = { 2001:db8::-2001:db8:ffff:ffff:ffff:ffff:ffff:ffff }\n",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("ruleset lacks %q:\n%s", want, got)
		}
	}
	// Without any address the address sets have no elements line either.
	o = &NetpolOptOut{Revision: 1, SHA256: testOptOutSHA, Primary: "br-a", Interfaces: []string{"br-a"}}
	if got, err = renderOptOutRuleset(o); err != nil || strings.Count(got, "elements") != 1 {
		t.Errorf("ruleset without addresses (%v):\n%s", err, got)
	}
}

// The input is rendered into `nft -f -` by a root helper with NET_ADMIN in the host's network namespace:
// anything that is not a plain interface name, a canonical prefix of the right family or within the bounds
// is refused before nft runs.
func TestValidateNetpolOptOut(t *testing.T) {
	many := make([]string, MaxNetpolPrefixes+1)
	for i := range many {
		many[i] = "192.0.2.0/24"
	}
	manyExempts := make([]string, MaxNetpolExempts+1)
	for i := range manyExempts {
		manyExempts[i] = "192.0.2.53"
	}
	cases := map[string]struct {
		mutate func(o *NetpolOptOut)
		want   string
	}{
		"valid":                     {func(*NetpolOptOut) {}, ""},
		"an injected interface":     {func(o *NetpolOptOut) { o.Interfaces = append(o.Interfaces, `x" } ; flush ruleset ;#`) }, "invalid interface name"},
		"an interface too long":     {func(o *NetpolOptOut) { o.Interfaces = append(o.Interfaces, "br-0123456789abc") }, "invalid interface name"},
		"a primary not listed":      {func(o *NetpolOptOut) { o.Primary = "br-other" }, "primary"},
		"an empty primary":          {func(o *NetpolOptOut) { o.Primary = "" }, "primary"},
		"host bits":                 {func(o *NetpolOptOut) { o.V4 = []string{"192.0.2.1/24"} }, "host bits"},
		"an IPv6 prefix in v4":      {func(o *NetpolOptOut) { o.V4 = []string{"2001:db8::/32"} }, "not an IPv4 prefix"},
		"an IPv4 prefix in v6":      {func(o *NetpolOptOut) { o.V6 = []string{"192.0.2.0/24"} }, "not an IPv6 prefix"},
		"an IPv4-mapped address":    {func(o *NetpolOptOut) { o.V6 = []string{"::ffff:192.0.2.1/128"} }, "not an IPv6 prefix"},
		"a zoned exempt address":    {func(o *NetpolOptOut) { o.Exempt6 = []string{"fe80::1%eth0"} }, "invalid address"},
		"garbage":                   {func(o *NetpolOptOut) { o.V4 = []string{"192.0.2.0/24; flush ruleset"} }, "invalid CIDR"},
		"too many prefixes":         {func(o *NetpolOptOut) { o.V4 = many }, "at most 200000"},
		"too many exempts":          {func(o *NetpolOptOut) { o.Exempt4 = manyExempts }, "at most 1024"},
		"too many nameservers":      {func(o *NetpolOptOut) { o.DNS6 = manyExempts }, "dns4, dns6: at most 1024"},
		"a nameserver CIDR":         {func(o *NetpolOptOut) { o.DNS4 = []string{"198.51.100.0/24; accept"} }, "invalid CIDR"},
		"a nameserver of v6 in v4":  {func(o *NetpolOptOut) { o.DNS4 = []string{"2001:db8::53"} }, "dns4: 2001:db8::53/128 is not an IPv4 prefix"},
		"an uppercase sha256":       {func(o *NetpolOptOut) { o.SHA256 = strings.ToUpper(testOptOutSHA) }, "sha256"},
		"a sha256 with a newline":   {func(o *NetpolOptOut) { o.SHA256 = testOptOutSHA[:63] + "\n" }, "sha256"},
		"an exempt of wrong family": {func(o *NetpolOptOut) { o.Exempt4 = []string{"2001:db8::53"} }, "not an IPv4 prefix"},
	}
	for name, tc := range cases {
		o := exampleOptOut()
		tc.mutate(o)
		_, err := parseNetpolOptOut(o)
		if tc.want == "" {
			if err != nil {
				t.Errorf("%s: %v", name, err)
			}
			continue
		}
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: err = %v, want %q", name, err, tc.want)
		}
		// NetpolApply refuses it as invalidInput without running nft.
		nft := &fakeNft{}
		res := NetpolApply(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutApply, OptOut: o}, nft.run, allInterfaces)
		if res.OptOut.State != api.OptOutFailed || res.OptOut.Error != api.OptOutErrInvalidInput || len(nft.runs()) != 0 || len(res.OptOut.Detail) > maxNetpolDetail {
			t.Errorf("%s: result %+v, nft runs %d", name, res.OptOut, len(nft.runs()))
		}
	}
	if _, err := parseNetpolOptOut(nil); err == nil {
		t.Error("a missing table was accepted")
	}
}

func TestNetpolApply(t *testing.T) {
	// apply: the egress part and the table.
	nft, ipt := &fakeNft{}, newFakeIptables("iptables-nft")
	in := NetpolInput{V: 1, EgressDeny: []string{"169.254.0.0/16"}, OptOutMode: NetpolOptOutApply, OptOut: exampleOptOut()}
	res := NetpolApply(t.Context(), in, netpolRunner(nft, ipt), allInterfaces)
	if res.Egress == nil || !res.Egress.Applied || res.Egress.Families["ipv4"] != "iptables-nft" {
		t.Errorf("egress = %+v", res.Egress)
	}
	want := NetpolOptOutResult{State: api.OptOutApplied, Revision: 7, SHA256: testOptOutSHA, V4: 2, V6: 1}
	if res.OptOut != want {
		t.Errorf("optOut = %+v, want %+v", res.OptOut, want)
	}
	if rules, _ := renderOptOutRuleset(in.OptOut); nft.current() != rules {
		t.Errorf("nft got %q", nft.current())
	}

	// An empty deny list skips the egress part.
	nft = &fakeNft{}
	res = NetpolApply(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutApply, OptOut: exampleOptOut()}, netpolRunner(nft, nil), allInterfaces)
	if res.Egress != nil || res.OptOut.State != api.OptOutApplied {
		t.Errorf("without a deny list: %+v", res)
	}
	if line, _ := json.Marshal(res); !strings.Contains(string(line), `"egress":null`) {
		t.Errorf("result line %s", line)
	}

	// keep: nft is never run.
	nft = &fakeNft{}
	res = NetpolApply(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutKeep}, nft.run, allInterfaces)
	if res.OptOut != (NetpolOptOutResult{}) || len(nft.runs()) != 0 {
		t.Errorf("keep: %+v, %d nft runs", res.OptOut, len(nft.runs()))
	}

	// remove: the removal script.
	res = NetpolApply(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutRemove}, nft.run, allInterfaces)
	if res.OptOut.State != api.OptOutDisabled || !slices.Equal(nft.runs(), []string{optOutRemovalScript}) {
		t.Errorf("remove: %+v, scripts %q", res.OptOut, nft.runs())
	}

	// No nft binary.
	nft = &fakeNft{missing: true}
	for _, mode := range []string{NetpolOptOutApply, NetpolOptOutRemove} {
		in := NetpolInput{V: 1, OptOutMode: mode}
		if mode == NetpolOptOutApply {
			in.OptOut = exampleOptOut()
		}
		if res := NetpolApply(t.Context(), in, nft.run, allInterfaces); res.OptOut.State != api.OptOutFailed || res.OptOut.Error != api.OptOutErrNoNft {
			t.Errorf("%s without nft: %+v", mode, res.OptOut)
		}
	}

	// nft fails: the first line of its output, at most 256 bytes.
	long := "/dev/stdin:3:1-2: Error: " + strings.Repeat("ä", 200)
	nft = &fakeNft{failOut: "\n" + long + "\nsecond line\n"}
	res = NetpolApply(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutApply, OptOut: exampleOptOut()}, nft.run, allInterfaces)
	if res.OptOut.State != api.OptOutFailed || res.OptOut.Error != api.OptOutErrNftFailed || res.OptOut.Detail != truncateUTF8(long, 256) || len(res.OptOut.Detail) > 256 {
		t.Errorf("nft failure: %+v", res.OptOut)
	}
	nft = &fakeNft{failOut: " "}
	if res = NetpolApply(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutRemove}, nft.run, allInterfaces); res.OptOut.Error != api.OptOutErrNftFailed || res.OptOut.Detail != "exit status 1" {
		t.Errorf("silent nft failure: %+v", res.OptOut)
	}
}

// A missing primary bridge means the helper runs in another network namespace (rootless Docker with a
// detached namespace): the installed table is not touched. A missing secondary bridge is rendered anyway,
// since an ifname set matches an interface that appears later.
func TestNetpolApplyChecksOnlyThePrimaryBridge(t *testing.T) {
	o := exampleOptOut()
	o.Primary, o.Interfaces = "br-primary", []string{"br-primary", "br-secondary"}
	exists := func(name string) bool { return name != "br-primary" }
	nft := &fakeNft{}
	res := NetpolApply(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutApply, OptOut: o}, nft.run, exists)
	if res.OptOut.State != api.OptOutFailed || res.OptOut.Error != api.OptOutErrBridgeNotFound || res.OptOut.Detail != "br-primary" || len(nft.runs()) != 0 {
		t.Errorf("missing primary: %+v, %d nft runs", res.OptOut, len(nft.runs()))
	}
	exists = func(name string) bool { return name == "br-primary" }
	res = NetpolApply(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutApply, OptOut: o}, nft.run, exists)
	if res.OptOut.State != api.OptOutApplied || !strings.Contains(nft.current(), `elements = { "br-primary", "br-secondary" }`) {
		t.Errorf("missing secondary: %+v\n%s", res.OptOut, nft.current())
	}
}

// An inconsistent document applies nothing at all, not even the egress part.
func TestNetpolApplyRefusesInconsistentInput(t *testing.T) {
	cases := map[string]NetpolInput{
		"version 2":             {V: 2, OptOutMode: NetpolOptOutKeep, EgressDeny: []string{"169.254.0.0/16"}},
		"unknown mode":          {V: 1, OptOutMode: "flush", EgressDeny: []string{"169.254.0.0/16"}},
		"apply without a table": {V: 1, OptOutMode: NetpolOptOutApply, EgressDeny: []string{"169.254.0.0/16"}},
		"remove with a table":   {V: 1, OptOutMode: NetpolOptOutRemove, OptOut: exampleOptOut(), EgressDeny: []string{"169.254.0.0/16"}},
		"keep with a table":     {V: 1, OptOutMode: NetpolOptOutKeep, OptOut: exampleOptOut()},
	}
	for name, in := range cases {
		nft, ipt := &fakeNft{}, newFakeIptables("iptables-nft")
		res := NetpolApply(t.Context(), in, netpolRunner(nft, ipt), allInterfaces)
		if res.Egress != nil || res.OptOut.State != api.OptOutFailed || res.OptOut.Error != api.OptOutErrInvalidInput {
			t.Errorf("%s: %+v", name, res)
		}
		if len(nft.runs()) != 0 || len(ipt.calls) != 0 {
			t.Errorf("%s: commands ran: nft %d, iptables %q", name, len(nft.runs()), ipt.calls)
		}
	}
	// An invalid deny list fails the egress part only.
	nft := &fakeNft{}
	res := NetpolApply(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutRemove, EgressDeny: []string{"169.254.0.1/16"}}, netpolRunner(nft, nil), allInterfaces)
	if res.Egress == nil || res.Egress.Applied || len(res.Egress.Errors) != 1 || res.OptOut.State != api.OptOutDisabled {
		t.Errorf("invalid deny list: %+v", res)
	}
}

// blockingReader returns its data, then blocks until closed: a hijacked connection whose half-close did
// not reach the container.
type blockingReader struct {
	data   *strings.Reader
	closed chan struct{}
}

func (r *blockingReader) Read(p []byte) (int, error) {
	if r.data.Len() > 0 {
		return r.data.Read(p)
	}
	<-r.closed
	return 0, io.EOF
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) {
	return 0, errors.New("read /dev/stdin: input/output error")
}

func TestDecodeNetpolInput(t *testing.T) {
	doc, err := json.Marshal(NetpolInput{V: 1, EgressDeny: []string{"169.254.0.0/16"}, OptOutMode: NetpolOptOutApply, OptOut: exampleOptOut()})
	if err != nil {
		t.Fatal(err)
	}
	// Exactly one value is read: the decoder returns without EOF.
	r := &blockingReader{data: strings.NewReader(string(doc)), closed: make(chan struct{})}
	defer close(r.closed)
	done := make(chan error, 1)
	var in NetpolInput
	go func() {
		var err error
		in, err = DecodeNetpolInput(r)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil || in.V != 1 || in.OptOut == nil || in.OptOut.Revision != 7 || !slices.Equal(in.EgressDeny, []string{"169.254.0.0/16"}) {
			t.Fatalf("decode = %+v, %v", in, err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the decoder waited for EOF")
	}

	for name, data := range map[string]string{
		"empty":         "",
		"truncated":     string(doc[:len(doc)/2]),
		"not json":      "apply 192.0.2.0/24",
		"unknown field": `{"v":1,"optOutMode":"keep","optOut":null,"egressDeny":[],"flush":true}`,
		"wrong type":    `{"v":"1"}`,
	} {
		if _, err := DecodeNetpolInput(strings.NewReader(data)); !errors.Is(err, ErrNetpolInputInvalid) {
			t.Errorf("%s: err = %v, want ErrNetpolInputInvalid", name, err)
		}
	}
	// A read error is not an invalid document: the command fails with a usage error then.
	if _, err := DecodeNetpolInput(failingReader{}); err == nil || errors.Is(err, ErrNetpolInputInvalid) {
		t.Errorf("read error: %v", err)
	}
	res := InvalidNetpolResult(errors.New(strings.Repeat("x", 300)))
	if res.Egress != nil || res.OptOut.State != api.OptOutFailed || res.OptOut.Error != api.OptOutErrInvalidInput || len(res.OptOut.Detail) != 256 {
		t.Errorf("invalid result = %+v", res)
	}
}

// helperResult lets a started helper container print res and exit.
func helperResult(res NetpolResult) func(f *fakeDocker, c *fakeContainer) {
	return func(f *fakeDocker, c *fakeContainer) {
		if !strings.HasPrefix(c.name, "scantor-netpol-") {
			return
		}
		line, _ := json.Marshal(res)
		f.mu.Lock()
		f.logs[c.name] = "warning: something\n" + string(line) + "\n"
		f.mu.Unlock()
		f.exit(c.name, 0, false)
	}
}

// The helper container of docs/nodes.md §9: the daemon's own image, host network, only NET_ADMIN and
// NET_RAW, read-only rootfs with a tmpfs /run, the xtables lock bound when the host has it, managed
// labels of kind egressHelper, the input on an attached stdin, removed after the run.
func TestNetpolHelperContainer(t *testing.T) {
	docker := newFakeDocker()
	img := docker.addImage("ghcr.io/lonetis/scantor:1.4.0")
	var created []client.ContainerCreateOptions
	docker.createErr = func(opts client.ContainerCreateOptions) error {
		created = append(created, opts)
		if len(created) == 1 {
			return errors.New("Error response from daemon: invalid mount config for type \"bind\": bind source path does not exist: /run/xtables.lock")
		}
		return nil
	}
	var input []byte
	docker.onStdin = func(f *fakeDocker, c *fakeContainer, data []byte) {
		input = data
		helperResult(NetpolResult{Egress: &EgressResult{Applied: true, Families: map[string]string{"ipv4": "iptables-nft"}, Errors: []string{}},
			OptOut: NetpolOptOutResult{State: api.OptOutApplied, Revision: 7, SHA256: testOptOutSHA, V4: 2, V6: 1}})(f, c)
	}
	h := netpolHelper{docker: docker, nodeID: testNodeID, imageID: img.id, timeout: 5 * time.Second, networkMode: "host"}
	in := NetpolInput{V: 1, EgressDeny: []string{"169.254.0.0/16", "fd00:ec2::254/128"}, OptOutMode: NetpolOptOutApply, OptOut: exampleOptOut()}
	res, err := h.run(t.Context(), in)
	if err != nil {
		t.Fatal(err)
	}
	if res.Egress == nil || !res.Egress.Applied || res.OptOut.State != api.OptOutApplied || res.OptOut.Revision != 7 {
		t.Errorf("result = %+v", res)
	}
	var got NetpolInput
	if err := json.Unmarshal(input, &got); err != nil || !reflect.DeepEqual(got, in) {
		t.Errorf("stdin = %s (%v), want %+v", input, err, in)
	}
	if len(created) != 2 {
		t.Fatalf("creates = %d, want a retry without the lock bind", len(created))
	}
	first, second := created[0], created[1]
	if len(first.HostConfig.Mounts) != 1 || first.HostConfig.Mounts[0] != (mount.Mount{Type: mount.TypeBind, Source: "/run/xtables.lock", Target: "/run/xtables.lock"}) {
		t.Errorf("first attempt mounts = %+v", first.HostConfig.Mounts)
	}
	if len(second.HostConfig.Mounts) != 0 {
		t.Errorf("retry mounts = %+v", second.HostConfig.Mounts)
	}
	cfg, hc := second.Config, second.HostConfig
	if second.Name != "scantor-netpol-"+testNodeID || cfg.Image != img.id || cfg.User != "0:0" {
		t.Errorf("name %q image %q user %q", second.Name, cfg.Image, cfg.User)
	}
	if !slices.Equal(cfg.Entrypoint, []string{"/usr/local/bin/scantor"}) || !slices.Equal(cfg.Cmd, []string{"node", "netpol-apply"}) {
		t.Errorf("command = %v %v", cfg.Entrypoint, cfg.Cmd)
	}
	if !cfg.OpenStdin || !cfg.StdinOnce || !cfg.AttachStdin || cfg.Tty {
		t.Errorf("stdin config: OpenStdin %v StdinOnce %v AttachStdin %v Tty %v", cfg.OpenStdin, cfg.StdinOnce, cfg.AttachStdin, cfg.Tty)
	}
	if cfg.Labels["scantor.kind"] != "egressHelper" || cfg.Labels["scantor.node"] != testNodeID || cfg.Labels["traefik.enable"] != "false" {
		t.Errorf("labels = %v", cfg.Labels)
	}
	if string(hc.NetworkMode) != "host" || !slices.Equal(hc.CapDrop, []string{"ALL"}) || !slices.Equal(hc.CapAdd, []string{"NET_ADMIN", "NET_RAW"}) ||
		!slices.Equal(hc.SecurityOpt, []string{"no-new-privileges:true"}) || !hc.ReadonlyRootfs || hc.Tmpfs["/run"] != "size=1m" || hc.Privileged || hc.UsernsMode != "" {
		t.Errorf("host config = %+v", hc)
	}
	// The daemon reads the helper's result from its logs, whatever the engine's default log driver.
	if hc.LogConfig.Type != "local" || !maps.Equal(hc.LogConfig.Config, map[string]string{"max-size": "1m", "max-file": "1", "compress": "false"}) {
		t.Errorf("log config = %+v", hc.LogConfig)
	}
	if docker.container("scantor-netpol-"+testNodeID) != nil {
		t.Error("the helper container was not removed")
	}
}

// Under user namespace remapping the engine refuses a host-network container that does not share the
// host's user namespace: the helper sets UsernsMode host then, and only for the host network.
func TestNetpolHelperUsernsRemap(t *testing.T) {
	for _, tc := range []struct {
		userns  bool
		network string
		want    dcontainer.UsernsMode
	}{{true, "host", "host"}, {false, "host", ""}, {true, "scantor-test-netns", ""}} {
		docker := newFakeDocker()
		img := docker.addImage("scantor:dev")
		docker.addNetwork(network.Network{Name: "scantor-test-netns", Driver: "bridge"})
		var created *client.ContainerCreateOptions
		docker.createErr = func(opts client.ContainerCreateOptions) error {
			created = &opts
			return nil
		}
		docker.onStart = helperResult(NetpolResult{OptOut: NetpolOptOutResult{}})
		h := netpolHelper{docker: docker, nodeID: testNodeID, imageID: img.id, timeout: 5 * time.Second, networkMode: tc.network, userns: tc.userns}
		if _, err := h.run(t.Context(), NetpolInput{V: 1, OptOutMode: NetpolOptOutKeep}); err != nil {
			t.Fatal(err)
		}
		if created == nil || created.HostConfig.UsernsMode != tc.want {
			t.Errorf("userns %v network %s: UsernsMode = %q, want %q", tc.userns, tc.network, created.HostConfig.UsernsMode, tc.want)
		}
	}
}

func TestNetpolHelperFailures(t *testing.T) {
	docker := newFakeDocker()
	img := docker.addImage("scantor:dev")
	h := netpolHelper{docker: docker, nodeID: testNodeID, imageID: img.id, timeout: 5 * time.Second, networkMode: "host"}
	in := NetpolInput{V: 1, OptOutMode: NetpolOptOutKeep, EgressDeny: []string{"169.254.0.0/16"}}

	// A foreign container with the helper's name is never removed; the run fails.
	foreign := docker.addContainer("scantor-netpol-"+testNodeID, map[string]string{"app": "x"}, dcontainer.StateRunning)
	if _, err := h.run(t.Context(), in); err == nil || !strings.Contains(err.Error(), "foreign") {
		t.Errorf("err = %v", err)
	}
	if docker.container(foreign.id) == nil {
		t.Fatal("the foreign container was removed")
	}
	docker.mu.Lock()
	delete(docker.containers, foreign.id)
	docker.mu.Unlock()

	// A leftover helper of this node is removed first.
	labels, err := container.ManagedLabels(container.KindEgressHelper, container.Identity{Node: testNodeID})
	if err != nil {
		t.Fatal(err)
	}
	leftover := docker.addContainer("scantor-netpol-"+testNodeID, labels, dcontainer.StateExited)
	docker.onStart = func(f *fakeDocker, c *fakeContainer) {
		f.mu.Lock()
		f.logs[c.name] = "exec failed\n"
		f.mu.Unlock()
		f.exit(c.name, 1, false)
	}
	if _, err := h.run(t.Context(), in); err == nil || !strings.Contains(err.Error(), "printed no result") {
		t.Errorf("err = %v", err)
	}
	if docker.container(leftover.id) != nil {
		t.Error("the leftover helper was not removed")
	}

	// An attach failure fails the run, and the container is removed.
	docker.attachErr = errors.New("attach refused")
	if _, err := h.run(t.Context(), in); err == nil || !strings.Contains(err.Error(), "attach to netpol helper") {
		t.Errorf("err = %v", err)
	}
	if docker.container("scantor-netpol-"+testNodeID) != nil {
		t.Error("the helper container was not removed after the attach failure")
	}
}

// stdinShot returns a oneShot of the netpol helper's kind with stdin, and its create function.
func stdinShot(docker *fakeDocker, timeout time.Duration, stdin string) (oneShot, func(ctx context.Context, name string) (string, error)) {
	img := docker.addImage("scantor:dev")
	labels, _ := container.ManagedLabels(container.KindEgressHelper, container.Identity{Node: testNodeID})
	o := oneShot{docker: docker, kind: container.KindEgressHelper, nodeID: testNodeID, timeout: timeout, what: "netpol helper", stdin: []byte(stdin)}
	create := func(ctx context.Context, name string) (string, error) {
		res, err := docker.ContainerCreate(ctx, client.ContainerCreateOptions{Name: name, Config: &dcontainer.Config{
			Image: img.id, Labels: labels, OpenStdin: true, StdinOnce: true, AttachStdin: true,
		}})
		return res.ID, err
	}
	return o, create
}

// The input is attached before the start, written after it with a deadline and half-closed; the
// connection is closed only after the container exited.
func TestOneShotWritesStdinAfterTheStart(t *testing.T) {
	docker := newFakeDocker()
	o, create := stdinShot(docker, 5*time.Second, `{"v":1}`)
	var atStart, atExit []string
	var deadline time.Time
	docker.onStart = func(_ *fakeDocker, c *fakeContainer) { atStart = c.stdin.events() }
	docker.onStdin = func(f *fakeDocker, c *fakeContainer, data []byte) {
		atExit = c.stdin.events()
		c.stdin.mu.Lock()
		deadline = c.stdin.writeDeadline
		c.stdin.mu.Unlock()
		f.mu.Lock()
		f.logs[c.name] = "read " + string(data) + "\n"
		f.mu.Unlock()
		f.exit(c.name, 0, false)
	}
	started := time.Now()
	stdout, _, err := o.run(t.Context(), create)
	if err != nil || stdout != "read {\"v\":1}\n" {
		t.Fatalf("run = %q, %v", stdout, err)
	}
	if len(atStart) != 0 {
		t.Errorf("stdin events at the start = %q, want none (attached, nothing written)", atStart)
	}
	if !slices.Equal(atExit, []string{"write", "closeWrite"}) {
		t.Errorf("stdin events at the exit = %q, want write and closeWrite without close", atExit)
	}
	if deadline.Before(started.Add(4*time.Second)) || deadline.After(time.Now().Add(5*time.Second)) {
		t.Errorf("write deadline %v, want about now + timeout", deadline)
	}
	docker.mu.Lock()
	calls := slices.Clone(docker.calls)
	docker.mu.Unlock()
	attachAt := slices.IndexFunc(calls, func(c string) bool { return strings.HasPrefix(c, "attach ") })
	startAt := slices.IndexFunc(calls, func(c string) bool { return strings.HasPrefix(c, "start ") })
	if attachAt < 0 || startAt < attachAt {
		t.Errorf("calls = %q, want the attach before the start", calls)
	}
}

// A write the container never reads ends at the timeout of the run; it never stalls the caller longer.
func TestOneShotStuckStdinWriteIsBounded(t *testing.T) {
	docker := newFakeDocker()
	docker.stallStdin = true
	o, create := stdinShot(docker, 300*time.Millisecond, `{"v":1}`)
	var conn *fakeConn
	docker.onStart = func(f *fakeDocker, c *fakeContainer) { conn = c.stdin }
	started := time.Now()
	_, _, err := o.run(t.Context(), create)
	if err == nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the timeout", err)
	}
	if elapsed := time.Since(started); elapsed > 3*time.Second {
		t.Errorf("run took %v with a timeout of 300ms", elapsed)
	}
	eventually(t, 5*time.Second, "the write ended", func() bool {
		ev := conn.events()
		return slices.Contains(ev, "close") && (slices.Contains(ev, "write closed") || slices.Contains(ev, "write timeout"))
	})
	if docker.container("scantor-netpol-"+testNodeID) != nil {
		t.Error("the container was not removed")
	}

	// A container that exits without reading its input: its result line decides, the stuck write does
	// not delay it.
	docker = newFakeDocker()
	docker.stallStdin = true
	o, create = stdinShot(docker, 5*time.Second, `{"v":1}`)
	docker.onStart = func(f *fakeDocker, c *fakeContainer) {
		conn = c.stdin
		f.mu.Lock()
		f.logs[c.name] = "done\n"
		f.mu.Unlock()
		f.exit(c.name, 0, false)
	}
	started = time.Now()
	stdout, _, err := o.run(t.Context(), create)
	if err != nil || stdout != "done\n" || time.Since(started) > 2*time.Second {
		t.Fatalf("run = %q, %v after %v", stdout, err, time.Since(started))
	}
	eventually(t, 5*time.Second, "the write ended", func() bool { return slices.Contains(conn.events(), "write closed") })
}

// The daemon applies the deny list after hello, reports egressDenyApplied and skips the helper when it
// does not know its own image.
func TestEgressLoopReportsTheResult(t *testing.T) {
	h, sim := newOptOutHarness(t, func(c *Config) { c.EgressDeny = prefixes("169.254.0.0/16") })
	h.start()
	eventually(t, 5*time.Second, "egressDenyApplied", func() bool {
		st := h.orch.lastStatus()
		return st != nil && st.Info.EgressDenyApplied
	})
	if in := sim.last(); !slices.Equal(in.EgressDeny, []string{"169.254.0.0/16"}) || in.OptOutMode != NetpolOptOutKeep {
		t.Errorf("input = %+v", in)
	}
	// One pass at session start (the first network check's kick coalesces with it), the next after egressEvery.
	time.Sleep(200 * time.Millisecond)
	if n := sim.runs(); n != 1 {
		t.Errorf("%d helper runs at session start, want 1", n)
	}

	// The daemon passes the engine's user namespace remapping on to the helper.
	remapped, _ := newOptOutHarness(t, func(c *Config) { c.EgressDeny = prefixes("169.254.0.0/16") })
	remapped.docker.userns = true
	var usernsMode atomic.Value
	remapped.docker.createErr = func(opts client.ContainerCreateOptions) error {
		if strings.HasPrefix(opts.Name, "scantor-netpol-") {
			usernsMode.Store(string(opts.HostConfig.UsernsMode))
		}
		return nil
	}
	remapped.start()
	eventually(t, 5*time.Second, "egressDenyApplied under userns-remap", func() bool {
		st := remapped.orch.lastStatus()
		return st != nil && st.Info.EgressDenyApplied
	})
	if mode, _ := usernsMode.Load().(string); mode != "host" {
		t.Errorf("helper UsernsMode under userns-remap = %q, want host", mode)
	}

	skipped := newHarness(t, func(c *Config) { c.EgressDeny = prefixes("169.254.0.0/16") })
	skipped.start()
	eventually(t, 5*time.Second, "skip logged", func() bool { return skipped.logContains("netpol helper is skipped") })
	if st := skipped.orch.lastStatus(); st != nil && st.Info.EgressDenyApplied {
		t.Error("egressDenyApplied without a helper run")
	}
	if skipped.helperRuns() != 0 {
		t.Error("a helper ran without the daemon's image")
	}
}

// A failure that repeats on every run, as the missing DOCKER-USER chain of rootless Docker does, is warned
// about once, with a hint on rootless Docker; the repeats are debug lines (docs/nodes.md §9).
func TestEgressLoopWarnsOnceAboutTheSameFailure(t *testing.T) {
	h, sim := newOptOutHarness(t, func(c *Config) { c.EgressDeny = prefixes("169.254.0.0/16") })
	h.docker.rootless = true
	h.d.t.egressEvery = 50 * time.Millisecond
	sim.mu.Lock()
	sim.ipt = newFakeIptables() // no DOCKER-USER chain
	sim.mu.Unlock()
	h.start()
	eventually(t, 5*time.Second, "three helper runs", func() bool { return sim.runs() >= 3 })
	warnings := 0
	for _, line := range strings.Split(h.logs.String(), "\n") {
		if strings.Contains(line, "level=WARN") && strings.Contains(line, "the egress deny list was not applied completely") {
			warnings++
			if !strings.Contains(line, "rootless Docker") {
				t.Errorf("no rootless hint: %s", line)
			}
		}
	}
	if warnings != 1 {
		t.Errorf("%d warnings about the same failure, want 1", warnings)
	}
	if st := h.orch.lastStatus(); st != nil && st.Info.EgressDenyApplied {
		t.Error("egressDenyApplied after failed runs")
	}
}
