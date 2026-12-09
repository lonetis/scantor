package node

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"

	dcontainer "github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/mount"
	"github.com/moby/moby/client"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/container"
)

// The netpol helper (docs/nodes.md §9, docs/security.md SB-4). A one-shot host-network helper container
// with NET_ADMIN (the daemon's own image) runs `scantor node netpol-apply`, which reads one JSON document
// (NetpolInput) from its standard input and applies two independent parts:
//   - the egress deny list: workers must not reach cloud metadata endpoints or other operator-chosen
//     ranges, so the chain SCANTOR-EGRESS holds a REJECT rule per CIDR and DOCKER-USER jumps to it. It is
//     best effort: failures are logged and reported as egressDenyApplied: false.
//   - the opt-out table: the nftables table inet scantor_optout rejects traffic from the worker bridges
//     to the addresses of the blocklist (docs/nodes.md §9.4).
//
// The input travels on stdin because neither argv nor the environment can carry a blocklist of 200 000
// prefixes (each argument is bounded by MAX_ARG_STRLEN), and the read-only root file system refuses a
// copy into the container.

// EgressChain is the iptables chain of the egress deny list.
const EgressChain = "SCANTOR-EGRESS"

// dockerUserChain is Docker's chain for user rules on forwarded container traffic.
const dockerUserChain = "DOCKER-USER"

// xtablesLock is the lock file iptables-legacy shares with dockerd.
const xtablesLock = "/run/xtables.lock"

// EgressResult is the egress part of the result `scantor node netpol-apply` prints: applied is true only
// when every CIDR of every family is in place; families maps "ipv4"/"ipv6" to the backend used or to the
// error.
type EgressResult struct {
	Applied  bool              `json:"applied"`
	Families map[string]string `json:"families"`
	Errors   []string          `json:"errors"`
}

// CommandRunner runs a command with stdin as its standard input (empty: none) and returns its combined
// output.
type CommandRunner func(ctx context.Context, stdin, name string, args ...string) (string, error)

// ExecRunner runs commands with os/exec.
func ExecRunner(ctx context.Context, stdin, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	out, err := cmd.CombinedOutput()
	return string(out), err
}

type egressFamily struct {
	name     string
	backends []string
	reject   string
}

var egressFamilies = []egressFamily{
	{name: "ipv4", backends: []string{"iptables-nft", "iptables-legacy"}, reject: "icmp-admin-prohibited"},
	{name: "ipv6", backends: []string{"ip6tables-nft", "ip6tables-legacy"}, reject: "icmp6-adm-prohibited"},
}

// EgressApply applies the deny list with iptables (run inside the helper container). For each address
// family with at least one CIDR it picks the first backend (nft, then legacy) whose DOCKER-USER chain
// exists, which must be Docker's own backend, replaces the rules of SCANTOR-EGRESS with REJECT rules
// (which fail fast instead of timing out) in one transaction and makes sure DOCKER-USER jumps to it
// first.
func EgressApply(ctx context.Context, cidrs []netip.Prefix, run CommandRunner) EgressResult {
	res := EgressResult{Applied: true, Families: map[string]string{}, Errors: []string{}}
	for _, fam := range egressFamilies {
		var list []string
		for _, p := range cidrs {
			if (fam.name == "ipv4") == p.Addr().Is4() {
				list = append(list, p.String())
			}
		}
		if len(list) == 0 {
			continue
		}
		backend := ""
		for _, b := range fam.backends {
			if _, err := run(ctx, "", b, "-w", "-n", "-L", dockerUserChain); err == nil {
				backend = b
				break
			}
		}
		if backend == "" {
			res.fail(fam.name, dockerUserChain+" chain not found")
			continue
		}
		if err := applyChain(ctx, run, backend, fam.reject, list); err != nil {
			res.fail(fam.name, err.Error())
			continue
		}
		res.Families[fam.name] = backend
	}
	return res
}

func (r *EgressResult) fail(family, msg string) {
	r.Applied = false
	r.Families[family] = msg
	r.Errors = append(r.Errors, family+": "+msg)
}

