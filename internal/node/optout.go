package node

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/moby/moby/api/types/network"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/resolver"
)

// Opt-out enforcement on the node (docs/nodes.md §9.4). The master compiles the opt-out list into a
// blocklist (prefixes and domain names) and names its revision in every assignments response (the
// descriptor). The daemon fetches the list when the descriptor names another one than it holds, installs
// the prefixes as the nftables table inet scantor_optout on its worker bridges with the netpol helper, and
// hands the domains to the node resolver, which refuses them. It reports the state as info.optOut.
//
// A new daemon process does not know the list until it handled an assignments response (R29): until then
// its netpol passes leave the table of the previous process alone, info.optOut is omitted, and the
// resolver keeps the domains of its running container. Only an explicit optOut: null removes the table.

// optOutList is the blocklist the daemon holds: a validated GET /api/node/opt-out response (canonical
// prefixes, sorted lowercase domains). It is never changed after it was stored.
type optOutList struct {
	Revision int64
	SHA256   string
	V4, V6   []string
	Domains  []string
}

// hasPrefixes reports whether the list needs a table (a domain-only list is enforced by the resolver
// alone).
func (l *optOutList) hasPrefixes() bool { return l != nil && len(l.V4)+len(l.V6) > 0 }

func (l *optOutList) domains() []string {
	if l == nil {
		return nil
	}
	return l.Domains
}

// optOutCoverage is what the last successful apply of this process installed: the revision and the bridge
// interfaces it matches. Worker starts in strict mode wait for it (R32); a reconnect of the Docker event
// stream (a restarted dockerd) voids it.
type optOutCoverage struct {
	revision int64
	ifaces   map[string]bool
}

// appliedTable is the last table this process applied, for failure reports.
type appliedTable struct {
	revision int64
	sha256   string
	v4, v6   int
	networks []string
}

// netpolState is the opt-out state of the netpol and fetch loops that survives sessions; Daemon.optOutMu
// guards it.
type netpolState struct {
	// applied is the table this process applied last (nil: none, or removed since).
	applied *appliedTable
	// removalSettled is set when no removal is needed: a removal succeeded, or failed while no table of
	// this process can exist. Passes then skip the nft call until a list with prefixes is applied.
	removalSettled bool
	// failure is the reason of the last logged failure; a repeat is logged at debug level.
	failure string
	// removalLogged is the detail of the last removal failure logged at info.
	removalLogged string
	// hostAddrs are the last successful lookups of the exempt hosts; resolverNameservers the last host
	// nameservers the serving resolver reported.
	hostAddrs           map[string][]netip.Addr
	resolverNameservers []netip.Addr
	// fetchFailure is the reason of the last logged fetch failure.
	fetchFailure string
}

// exemptLookupTimeout bounds the lookup of one exempt host.
const exemptLookupTimeout = 5 * time.Second

// optOutNotApplied is the detail of a strict-mode start failure (R32) and the master's pending reason.
const optOutNotApplied = "optOutNotApplied"

// optOutDomains returns the domains of the held list (sorted, lowercase; nil without a list) and whether
// the daemon knows the current list. While it does not (a new process before its first assignments
// response, R29), the node resolver keeps the domains of its running container.
func (d *Daemon) optOutDomains() (domains []string, known bool) {
	if !d.optOutKnown.Load() {
		return nil, false
	}
	if l := d.optOutList.Load(); l != nil {
		return slices.Clone(l.Domains), true
	}
	return nil, true
}

// optOutReportAPI returns a copy of the published report for hello and status (nil: omitted).
func (d *Daemon) optOutReportAPI() *api.NodeOptOutReport {
	r := d.optOutReport.Load()
	if r == nil {
		return nil
	}
	rep := *r
	rep.Networks = slices.Clone(r.Networks)
	return &rep
}

// optOutStrict reports whether the current descriptor says strict enforcement (failures are errors then).
func (d *Daemon) optOutStrict() bool {
	want := d.optOutWant.Load()
	return want != nil && want.Enforcement == api.OptOutEnforcementStrict
}

func (s *session) kickNetpol() {
	select {
	case s.netpolCh <- struct{}{}:
	default:
	}
}

func (s *session) kickOptOutFetch() {
	select {
	case s.optOutFetchCh <- struct{}{}:
	default:
	}
}

// Descriptor and fetch.

