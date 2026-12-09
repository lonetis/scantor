package resolver

import (
	"testing"

	"github.com/zmap/dns"
)

func TestRouterPrecedence(t *testing.T) {
	cfg := testConfig(ModeRecursive, "127.0.0.1:53")
	cfg.Upstreams = []string{"198.51.100.53:53"}
	cfg.LocalNames = []string{"scantor.localhost", "amqp.scantor.example.com"}
	cfg.LocalDomains = []string{"corp.example", "invalid"}
	s, err := cfg.compile()
	if err != nil {
		t.Fatal(err)
	}
	r := &router{nodeID: testNodeID, spec: testSpec, mode: s.mode, localNames: s.localNames, localDomains: s.localDomains}
	cases := []struct {
		name  string
		qtype uint16
		want  route
		rcode int
		n     int // answer records of routeAnswer
	}{
		{ProbeName, dns.TypeTXT, routeAnswer, dns.RcodeSuccess, 1},
		{ProbeName, dns.TypeA, routeAnswer, dns.RcodeSuccess, 0},
		{"other.scantor.invalid.", dns.TypeTXT, routeAnswer, dns.RcodeNameError, 0},
		{"invalid.", dns.TypeA, routeAnswer, dns.RcodeNameError, 0},
		// localDomains cannot route invalid. or onion. away from NXDOMAIN.
		{"x.invalid.", dns.TypeA, routeAnswer, dns.RcodeNameError, 0},
		{"abc.onion.", dns.TypeA, routeAnswer, dns.RcodeNameError, 0},
		{"localhost.", dns.TypeA, routeAnswer, dns.RcodeSuccess, 1},
		{"localhost.", dns.TypeAAAA, routeAnswer, dns.RcodeSuccess, 1},
		{"localhost.", dns.TypeMX, routeAnswer, dns.RcodeSuccess, 0},
		// Below localhost. nothing is answered locally: the master's hosts of the test stack live there.
		{"scantor.localhost.", dns.TypeA, routeLocal, 0, 0},
		{"fixtures.scantor.localhost.", dns.TypeA, routeLocal, 0, 0},
		{"amqp.scantor.example.com.", dns.TypeA, routeLocal, 0, 0},
		// localNames match exactly; their parents and siblings use the engine.
		{"scantor.example.com.", dns.TypeA, routeRecursive, 0, 0},
		{"x.amqp.scantor.example.com.", dns.TypeA, routeRecursive, 0, 0},
		{"host.docker.internal.", dns.TypeA, routeLocal, 0, 0},
		{"printer.home.arpa.", dns.TypeA, routeLocal, 0, 0},
		{"4.3.2.10.in-addr.arpa.", dns.TypePTR, routeLocal, 0, 0},
		{"1.0.17.172.in-addr.arpa.", dns.TypePTR, routeLocal, 0, 0},
		{"1.0.32.172.in-addr.arpa.", dns.TypePTR, routeRecursive, 0, 0},
		{"1.0.168.192.in-addr.arpa.", dns.TypePTR, routeLocal, 0, 0},
		{"8.e.f.ip6.arpa.", dns.TypePTR, routeLocal, 0, 0},
		{"a.d.f.ip6.arpa.", dns.TypePTR, routeLocal, 0, 0},
		{"host.corp.example.", dns.TypeA, routeLocal, 0, 0},
		{"corp.example.", dns.TypeA, routeLocal, 0, 0},
		// Label boundary: notcorp.example is not below corp.example.
		{"notcorp.example.", dns.TypeA, routeRecursive, 0, 0},
		{"www.example.com.", dns.TypeA, routeRecursive, 0, 0},
	}
	for _, tc := range cases {
		got, sp := r.route(tc.name, tc.qtype)
		if got != tc.want {
			t.Errorf("route(%s %s) = %v, want %v", tc.name, dns.TypeToString[tc.qtype], got, tc.want)
			continue
		}
		if got != routeAnswer {
			continue
		}
		if sp.rcode != tc.rcode || len(sp.answer) != tc.n {
			t.Errorf("answer(%s %s) = %s with %d records", tc.name, dns.TypeToString[tc.qtype], dns.RcodeToString[sp.rcode], len(sp.answer))
		}
	}
	_, sp := r.route(ProbeName, dns.TypeTXT)
	if txt := sp.answer[0].(*dns.TXT).Txt; len(txt) != 1 || txt[0] != "scantor-resolver node="+testNodeID+" spec="+testSpec {
		t.Errorf("probe answer = %q", txt)
	}
	r.mode = ModeIterative
	if got, _ := r.route("www.example.com.", dns.TypeA); got != routeIterative {
		t.Errorf("iterative mode route = %v", got)
	}
}