// applyChain makes SCANTOR-EGRESS hold exactly one REJECT rule per CIDR, in order, and makes
// DOCKER-USER jump to it first. The rules are replaced with one `<backend>-restore --noflush`
// transaction: declaring the chain creates it, or flushes it within the same commit, and every other
// chain is left alone. Flushing and appending with separate commands would leave the chain empty, and
// the metadata ranges reachable, between the flush and the first append while DOCKER-USER already
// jumps to it. A chain that already holds the desired rules is not written at all. On the first run the
// chain is complete before the jump is inserted.
func applyChain(ctx context.Context, run CommandRunner, ipt, reject string, cidrs []string) error {
	rules := make([]string, len(cidrs))
	for i, c := range cidrs {
		rules[i] = "-A " + EgressChain + " -d " + c + " -j REJECT --reject-with " + reject
	}
	if !chainHolds(ctx, run, ipt, rules) {
		restore := ipt + "-restore"
		input := "*filter\n:" + EgressChain + " - [0:0]\n" + strings.Join(rules, "\n") + "\nCOMMIT\n"
		if out, err := run(ctx, input, restore, "-w", "--noflush"); err != nil {
			return commandError(restore, "--noflush", out, err)
		}
	}
	if _, err := run(ctx, "", ipt, "-w", "-C", dockerUserChain, "-j", EgressChain); err == nil {
		return nil
	}
	if out, err := run(ctx, "", ipt, "-w", "-I", dockerUserChain, "1", "-j", EgressChain); err != nil {
		return commandError(ipt, "-I "+dockerUserChain, out, err)
	}
	return nil
}

// chainHolds reports whether SCANTOR-EGRESS exists and holds exactly rules, in order (`-S` prints
// rules in the restore syntax). Any failure counts as a mismatch, so the chain is rewritten.
func chainHolds(ctx context.Context, run CommandRunner, ipt string, rules []string) bool {
	out, err := run(ctx, "", ipt, "-w", "-S", EgressChain)
	if err != nil {
		return false
	}
	var have []string
	for line := range strings.Lines(out) {
		if line = strings.TrimSpace(line); strings.HasPrefix(line, "-A ") {
			have = append(have, line)
		}
	}
	return slices.Equal(have, rules)
}

func commandError(ipt, op, out string, err error) error {
	msg := strings.TrimSpace(out)
	if msg == "" {
		msg = err.Error()
	}
	return fmt.Errorf("%s %s: %s", ipt, op, truncateUTF8(msg, 512))
}

// The opt-out table (docs/nodes.md §9.4).

// OptOutTable is the nftables table of the opt-out list (family inet).
const OptOutTable = "scantor_optout"

// Opt-out modes of a NetpolInput.
const (
	// NetpolOptOutApply installs the table of NetpolInput.OptOut.
	NetpolOptOutApply = "apply"
	// NetpolOptOutRemove deletes the table.
	NetpolOptOutRemove = "remove"
	// NetpolOptOutKeep leaves nftables untouched (a daemon that does not know the current list yet, R29).
	NetpolOptOutKeep = "keep"
)

// Bounds of the helper's input (docs/nodes.md §9.4).
const (
	// MaxNetpolInputBytes bounds the stdin document of `scantor node netpol-apply`.
	MaxNetpolInputBytes = 64 << 20
	// MaxNetpolPrefixes bounds the prefixes of the opt-out table (V4 and V6 together).
	MaxNetpolPrefixes = 200_000
	// MaxNetpolExempts bounds each exempt and each nameserver list.
	MaxNetpolExempts = 1024
	// maxNetpolDetail bounds the detail of an opt-out result.
	maxNetpolDetail = 256
)

// NetpolInput is the stdin document of `scantor node netpol-apply`.
type NetpolInput struct {
	V int `json:"v"` // 1
	// EgressDeny are the CIDRs of SCANTOR_NODE_EGRESS_DENY; empty skips the egress part (result egress: null).
	EgressDeny []string `json:"egressDeny"`
	// OptOutMode is apply (OptOut set), remove (delete the table) or keep (leave nft untouched, R29).
	OptOutMode string `json:"optOutMode"`
	// OptOut is the opt-out table to install; set exactly when OptOutMode is apply.
	OptOut *NetpolOptOut `json:"optOut"`
}