// setOptOutWant handles the optOut key of an assignments response: a missing key (an older orchestrator)
// changes nothing, null drops the list (the table is removed), a descriptor of the held list (same sha256)
// adopts its revision without a fetch (R40), any other descriptor wakes the fetch loop.
func (s *session) setOptOutWant(f api.OptOutField) {
	if !f.Present {
		return
	}
	d := s.d
	if f.Value == nil {
		prevWant := d.optOutWant.Swap(nil)
		defer s.wakeStartsIfUngated(prevWant)
		held := d.optOutList.Swap(nil)
		wasKnown := d.optOutKnown.Swap(true)
		d.optOutFetchErr.Store(nil)
		if !wasKnown || prevWant != nil || held != nil {
			s.kickNetpol()
		}
		if !wasKnown || len(held.domains()) > 0 {
			s.kickResolver()
		}
		return
	}
	want := *f.Value
	prev := d.optOutWant.Swap(&want)
	defer s.wakeStartsIfUngated(prev)
	changed := prev == nil || !sameDescriptor(*prev, want)
	held := d.optOutList.Load()
	switch {
	case held != nil && held.SHA256 == want.SHA256:
		adopted := false
		if held.Revision != want.Revision {
			next := *held
			next.Revision = want.Revision
			// A concurrent fetch stored a newer list: keep it.
			adopted = d.optOutList.CompareAndSwap(held, &next)
		}
		wasKnown := d.optOutKnown.Swap(true)
		// A failed fetch of another list is moot now.
		hadErr := d.optOutFetchErr.Swap(nil) != nil
		if adopted || !wasKnown || hadErr {
			s.kickNetpol()
		}
		if !wasKnown {
			s.kickResolver()
		}
	case changed:
		s.kickOptOutFetch()
	}
}

// startsGated reports whether descriptor w makes worker starts wait for this process's table (R32).
func (s *session) startsGated(w *api.NodeOptOutDescriptor) bool {
	return w != nil && w.Enforcement == api.OptOutEnforcementStrict && w.RequiredRevision != nil && !s.optOutCovers(*w.RequiredRevision)
}

// wakeStartsIfUngated retries the starts that failed with optOutNotApplied once the gate opened without a
// new table: the descriptor switched to bestEffort, or its required revision went away or is covered
// already. Otherwise they would sit in their failure backoff (up to failureMax) although nothing gates them.
func (s *session) wakeStartsIfUngated(prev *api.NodeOptOutDescriptor) {
	if !s.startsGated(prev) || s.startsGated(s.d.optOutWant.Load()) {
		return
	}
	for _, a := range s.actorList() {
		a.retryNow()
	}
}

func sameDescriptor(a, b api.NodeOptOutDescriptor) bool {
	sameRequired := (a.RequiredRevision == nil) == (b.RequiredRevision == nil) &&
		(a.RequiredRevision == nil || *a.RequiredRevision == *b.RequiredRevision)
	return a.Revision == b.Revision && a.SHA256 == b.SHA256 && a.Enforcement == b.Enforcement && sameRequired
}

// optOutFetchDue reports whether the descriptor names another list than the held one.
func optOutFetchDue(want *api.NodeOptOutDescriptor, held *optOutList) bool {
	return want != nil && (held == nil || held.SHA256 != want.SHA256)
}

// optOutFetchLoop fetches the list the descriptor names: at session start when one is due (a failed fetch
// of the previous session), on a new descriptor, and after a failure with backoff from optOutFetchMin to
// optOutFetchMax. Downloads never delay the assignments long-poll.
func (s *session) optOutFetchLoop() {
	b := backoff{min: s.d.t.optOutFetchMin, max: s.d.t.optOutFetchMax}
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-s.stopCtx.Done():
			return
		case <-s.optOutFetchCh:
			b.reset() // a new descriptor is tried at once
		case <-timer.C:
		}
		if !optOutFetchDue(s.d.optOutWant.Load(), s.d.optOutList.Load()) {
			b.reset()
			continue
		}
		retry, stop := s.fetchOptOut()
		if stop {
			return
		}
		if retry {
			resetTimer(timer, b.next())
		} else {
			b.reset()
		}
	}
}

// fetchOptOut downloads and validates the list. On success it becomes the held list and the netpol loop
// (and, when the domains changed, the resolver) is woken. A failure keeps the held list and is reported
// as a pending error (R13). retry asks for another attempt with backoff, stop ends the loop (the session
// ends).
func (s *session) fetchOptOut() (retry, stop bool) {
	d := s.d
	list, _, err := d.api.GetNodeOptOut(s.stopCtx)
	if err != nil {
		if s.stopCtx.Err() != nil || s.handleAPIError(err) {
			return false, true
		}
		s.optOutFetchFailed(api.OptOutErrFetchFailed, err)
		return true, false
	}
	next, code, err := validateOptOutList(list)
	if err != nil {
		s.optOutFetchFailed(code, err)
		return true, false
	}
	if d.optOutWant.Load() == nil {
		return false, false // an assignments response dropped the list meanwhile
	}
	prev := d.optOutList.Swap(next)
	wasKnown := d.optOutKnown.Swap(true)
	d.optOutFetchErr.Store(nil)
	d.optOutMu.Lock()
	d.netpol.fetchFailure = ""
	d.optOutMu.Unlock()
	s.kickNetpol()
	if !wasKnown || !slices.Equal(prev.domains(), next.Domains) {
		s.kickResolver()
	}
	s.log.Info("opt-out list fetched", "revision", next.Revision, "v4", len(next.V4), "v6", len(next.V6), "domains", len(next.Domains))
	// The master compiled another list meanwhile: the next descriptor names it, or the retry fetches it.
	want := d.optOutWant.Load()
	return want != nil && want.SHA256 != next.SHA256, false
}