// Opted-out domains are refused after the probe name, the special domains and the master's hosts, and
// before the local domains; they match on a label boundary.
func TestRouterOptOut(t *testing.T) {
	cfg := testConfig(ModeRecursive, "127.0.0.1:53")
	cfg.Upstreams = []string{"198.51.100.53:53"}
	cfg.LocalNames = []string{"scantor.localhost", "s3.example.org"}
	cfg.LocalDomains = []string{"corp.example"}
	cfg.OptOutDomains = []string{"Example.org", "scantor.localhost", "host.corp.example", "invalid", "scantor.invalid", "onion", "localhost"}
	s, err := cfg.compile()
	if err != nil {
		t.Fatal(err)
	}
	r := &router{nodeID: testNodeID, spec: testSpec, mode: s.mode, localNames: s.localNames, localDomains: s.localDomains, optOut: s.optOut}
	cases := []struct {
		name string
		want route
	}{
		{"example.org.", routeBlocked},
		{"a.example.org.", routeBlocked},
		{"a.b.example.org.", routeBlocked},
		// Label boundary: badexample.org is not below example.org, and the parents stay.
		{"badexample.org.", routeRecursive},
		{"org.", routeRecursive},
		{"example.org.evil.test.", routeRecursive},
		// The probe name, the special domains and the master's hosts win.
		{ProbeName, routeAnswer},
		{"x.invalid.", routeAnswer},
		{"x.onion.", routeAnswer},
		{"localhost.", routeAnswer},
		{"scantor.localhost.", routeLocal},
		{"s3.example.org.", routeLocal},
		// Local domains do not.
		{"fixtures.scantor.localhost.", routeBlocked},
		{"host.corp.example.", routeBlocked},
		{"x.host.corp.example.", routeBlocked},
		{"other.corp.example.", routeLocal},
	}
	for _, tc := range cases {
		if got, _ := r.route(tc.name, dns.TypeA); got != tc.want {
			t.Errorf("route(%s) = %v, want %v", tc.name, got, tc.want)
		}
	}
	if routeBlocked.String() != "blocked" {
		t.Errorf("String = %s", routeBlocked)
	}
	// Without opted-out domains nothing is blocked.
	r.optOut = nil
	if got, _ := r.route("a.example.org.", dns.TypeA); got != routeRecursive {
		t.Errorf("without opt-outs: %v", got)
	}
}

// An answer leads into an opted-out domain through the owner of a record or the target of a CNAME or
// DNAME, in any letter case; other record data does not count.
func TestRouterLeadsToOptOut(t *testing.T) {
	r := &router{optOut: map[string]bool{"optout.test.": true}}
	rr := func(s string) dns.RR {
		t.Helper()
		v, err := dns.NewRR(s)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	cases := []struct {
		answer []dns.RR
		want   bool
	}{
		{[]dns.RR{rr("www.example.test. 300 IN A 192.0.2.10")}, false},
		{[]dns.RR{rr("www.example.test. 300 IN CNAME X.OptOut.TEST."), rr("X.OptOut.TEST. 300 IN A 192.0.2.10")}, true},
		{[]dns.RR{rr("www.example.test. 300 IN CNAME x.optout.test")}, true},
		{[]dns.RR{rr("old.example.test. 300 IN DNAME OPTOUT.test.")}, true},
		{[]dns.RR{rr("www.example.test. 300 IN A 192.0.2.10"), rr("y.Optout.Test. 300 IN A 192.0.2.11")}, true},
		{[]dns.RR{rr("www.example.test. 300 IN CNAME notoptout.test.")}, false},
		// Record data other than CNAME and DNAME targets is not a name the client resolves through it.
		{[]dns.RR{rr("example.test. 300 IN MX 10 mail.optout.test.")}, false},
		{[]dns.RR{rr("example.test. 300 IN NS ns.optout.test.")}, false},
		{nil, false},
	}
	for i, tc := range cases {
		if got := r.leadsToOptOut(tc.answer); got != tc.want {
			t.Errorf("case %d %v: %v, want %v", i, tc.answer, got, tc.want)
		}
	}
	if (&router{}).leadsToOptOut([]dns.RR{rr("x.optout.test. 300 IN A 192.0.2.10")}) {
		t.Error("blocked without opted-out domains")
	}
}