// NetpolOptOut is the content of the opt-out table.
type NetpolOptOut struct {
	Revision int64  `json:"revision"`
	SHA256   string `json:"sha256"`
	// Primary is the bridge of the node's own worker network (scantor-workers / scantor-sandbox); it must
	// exist.
	Primary string `json:"primary"`
	// Interfaces are every worker bridge name incl. Primary, sorted; the names need not exist (an ifname set
	// matches an interface that appears later).
	Interfaces []string `json:"interfaces"`
	// Exempt4 and Exempt6 are addresses or CIDRs that are never rejected.
	Exempt4 []string `json:"exempt4"`
	Exempt6 []string `json:"exempt6"`
	// DNS4 and DNS6 are addresses or CIDRs to which DNS (TCP and UDP port 53) is never rejected: the host
	// nameservers that Docker's embedded DNS dials across the worker bridge. Other traffic to them is
	// rejected like to any opted-out address.
	DNS4 []string `json:"dns4"`
	DNS6 []string `json:"dns6"`
	// V4 and V6 are the canonical CIDRs of the blocklist.
	V4 []string `json:"v4"`
	V6 []string `json:"v6"`
}

// NetpolResult is the JSON line `scantor node netpol-apply` prints.
type NetpolResult struct {
	// Egress is nil when the egress part was skipped (an empty deny list).
	Egress *EgressResult      `json:"egress"`
	OptOut NetpolOptOutResult `json:"optOut"`
}

// NetpolOptOutResult is the opt-out part of a NetpolResult.
type NetpolOptOutResult struct {
	// State is applied, failed, disabled (removed) or empty (keep).
	State    string `json:"state"`
	Revision int64  `json:"revision,omitempty"`
	SHA256   string `json:"sha256,omitempty"`
	V4       int    `json:"v4"`
	V6       int    `json:"v6"`
	// Error is an api.OptOutErr* code.
	Error string `json:"error,omitempty"`
	// Detail (at most 256 bytes) is logged by the daemon and never reported.
	Detail string `json:"detail,omitempty"`
}

// ErrNetpolInputInvalid marks a stdin document that does not decode; the helper answers it with an
// invalidInput result instead of failing.
var ErrNetpolInputInvalid = errors.New("invalid netpol input")

// DecodeNetpolInput decodes exactly one JSON value of at most MaxNetpolInputBytes from r. It never reads
// beyond that value, so it does not depend on EOF: a hijacked Docker connection may not be able to
// half-close. A document that does not decode is an error wrapping ErrNetpolInputInvalid; any other error
// means that r could not be read.
func DecodeNetpolInput(r io.Reader) (NetpolInput, error) {
	src := &readErrors{r: io.LimitReader(r, MaxNetpolInputBytes)}
	dec := json.NewDecoder(src)
	dec.DisallowUnknownFields()
	var in NetpolInput
	if err := dec.Decode(&in); err != nil {
		if src.err != nil {
			return NetpolInput{}, src.err
		}
		return NetpolInput{}, fmt.Errorf("%w: %w", ErrNetpolInputInvalid, err)
	}
	return in, nil
}

// readErrors remembers the first error of r other than EOF.
type readErrors struct {
	r   io.Reader
	err error
}

func (e *readErrors) Read(p []byte) (int, error) {
	n, err := e.r.Read(p)
	if err != nil && !errors.Is(err, io.EOF) && e.err == nil {
		e.err = err
	}
	return n, err
}

// InvalidNetpolResult is the result for an input that does not decode or is inconsistent: nothing was
// applied.
func InvalidNetpolResult(err error) NetpolResult {
	return NetpolResult{OptOut: NetpolOptOutResult{State: api.OptOutFailed, Error: api.OptOutErrInvalidInput, Detail: truncateUTF8(err.Error(), maxNetpolDetail)}}
}

// InterfaceExists reports whether a network interface of that name exists in the network namespace of
// the process (the helper runs in the host's).
func InterfaceExists(name string) bool {
	_, err := net.InterfaceByName(name)
	return err == nil
}