// optOutFetchFailed records a failed fetch: the held list stays, the report carries the error (a stale
// applied list, or failed while the daemon holds no list).
func (s *session) optOutFetchFailed(code string, err error) {
	d := s.d
	d.optOutFetchErr.Store(&code)
	reason := code + ": " + err.Error()
	d.optOutMu.Lock()
	defer d.optOutMu.Unlock()
	if d.netpol.fetchFailure == reason {
		s.log.Debug("cannot fetch the opt-out list; retrying", "error", code, "err", err)
	} else {
		s.log.Warn("cannot fetch the opt-out list; keeping the list in force and retrying", "error", code, "err", err)
	}
	d.netpol.fetchFailure = reason
	cur := d.optOutReport.Load()
	switch {
	case !d.optOutKnown.Load() || d.optOutList.Load() == nil:
		s.publishOptOutLocked(failedOptOutReport(code, nil, nil), err.Error())
	case cur != nil && cur.State == api.OptOutApplied:
		rep := *cur
		rep.Error = &code
		s.publishOptOutLocked(rep, "")
	}
}

// validateOptOutList checks a fetched list: canonical prefixes of the right family, valid lowercase
// domain names and the sanity bounds. Bound violations are tooLarge, anything else fetchFailed.
func validateOptOutList(l *api.NodeOptOutList) (*optOutList, string, error) {
	if l == nil {
		return nil, api.OptOutErrFetchFailed, errors.New("empty response")
	}
	if !sha256Hex.MatchString(l.SHA256) {
		return nil, api.OptOutErrFetchFailed, errors.New("sha256: not 64 lowercase hex digits")
	}
	if n := len(l.V4) + len(l.V6); n > MaxNetpolPrefixes {
		return nil, api.OptOutErrTooLarge, fmt.Errorf("%d prefixes, at most %d", n, MaxNetpolPrefixes)
	}
	if len(l.Domains) > resolver.MaxOptOutDomains {
		return nil, api.OptOutErrTooLarge, fmt.Errorf("%d domains, at most %d", len(l.Domains), resolver.MaxOptOutDomains)
	}
	size := 0
	for _, name := range l.Domains {
		size += len(name) + 1
	}
	if size > resolver.MaxOptOutDomainBytes {
		return nil, api.OptOutErrTooLarge, fmt.Errorf("domains: %d bytes, at most %d", size, resolver.MaxOptOutDomainBytes)
	}
	out := &optOutList{Revision: l.Revision, SHA256: l.SHA256, V4: []string{}, V6: []string{}, Domains: []string{}}
	for _, fam := range []struct {
		name    string
		entries []string
		v4      bool
		dst     *[]string
	}{{"v4", l.V4, true, &out.V4}, {"v6", l.V6, false, &out.V6}} {
		for _, e := range fam.entries {
			p, err := netip.ParsePrefix(e)
			if err != nil || p != p.Masked() || fam.v4 != p.Addr().Is4() || p.Addr().Is4In6() {
				return nil, api.OptOutErrFetchFailed, fmt.Errorf("%s: invalid prefix %q", fam.name, truncateUTF8(e, 64))
			}
			*fam.dst = append(*fam.dst, p.String())
		}
	}
	for _, name := range l.Domains {
		if norm, err := ParseDomain(name); err != nil || norm != name {
			return nil, api.OptOutErrFetchFailed, fmt.Errorf("domains: invalid name %q", truncateUTF8(name, 64))
		}
		out.Domains = append(out.Domains, name)
	}
	slices.Sort(out.Domains)
	out.Domains = slices.Compact(out.Domains)
	return out, "", nil
}

// Reports.

// publishOptOut stores a report. since changes only when state or error change; any change requests a
// status report. A failed report is logged at its first occurrence and at every change of its reason, at
// error level under strict enforcement and as a warning otherwise; repeats are debug lines. detail is the
// helper's detail of a failure (logged, never reported).
func (s *session) publishOptOut(rep api.NodeOptOutReport, detail string) {
	s.d.optOutMu.Lock()
	defer s.d.optOutMu.Unlock()
	s.publishOptOutLocked(rep, detail)
}

func (s *session) publishOptOutLocked(rep api.NodeOptOutReport, detail string) {
	d := s.d
	now := d.now()
	prev := d.optOutReport.Load()
	if rep.Networks == nil {
		rep.Networks = []string{}
	}
	if prev != nil && prev.State == rep.State && sameError(prev.Error, rep.Error) {
		rep.Since = prev.Since
	} else {
		rep.Since = api.NewTime(now)
	}
	d.optOutReport.Store(&rep)
	s.logOptOut(prev, rep, detail)
	if prev == nil || !sameOptOutReport(*prev, rep) {
		s.statusChanged()
	}
}