// NetpolApply runs both parts of the helper (inside the helper container): the egress deny list with
// iptables and the opt-out table with `nft -f -`. ifaceExists checks the primary bridge.
func NetpolApply(ctx context.Context, in NetpolInput, run CommandRunner, ifaceExists func(name string) bool) NetpolResult {
	if err := checkNetpolInput(in); err != nil {
		return InvalidNetpolResult(err)
	}
	var res NetpolResult
	if len(in.EgressDeny) > 0 {
		egress := egressApplyList(ctx, in.EgressDeny, run)
		res.Egress = &egress
	}
	switch in.OptOutMode {
	case NetpolOptOutApply:
		res.OptOut = applyOptOutTable(ctx, in.OptOut, run, ifaceExists)
	case NetpolOptOutRemove:
		if out, err := run(ctx, optOutRemovalScript, "nft", "-f", "-"); err != nil {
			res.OptOut = nftFailure(out, err)
		} else {
			res.OptOut = NetpolOptOutResult{State: api.OptOutDisabled}
		}
	}
	return res
}

// checkNetpolInput checks the document's version and that the opt-out mode and table agree.
func checkNetpolInput(in NetpolInput) error {
	switch {
	case in.V != 1:
		return fmt.Errorf("unsupported input version %d", in.V)
	case in.OptOutMode != NetpolOptOutApply && in.OptOutMode != NetpolOptOutRemove && in.OptOutMode != NetpolOptOutKeep:
		return fmt.Errorf("unknown optOutMode %q", in.OptOutMode)
	case (in.OptOutMode == NetpolOptOutApply) != (in.OptOut != nil):
		return fmt.Errorf("optOut must be set exactly when optOutMode is %s", NetpolOptOutApply)
	}
	return nil
}

// egressApplyList parses the deny list and applies it with EgressApply.
func egressApplyList(ctx context.Context, deny []string, run CommandRunner) EgressResult {
	cidrs, err := ParseCIDRs(strings.Join(deny, ","))
	if err != nil {
		return EgressResult{Applied: false, Families: map[string]string{}, Errors: []string{"egressDeny: " + err.Error()}}
	}
	return EgressApply(ctx, cidrs, run)
}

// applyOptOutTable validates the table, checks that the primary bridge exists and installs the table in
// one nft transaction. A missing primary bridge leaves the installed table untouched: the helper then runs
// in another network namespace than the worker bridges (rootless Docker with a detached network
// namespace), where a table would enforce nothing.
func applyOptOutTable(ctx context.Context, o *NetpolOptOut, run CommandRunner, ifaceExists func(name string) bool) NetpolOptOutResult {
	parsed, err := parseNetpolOptOut(o)
	if err != nil {
		return NetpolOptOutResult{State: api.OptOutFailed, Error: api.OptOutErrInvalidInput, Detail: truncateUTF8(err.Error(), maxNetpolDetail)}
	}
	if !ifaceExists(o.Primary) {
		return NetpolOptOutResult{State: api.OptOutFailed, Error: api.OptOutErrBridgeNotFound, Detail: o.Primary}
	}
	if out, err := run(ctx, renderOptOut(o, parsed), "nft", "-f", "-"); err != nil {
		return nftFailure(out, err)
	}
	return NetpolOptOutResult{State: api.OptOutApplied, Revision: o.Revision, SHA256: o.SHA256, V4: len(o.V4), V6: len(o.V6)}
}

// nftFailure maps a failed nft run to noNft (no nft binary) or nftFailed with the first line of its output.
func nftFailure(out string, err error) NetpolOptOutResult {
	if errors.Is(err, exec.ErrNotFound) {
		return NetpolOptOutResult{State: api.OptOutFailed, Error: api.OptOutErrNoNft, Detail: truncateUTF8(err.Error(), maxNetpolDetail)}
	}
	detail := ""
	for line := range strings.Lines(out) {
		if line = strings.TrimSpace(line); line != "" {
			detail = line
			break
		}
	}
	if detail == "" {
		detail = err.Error()
	}
	return NetpolOptOutResult{State: api.OptOutFailed, Error: api.OptOutErrNftFailed, Detail: truncateUTF8(detail, maxNetpolDetail)}
}

// optOutRemovalScript deletes the table; creating it first makes the deletion succeed when it is missing.
const optOutRemovalScript = "table inet " + OptOutTable + "\ndelete table inet " + OptOutTable + "\n"