func (s *session) logOptOut(prev *api.NodeOptOutReport, rep api.NodeOptOutReport, detail string) {
	st := &s.d.netpol
	if rep.State != api.OptOutFailed {
		st.failure = ""
		switch {
		case prev != nil && prev.State == api.OptOutFailed:
			s.log.Info("the opt-out list is enforced again", "state", rep.State, "revision", derefInt(rep.Revision))
		case rep.State == api.OptOutApplied && (prev == nil || prev.State != api.OptOutApplied || derefInt(prev.Revision) != derefInt(rep.Revision)):
			s.log.Info("opt-out list enforced", "revision", derefInt(rep.Revision), "v4", rep.V4, "v6", rep.V6, "domains", rep.Domains, "networks", rep.Networks)
		}
		return
	}
	code := ""
	if rep.Error != nil {
		code = *rep.Error
	}
	reason := code + ": " + detail
	args := []any{"error", code}
	if detail != "" {
		args = append(args, "detail", detail)
	}
	if s.d.host.rootless {
		args = append(args, "hint", "rootless Docker: the helper sees no worker bridges unless DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false")
	}
	const msg = "the opt-out list is not enforced on this node; retrying"
	switch {
	case st.failure == reason:
		s.log.Debug(msg, args...)
	case s.d.optOutStrict():
		s.log.Error(msg, args...)
	default:
		s.log.Warn(msg, args...)
	}
	st.failure = reason
}

func sameOptOutReport(a, b api.NodeOptOutReport) bool {
	return a.State == b.State && sameError(a.Error, b.Error) && sameInt(a.Revision, b.Revision) && sameError(a.SHA256, b.SHA256) &&
		a.V4 == b.V4 && a.V6 == b.V6 && a.Domains == b.Domains && slices.Equal(a.Networks, b.Networks) && a.Since.Equal(b.Since.Time)
}

func sameInt(a, b *int64) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func derefInt(p *int64) any {
	if p == nil {
		return nil
	}
	return *p
}

func failedOptOutReport(code string, applied *appliedTable, held *optOutList) api.NodeOptOutReport {
	rep := api.NodeOptOutReport{State: api.OptOutFailed, Error: &code, Domains: len(held.domains()), Networks: []string{}}
	if applied != nil {
		rev, sha := applied.revision, applied.sha256
		rep.Revision, rep.SHA256 = &rev, &sha
		rep.V4, rep.V6, rep.Networks = applied.v4, applied.v6, slices.Clone(applied.networks)
	}
	return rep
}

// removedOptOutReport is the report without a table: applied with the revision of a domain-only list
// (the resolver enforces it; a pending fetch error marks it stale), disabled without a list, unless the
// first fetch of the list a descriptor names failed.
func (d *Daemon) removedOptOutReport(held *optOutList) api.NodeOptOutReport {
	fetchErr := d.optOutFetchErr.Load()
	if held == nil {
		if fetchErr != nil && d.optOutWant.Load() != nil {
			return failedOptOutReport(*fetchErr, nil, nil)
		}
		return api.NodeOptOutReport{State: api.OptOutDisabled, Networks: []string{}}
	}
	rev, sha := held.Revision, held.SHA256
	return api.NodeOptOutReport{State: api.OptOutApplied, Revision: &rev, SHA256: &sha, Domains: len(held.Domains), Error: fetchErr, Networks: []string{}}
}

// The netpol loop.

// netpolLoop applies the egress deny list and the opt-out table: a pass at session start, on a kick (a
// new list, a change of the worker bridges, a reconnect of the Docker event stream), every egressEvery
// after a successful pass, because host firewall reloads flush rules, and with backoff from
// optOutFetchMin to optOutFetchMax after a pass whose opt-out part failed (R30).
func (s *session) netpolLoop() {
	if len(s.d.cfg.EgressDeny) == 0 {
		s.d.egressOK.Store(false)
		s.log.Warn("SCANTOR_NODE_EGRESS_DENY=" + EgressDenyOff + ": the egress deny list is disabled, so workers can reach cloud metadata services")
	}
	b := backoff{min: s.d.t.optOutFetchMin, max: s.d.t.optOutFetchMax}
	// The first pass comes through a kick, so it coalesces with the kick of the session's first network
	// check.
	s.kickNetpol()
	timer := time.NewTimer(s.d.t.egressEvery)
	defer timer.Stop()
	for {
		select {
		case <-s.stopCtx.Done():
			return
		case <-s.netpolCh:
		case <-timer.C:
		}
		ok := s.netpolPass()
		if s.stopCtx.Err() != nil {
			return
		}
		next := s.d.t.egressEvery
		if ok {
			b.reset()
		} else {
			next = b.next()
		}
		resetTimer(timer, next)
	}
}

// netpolPlan is what one pass does with the opt-out table.
type netpolPlan struct {
	// mode is the NetpolInput.OptOutMode.
	mode  string
	held  *optOutList
	table *NetpolOptOut
	// networks are the networks of the rendered bridges.
	networks []string
	// unknown: the daemon does not know the list yet (keep, report unchanged).
	unknown bool
	// noBridge: the list needs a table, but no bridge of the worker network is known (keep).
	noBridge bool
	// settled: no table is needed and the last removal finished (keep).
	settled bool
}

func (s *session) planNetpol() netpolPlan {
	d := s.d
	if !d.optOutKnown.Load() {
		return netpolPlan{mode: NetpolOptOutKeep, unknown: true}
	}
	held := d.optOutList.Load()
	if !held.hasPrefixes() {
		d.optOutMu.Lock()
		settled := d.netpol.removalSettled
		d.optOutMu.Unlock()
		if settled {
			return netpolPlan{mode: NetpolOptOutKeep, held: held, settled: true}
		}
		return netpolPlan{mode: NetpolOptOutRemove, held: held}
	}
	var primary string
	ifaces, networks := []string{}, []string{}
	for _, b := range s.currentBridges() {
		if b.Primary {
			primary = b.Iface
		}
		ifaces = append(ifaces, b.Iface)
		networks = append(networks, b.Network)
	}
	if primary == "" {
		return netpolPlan{mode: NetpolOptOutKeep, held: held, noBridge: true}
	}
	slices.Sort(ifaces)
	ifaces = slices.Compact(ifaces)
	slices.Sort(networks)
	if d.self == nil {
		// The helper cannot run: no lookups for a table that is never rendered.
		return netpolPlan{mode: NetpolOptOutApply, held: held, networks: networks}
	}
	exempt4, exempt6 := s.exemptAddresses(s.stopCtx)
	dns4, dns6 := s.nameserverAddresses()
	table := &NetpolOptOut{
		Revision: held.Revision, SHA256: held.SHA256, Primary: primary, Interfaces: ifaces,
		Exempt4: exempt4, Exempt6: exempt6, DNS4: dns4, DNS6: dns6, V4: held.V4, V6: held.V6,
	}
	return netpolPlan{mode: NetpolOptOutApply, held: held, table: table, networks: networks}
}

// netpolPass runs one pass and reports whether it succeeded; a pass whose opt-out part failed is retried
// with backoff. With an empty deny list the helper runs only when the opt-out table needs an nft call, so
// an idle node does not start a container every pass.
func (s *session) netpolPass() bool {
	d := s.d
	deny := d.cfg.EgressDeny
	plan := s.planNetpol()
	if len(deny) == 0 && plan.mode == NetpolOptOutKeep {
		return s.finishOptOut(plan, nil, nil)
	}
	if d.self == nil {
		if len(deny) > 0 {
			s.egressFailed(errHelperSkipped.Error())
			s.statusChanged()
		}
		return s.finishOptOut(plan, nil, errHelperSkipped)
	}
	network := d.helperNetwork
	if network == "" {
		network = "host"
	}
	h := netpolHelper{
		docker: d.docker, nodeID: s.node.ID, imageID: d.self.imageID, timeout: d.t.helperTimeout,
		networkMode: network, userns: d.host.userns, log: s.log,
	}
	in := NetpolInput{V: 1, EgressDeny: make([]string, len(deny)), OptOutMode: plan.mode, OptOut: plan.table}
	for i, p := range deny {
		in.EgressDeny[i] = p.String()
	}
	res, err := h.run(s.stopCtx, in)
	if err != nil && errors.Is(err, context.Canceled) && s.stopCtx.Err() != nil {
		return true
	}
	if len(deny) > 0 {
		s.recordEgress(res.Egress, err)
	}
	return s.finishOptOut(plan, &res.OptOut, err)
}

// recordEgress records the egress part of a helper run (egressDenyApplied).
func (s *session) recordEgress(res *EgressResult, err error) {
	switch {
	case err != nil:
		s.egressFailed("the egress deny list was not applied; retrying at the next interval", "err", err)
	case res == nil:
		s.egressFailed("the egress deny list was not applied; the netpol helper returned no egress result")
	case !res.Applied:
		s.egressFailed("the egress deny list was not applied completely; retrying at the next interval", "families", res.Families, "errors", res.Errors)
	default:
		s.d.egressFailure.Store(nil)
		if !s.d.egressOK.Swap(true) {
			s.log.Info("egress deny list applied", "families", res.Families)
		}
	}
	s.statusChanged()
}