// interfaceName is a Linux interface name; the pattern also keeps quotes and nft syntax out of the
// ruleset.
var interfaceName = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,15}$`)

// sha256Hex is a SHA-256 digest in lowercase hex.
var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

// parsedOptOut holds the address sets of a validated table as sorted, disjoint ranges.
type parsedOptOut struct {
	exempt4, exempt6, dns4, dns6, v4, v6 []addrRange
}

// parseNetpolOptOut checks a table before anything is rendered (the helper runs as root with NET_ADMIN in
// the host's network namespace and renders its input into `nft -f -`) and returns its address sets.
func parseNetpolOptOut(o *NetpolOptOut) (parsedOptOut, error) {
	var p parsedOptOut
	if o == nil {
		return p, errors.New("no opt-out table")
	}
	if !sha256Hex.MatchString(o.SHA256) {
		return p, errors.New("sha256: not 64 lowercase hex digits")
	}
	for _, name := range o.Interfaces {
		if !interfaceName.MatchString(name) {
			return p, fmt.Errorf("interfaces: invalid interface name %q", truncateUTF8(name, 64))
		}
	}
	if !interfaceName.MatchString(o.Primary) || !slices.Contains(o.Interfaces, o.Primary) {
		return p, fmt.Errorf("primary: %q is not one of the interfaces", truncateUTF8(o.Primary, 64))
	}
	if n := len(o.V4) + len(o.V6); n > MaxNetpolPrefixes {
		return p, fmt.Errorf("v4, v6: %d prefixes, at most %d", n, MaxNetpolPrefixes)
	}
	if len(o.Exempt4) > MaxNetpolExempts || len(o.Exempt6) > MaxNetpolExempts {
		return p, fmt.Errorf("exempt4, exempt6: at most %d entries each", MaxNetpolExempts)
	}
	if len(o.DNS4) > MaxNetpolExempts || len(o.DNS6) > MaxNetpolExempts {
		return p, fmt.Errorf("dns4, dns6: at most %d entries each", MaxNetpolExempts)
	}
	var err error
	if p.v4, err = parseRanges("v4", o.V4, true); err != nil {
		return p, err
	}
	if p.v6, err = parseRanges("v6", o.V6, false); err != nil {
		return p, err
	}
	if p.exempt4, err = parseRanges("exempt4", o.Exempt4, true); err != nil {
		return p, err
	}
	if p.exempt6, err = parseRanges("exempt6", o.Exempt6, false); err != nil {
		return p, err
	}
	if p.dns4, err = parseRanges("dns4", o.DNS4, true); err != nil {
		return p, err
	}
	if p.dns6, err = parseRanges("dns6", o.DNS6, false); err != nil {
		return p, err
	}
	return p, nil
}

// parseRanges parses the entries of one family (a CIDR without host bits, or an address as a full-length
// prefix) and merges them into sorted, disjoint ranges.
func parseRanges(field string, entries []string, v4 bool) ([]addrRange, error) {
	family := "IPv6"
	if v4 {
		family = "IPv4"
	}
	ranges := make([]addrRange, 0, len(entries))
	for _, e := range entries {
		p, err := parseNetpolPrefix(e)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", field, err)
		}
		if a := p.Addr(); v4 != a.Is4() || a.Is4In6() {
			return nil, fmt.Errorf("%s: %s is not an %s prefix", field, p, family)
		}
		ranges = append(ranges, prefixRange(p))
	}
	return mergeRanges(ranges), nil
}

// parseNetpolPrefix parses a canonical CIDR or a plain address (a full-length prefix).
func parseNetpolPrefix(s string) (netip.Prefix, error) {
	if !strings.Contains(s, "/") {
		a, err := netip.ParseAddr(s)
		if err != nil || a.Zone() != "" {
			return netip.Prefix{}, fmt.Errorf("invalid address %q", truncateUTF8(s, 64))
		}
		return netip.PrefixFrom(a, a.BitLen()), nil
	}
	p, err := netip.ParsePrefix(s)
	if err != nil {
		return netip.Prefix{}, fmt.Errorf("invalid CIDR %q", truncateUTF8(s, 64))
	}
	if p != p.Masked() {
		return netip.Prefix{}, fmt.Errorf("invalid CIDR %q: host bits are set", s)
	}
	return p, nil
}

// addrRange is an inclusive address range of one family.
type addrRange struct{ from, to netip.Addr }

// prefixRange returns the first and the last address of a masked prefix.
func prefixRange(p netip.Prefix) addrRange {
	from := p.Addr()
	b := from.AsSlice()
	for i := range b {
		switch start := i * 8; {
		case start >= p.Bits():
			b[i] = 0xff
		case start+8 > p.Bits():
			b[i] |= byte(0xff >> (p.Bits() - start))
		}
	}
	to, _ := netip.AddrFromSlice(b)
	return addrRange{from: from, to: to}
}

// mergeRanges sorts ranges and merges overlapping and adjacent ones: nft refuses overlapping interval
// elements, so overlaps are merged rather than refused.
func mergeRanges(ranges []addrRange) []addrRange {
	slices.SortFunc(ranges, func(a, b addrRange) int {
		if c := a.from.Compare(b.from); c != 0 {
			return c
		}
		return a.to.Compare(b.to)
	})
	out := ranges[:0]
	for _, r := range ranges {
		if n := len(out); n > 0 {
			last := &out[n-1]
			// Next is invalid after the last address of the family: every later range lies inside then.
			if next := last.to.Next(); !next.IsValid() || r.from.Compare(next) <= 0 {
				if r.to.Compare(last.to) > 0 {
					last.to = r.to
				}
				continue
			}
		}
		out = append(out, r)
	}
	return out
}

// renderOptOut renders a validated table as the nft script that replaces the opt-out table in one
// transaction (create if missing, delete, define; nft applies a file atomically). The chain accepts traffic
// that does not enter from a worker bridge, conntrack replies and DNS to the host nameservers first (accept
// ends only this base chain; Docker's chains at the forward hook still run), then rejects every other packet
// towards an opted-out, non-exempt address, also packets without a conntrack entry (invalid, untracked),
// which `ct direction` does not match (R33).
func renderOptOut(o *NetpolOptOut, p parsedOptOut) string {
	var b strings.Builder
	b.WriteString("table inet " + OptOutTable + "\n")
	b.WriteString("delete table inet " + OptOutTable + "\n")
	b.WriteString("table inet " + OptOutTable + " {\n")
	b.WriteString("\tset ifs {\n\t\ttype ifname\n\t\telements = { ")
	seen := map[string]bool{}
	for _, name := range o.Interfaces {
		if seen[name] {
			continue // a duplicate element would fail the transaction
		}
		if len(seen) > 0 {
			b.WriteString(", ")
		}
		seen[name] = true
		b.WriteString(`"` + name + `"`)
	}
	b.WriteString(" }\n\t}\n")
	writeSet(&b, "exempt4", "ipv4_addr", p.exempt4)
	writeSet(&b, "exempt6", "ipv6_addr", p.exempt6)
	writeSet(&b, "dns4", "ipv4_addr", p.dns4)
	writeSet(&b, "dns6", "ipv6_addr", p.dns6)
	writeSet(&b, "v4", "ipv4_addr", p.v4)
	writeSet(&b, "v6", "ipv6_addr", p.v6)
	b.WriteString("\tchain forward {\n" +
		"\t\ttype filter hook forward priority filter - 10; policy accept;\n" +
		"\t\tiifname != @ifs accept\n" +
		"\t\tct direction reply accept\n" +
		"\t\tip daddr @dns4 meta l4proto { tcp, udp } th dport 53 accept\n" +
		"\t\tip6 daddr @dns6 meta l4proto { tcp, udp } th dport 53 accept\n" +
		"\t\tip daddr @v4 ip daddr != @exempt4 counter reject with icmpx type admin-prohibited\n" +
		"\t\tip6 daddr @v6 ip6 daddr != @exempt6 counter reject with icmpx type admin-prohibited\n" +
		"\t}\n}\n")
	return b.String()
}

// writeSet renders an interval set; a set without elements has no elements line (`{ }` is a syntax
// error).
func writeSet(b *strings.Builder, name, typ string, ranges []addrRange) {
	b.WriteString("\tset " + name + " {\n\t\ttype " + typ + "\n\t\tflags interval\n")
	if len(ranges) > 0 {
		b.WriteString("\t\telements = { ")
		for i, r := range ranges {
			if i > 0 {
				b.WriteString(", ")
			}
			b.WriteString(r.from.String())
			if r.to != r.from {
				b.WriteString("-" + r.to.String())
			}
		}
		b.WriteString(" }\n")
	}
	b.WriteString("\t}\n")
}

// The helper container.

// netpolHelper runs the helper container on the local Docker daemon.
type netpolHelper struct {
	docker  client.APIClient
	nodeID  string
	imageID string
	timeout time.Duration
	// networkMode is "host"; tests run the helper in an isolated network namespace instead.
	networkMode string
	// userns is true when the Docker daemon remaps user namespaces: it refuses a host-network container
	// that does not share the host's user namespace.
	userns bool
	// log receives a failed write of the input (nil: not logged).
	log *slog.Logger
}

// isMissingBindSource reports a ContainerCreate failure caused by a missing /run/xtables.lock on the
// host: no legacy iptables has run there since boot, so the helper can run without the bind.
func isMissingBindSource(err error) bool {
	return err != nil && strings.Contains(err.Error(), "bind source path does not exist")
}

// run executes the helper once (a oneShot container with in on its standard input) and returns its
// result.
func (h netpolHelper) run(ctx context.Context, in NetpolInput) (NetpolResult, error) {
	stdin, err := json.Marshal(in)
	if err != nil {
		return NetpolResult{}, fmt.Errorf("netpol helper input: %w", err)
	}
	helper := oneShot{docker: h.docker, kind: container.KindEgressHelper, nodeID: h.nodeID, timeout: h.timeout, what: "netpol helper", stdin: stdin, log: h.log}
	stdout, stderr, err := helper.run(ctx, func(ctx context.Context, name string) (string, error) {
		id, err := h.create(ctx, name, true)
		if isMissingBindSource(err) {
			id, err = h.create(ctx, name, false)
		}
		return id, err
	})
	if err != nil {
		return NetpolResult{}, err
	}
	var res NetpolResult
	if err := json.Unmarshal([]byte(lastLine(stdout)), &res); err != nil {
		return NetpolResult{}, fmt.Errorf("netpol helper printed no result: %s", truncateUTF8(strings.TrimSpace(stdout+" "+stderr), 512))
	}
	return res, nil
}

func (h netpolHelper) create(ctx context.Context, name string, bindLock bool) (string, error) {
	labels, err := container.ManagedLabels(container.KindEgressHelper, container.Identity{Node: h.nodeID})
	if err != nil {
		return "", err
	}
	hc := &dcontainer.HostConfig{
		NetworkMode:    dcontainer.NetworkMode(h.networkMode),
		CapDrop:        []string{"ALL"},
		CapAdd:         []string{"NET_ADMIN", "NET_RAW"},
		SecurityOpt:    []string{"no-new-privileges:true"},
		ReadonlyRootfs: true,
		Tmpfs:          map[string]string{"/run": "size=1m"},
		RestartPolicy:  dcontainer.RestartPolicy{Name: dcontainer.RestartPolicyDisabled},
		// The result is read from the logs, whatever the engine's default log driver.
		LogConfig: container.OneShotLogConfig(),
	}
	if h.userns && h.networkMode == container.NetworkHost {
		hc.UsernsMode = "host"
	}
	if bindLock {
		hc.Mounts = []mount.Mount{{Type: mount.TypeBind, Source: xtablesLock, Target: xtablesLock}}
	}
	res, err := h.docker.ContainerCreate(ctx, client.ContainerCreateOptions{
		Name: name,
		Config: &dcontainer.Config{
			Image:      h.imageID,
			Entrypoint: []string{container.ImageBinaryPath},
			Cmd:        []string{"node", "netpol-apply"},
			User:       "0:0",
			Labels:     labels,
			// The input arrives on stdin (attached before the start, closed after the first attach).
			OpenStdin:   true,
			StdinOnce:   true,
			AttachStdin: true,
		},
		HostConfig: hc,
	})
	if err != nil {
		return "", err
	}
	return res.ID, nil
}

func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	return strings.TrimSpace(lines[len(lines)-1])
}

// errHelperSkipped is returned when the helper cannot run because the daemon does not know its own image
// (self-inspection failed).
var errHelperSkipped = errors.New("the netpol helper is skipped: the daemon's own container image is unknown (self-inspection failed)")