// finishOptOut turns the opt-out part of a pass into the report (docs/nodes.md §9.4) and reports whether
// the pass succeeded. res is nil when the helper did not run; runErr is set when it failed.
func (s *session) finishOptOut(plan netpolPlan, res *NetpolOptOutResult, runErr error) bool {
	d := s.d
	switch {
	case plan.unknown:
		return true // the table of the previous process stays; the report is unchanged
	case plan.noBridge:
		d.optOutMu.Lock()
		defer d.optOutMu.Unlock()
		s.publishOptOutLocked(failedOptOutReport(api.OptOutErrNoBridge, d.netpol.applied, plan.held), "no bridge of the worker network "+s.network+" is known")
		return false
	case plan.settled:
		s.publishOptOut(d.removedOptOutReport(plan.held), "")
		return true
	}
	code, detail := "", ""
	switch {
	case runErr != nil:
		code, detail = api.OptOutErrHelperFailed, runErr.Error()
		if errors.Is(runErr, errHelperSkipped) {
			code = api.OptOutErrSkipped
		}
	case plan.mode == NetpolOptOutApply && res.State == api.OptOutApplied:
		s.tableApplied(plan, *res)
		return true
	case plan.mode == NetpolOptOutRemove && res.State == api.OptOutDisabled:
		s.tableRemoved(plan.held)
		return true
	default:
		code, detail = res.Error, res.Detail
		if code == "" {
			code, detail = api.OptOutErrHelperFailed, "unexpected helper result state "+res.State
		}
	}
	if plan.mode == NetpolOptOutRemove {
		return s.removalFailed(plan.held, code, detail)
	}
	d.optOutMu.Lock()
	defer d.optOutMu.Unlock()
	s.publishOptOutLocked(failedOptOutReport(code, d.netpol.applied, plan.held), detail)
	return false
}

// tableApplied records a successful apply: its coverage lets strict-mode starts proceed (R32).
func (s *session) tableApplied(plan netpolPlan, res NetpolOptOutResult) {
	d := s.d
	ifaces := map[string]bool{}
	for _, name := range plan.table.Interfaces {
		ifaces[name] = true
	}
	prev := d.optOutCovered.Swap(&optOutCoverage{revision: res.Revision, ifaces: ifaces})
	rev, sha := res.Revision, res.SHA256
	d.optOutMu.Lock()
	d.netpol.applied = &appliedTable{revision: rev, sha256: sha, v4: res.V4, v6: res.V6, networks: slices.Clone(plan.networks)}
	d.netpol.removalSettled = false
	s.publishOptOutLocked(api.NodeOptOutReport{
		State: api.OptOutApplied, Revision: &rev, SHA256: &sha, V4: res.V4, V6: res.V6, Domains: len(plan.held.Domains),
		Error: d.optOutFetchErr.Load(), Networks: slices.Clone(plan.networks),
	}, "")
	d.optOutMu.Unlock()
	if prev == nil || prev.revision != rev || !maps.Equal(prev.ifaces, ifaces) {
		// Starts that failed with optOutNotApplied are retried at once.
		for _, a := range s.actorList() {
			a.retryNow()
		}
	}
}

// tableRemoved records a successful removal.
func (s *session) tableRemoved(held *optOutList) {
	d := s.d
	d.optOutCovered.Store(nil)
	d.optOutMu.Lock()
	defer d.optOutMu.Unlock()
	d.netpol.applied = nil
	d.netpol.removalSettled = true
	s.publishOptOutLocked(d.removedOptOutReport(held), "")
}

// removalFailed handles a failed removal (R30). A domain-only list stays enforced by the resolver
// (applied), and without a list a node whose process never applied a table reports disabled: in both
// cases the detail is logged once at info, and the removal is not tried again unless a table of this
// process may still be installed. Only a table this process applied and cannot remove is a failure.
func (s *session) removalFailed(held *optOutList, code, detail string) bool {
	d := s.d
	d.optOutMu.Lock()
	defer d.optOutMu.Unlock()
	ours := d.netpol.applied != nil
	if held == nil && ours {
		s.publishOptOutLocked(failedOptOutReport(code, nil, nil), detail)
		return false
	}
	if reason := code + ": " + detail; d.netpol.removalLogged != reason {
		d.netpol.removalLogged = reason
		s.log.Info("cannot remove the opt-out table", "error", code, "detail", detail)
	}
	if !ours {
		d.netpol.removalSettled = true
	}
	s.publishOptOutLocked(d.removedOptOutReport(held), "")
	return !ours
}

// Worker bridges.

// netBridge is the bridge interface of a worker network.
type netBridge struct {
	Network string
	Iface   string
	// Primary marks the bridge of the node's own worker network (scantor-workers / scantor-sandbox).
	Primary bool
}

// bridgeName returns the interface of a bridge network: the bridge.name option, else br-<first 12 hex
// digits of the id>. Other drivers have none.
func bridgeName(n network.Network) string {
	if n.Driver != "bridge" {
		return ""
	}
	if name := n.Options["com.docker.network.bridge.name"]; name != "" {
		return name
	}
	if len(n.ID) < 12 {
		return ""
	}
	return "br-" + n.ID[:12]
}

// bridgesOf returns the bridge of a worker network as a list (empty without one).
func bridgesOf(name string, n network.Inspect, primary bool) []netBridge {
	if iface := bridgeName(n.Network); iface != "" {
		return []netBridge{{Network: name, Iface: iface, Primary: primary}}
	}
	return nil
}

// currentBridges returns the bridges of the worker networks (sorted by network).
func (s *session) currentBridges() []netBridge {
	if p := s.bridges.Load(); p != nil {
		return *p
	}
	return nil
}

// setBridges stores the bridges of the worker networks and wakes the netpol loop when they changed.
func (s *session) setBridges(bridges []netBridge) {
	bridges = slices.Clone(bridges)
	slices.SortFunc(bridges, func(a, b netBridge) int { return strings.Compare(a.Network, b.Network) })
	if old := s.bridges.Load(); old != nil && slices.Equal(*old, bridges) {
		return
	}
	s.bridges.Store(&bridges)
	s.kickNetpol()
}

// Worker starts in strict mode (R32).

// optOutWait tells an actor that is about to start a worker container (create it, restart it after an
// exit, or start a created one) whether it must wait: under strict enforcement with a required revision,
// the last successful apply of this process must cover every current worker bridge with a revision ≥ the
// required one. The actors wait (like for the node resolver) until resolverSettle after the first wait,
// then the start fails with optOutNotApplied and is retried with backoff. Running workers are never
// touched.
func (s *session) optOutWait() (wait time.Duration, failed bool) {
	want := s.d.optOutWant.Load()
	if want == nil || want.Enforcement != api.OptOutEnforcementStrict || want.RequiredRevision == nil || s.optOutCovers(*want.RequiredRevision) {
		s.optOutWaitSince.Store(0)
		return 0, false
	}
	now := s.d.now()
	s.optOutWaitSince.CompareAndSwap(0, now.UnixNano())
	until := time.Unix(0, s.optOutWaitSince.Load()).Add(s.d.t.resolverSettle)
	if now.Before(until) {
		return min(until.Sub(now), s.d.t.resolverPoll), false
	}
	return 0, true
}

// optOutCovers reports whether the last successful apply covers the current bridges with a revision of at
// least required.
func (s *session) optOutCovers(required int64) bool {
	cov := s.d.optOutCovered.Load()
	if cov == nil || cov.revision < required {
		return false
	}
	for _, b := range s.currentBridges() {
		if !cov.ifaces[b.Iface] {
			return false
		}
	}
	return true
}

// Exempt addresses.

// exemptAddresses returns the addresses the opt-out table never rejects, on any port: the master's
// endpoints the workers use. The node resolver's upstream and root servers are not exempt: the resolver
// queries them from the host network namespace, which the table never sees, so an exemption would only let
// task code reach them directly while they lie in an opted-out range.
func (s *session) exemptAddresses(ctx context.Context) (v4, v6 []string) {
	return s.tableAddresses("exempt", s.exemptHostAddrs(ctx))
}

// nameserverAddresses returns the addresses to which the opt-out table accepts DNS (TCP and UDP port 53)
// only: the non-loopback host nameservers, which Docker's embedded DNS dials from the container namespace
// across the worker bridge (test runs, editors, and workers created before the node resolver was ready).
func (s *session) nameserverAddresses() (v4, v6 []string) {
	var addrs []netip.Addr
	for _, a := range s.hostNameservers() {
		if !a.Unmap().IsLoopback() {
			addrs = append(addrs, a)
		}
	}
	return s.tableAddresses("nameserver", addrs)
}

// tableAddresses returns the distinct addresses of a table set split by family, each as /32 or /128 (the
// renderer merges them), at most MaxNetpolExempts per family.
func (s *session) tableAddresses(kind string, addrs []netip.Addr) (v4, v6 []string) {
	set := map[netip.Addr]bool{}
	for _, a := range addrs {
		if a = a.Unmap().WithZone(""); a.IsValid() && !a.IsUnspecified() {
			set[a] = true
		}
	}
	sorted := slices.SortedFunc(maps.Keys(set), netip.Addr.Compare)
	v4, v6 = []string{}, []string{}
	for _, a := range sorted {
		if a.Is4() {
			v4 = append(v4, netip.PrefixFrom(a, 32).String())
		} else {
			v6 = append(v6, netip.PrefixFrom(a, 128).String())
		}
	}
	if len(v4) > MaxNetpolExempts || len(v6) > MaxNetpolExempts {
		s.log.Warn("too many "+kind+" addresses for the opt-out table; using the first ones", "v4", len(v4), "v6", len(v6), "max", MaxNetpolExempts)
		v4, v6 = v4[:min(len(v4), MaxNetpolExempts)], v6[:min(len(v6), MaxNetpolExempts)]
	}
	return v4, v6
}

// exemptHosts are the hosts of the daemon's SCANTOR_URL, of the hello's endpoint hosts (API, AMQP, S3,
// data sources) and of the registry (without its port).
func (s *session) exemptHosts() []string {
	var hosts []string
	if u, err := url.Parse(s.d.cfg.URL); err == nil && u.Hostname() != "" {
		hosts = append(hosts, u.Hostname())
	}
	hosts = append(hosts, s.config.EndpointHosts...)
	if h := hostWithoutPort(s.config.Registry.Host); h != "" {
		hosts = append(hosts, h)
	}
	slices.Sort(hosts)
	return slices.Compact(hosts)
}

// hostWithoutPort strips the port (and IPv6 brackets) of a host[:port].
func hostWithoutPort(hostport string) string {
	if host, _, err := net.SplitHostPort(hostport); err == nil {
		return host
	}
	return strings.TrimSuffix(strings.TrimPrefix(hostport, "["), "]")
}

// exemptHostAddrs resolves the exempt hosts concurrently (IP literals as they are). The addresses of the
// last successful lookup of a host stay exempt next to the fresh ones, so a transient lookup failure never
// drops a host until the next pass.
func (s *session) exemptHostAddrs(ctx context.Context) []netip.Addr {
	hosts := s.exemptHosts()
	results := make([][]netip.Addr, len(hosts))
	errs := make([]error, len(hosts))
	var wg sync.WaitGroup
	for i, host := range hosts {
		if a, err := netip.ParseAddr(host); err == nil {
			results[i] = []netip.Addr{a}
			continue
		}
		wg.Go(func() {
			lctx, cancel := context.WithTimeout(ctx, exemptLookupTimeout)
			defer cancel()
			results[i], errs[i] = s.d.lookupNetIP(lctx, "ip", host)
		})
	}
	wg.Wait()
	d := s.d
	d.optOutMu.Lock()
	defer d.optOutMu.Unlock()
	if d.netpol.hostAddrs == nil {
		d.netpol.hostAddrs = map[string][]netip.Addr{}
	}
	var out []netip.Addr
	for i, host := range hosts {
		out = append(out, d.netpol.hostAddrs[host]...)
		if errs[i] != nil || len(results[i]) == 0 {
			if errs[i] != nil && ctx.Err() == nil {
				s.log.Debug("opt-out table: cannot resolve an exempt host; keeping its last addresses", "host", host, "err", errs[i])
			}
			continue
		}
		out = append(out, results[i]...)
		d.netpol.hostAddrs[host] = results[i]
	}
	return out
}

// hostNameservers are the host nameservers: those the serving node resolver reports in its stats (the
// last ones seen stay), and those of the daemon container's resolv.conf (Docker's # ExtServers comment and
// the nameserver lines).
func (s *session) hostNameservers() []netip.Addr {
	d := s.d
	var fresh []netip.Addr
	found := false
	if rep := d.resolver.Load(); rep != nil && rep.report.Spec != "" {
		if c, err := s.inspectResolver(resolverName(s.node.ID, rep.report.Spec)); err == nil {
			if st := newestStatsOf(c); st != nil {
				found = true
				for _, ns := range st.HostNameservers {
					if a, ok := parseServerAddr(ns); ok {
						fresh = append(fresh, a)
					}
				}
			}
		}
	}
	d.optOutMu.Lock()
	if found {
		d.netpol.resolverNameservers = fresh
	} else {
		fresh = slices.Clone(d.netpol.resolverNameservers)
	}
	d.optOutMu.Unlock()
	if data, err := os.ReadFile(d.resolvConf); err == nil {
		fresh = append(fresh, parseDockerResolvConf(data)...)
	} else if !errors.Is(err, os.ErrNotExist) {
		s.log.Debug("opt-out table: cannot read the daemon's resolv.conf", "path", d.resolvConf, "err", err)
	}
	return fresh
}

// parseDockerResolvConf returns the non-loopback nameservers of a container's resolv.conf: the servers of
// the "# ExtServers: [host(192.0.2.53) 198.51.100.53]" comment that Docker writes for its embedded DNS
// (127.0.0.11), which forwards to them, and the nameserver lines.
func parseDockerResolvConf(data []byte) []netip.Addr {
	var out []netip.Addr
	add := func(s string) {
		if a, ok := parseServerAddr(s); ok && !a.IsLoopback() {
			out = append(out, a)
		}
	}
	sc := bufio.NewScanner(bytes.NewReader(data))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if rest, ok := strings.CutPrefix(line, "# ExtServers:"); ok {
			rest = strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(rest), "["), "]")
			for _, f := range strings.Fields(rest) {
				if inner, ok := strings.CutPrefix(f, "host("); ok {
					f = strings.TrimSuffix(inner, ")")
				}
				add(f)
			}
			continue
		}
		if fields := strings.Fields(line); len(fields) >= 2 && fields[0] == "nameserver" {
			add(fields[1])
		}
	}
	return out
}

// parseServerAddr parses an IP literal, with or without a port; zoned addresses are dropped.
func parseServerAddr(s string) (netip.Addr, bool) {
	a, err := netip.ParseAddr(s)
	if err != nil {
		ap, perr := netip.ParseAddrPort(s)
		if perr != nil {
			return netip.Addr{}, false
		}
		a = ap.Addr()
	}
	if a.Zone() != "" {
		return netip.Addr{}, false
	}
	return a.Unmap(), true
}
