package resolver

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/netip"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func validConfigJSON() map[string]any {
	return map[string]any{
		"nodeId":             testNodeID,
		"listen":             "10.10.0.1:53",
		"clients":            []string{"10.10.0.0/24"},
		"mode":               "recursive",
		"upstreams":          []string{"1.1.1.1:53", "[2606:4700:4700::1111]:53"},
		"useHostNameservers": false,
		"rootServers":        []string{},
		"localNames":         []string{"amqp.scantor.example.com", "scantor.example.com"},
		"localDomains":       []string{"corp.example"},
		"denyServers":        []string{"169.254.0.0/16", "fd00:ec2::254/128"},
		"trustedServers":     []string{},
		"cacheBytes":         268435456,
		"maxLookups":         1000,
		"upstreamQps":        0,
		"authoritativeQps":   200,
		"logLevel":           "info",
		"logFormat":          "json",
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestParseConfig(t *testing.T) {
	cfg, err := ParseConfig(mustJSON(t, validConfigJSON()))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Mode != ModeRecursive || cfg.MaxLookups != 1000 || len(cfg.Upstreams) != 2 {
		t.Errorf("parsed = %+v", cfg)
	}
	// Strict: unknown fields and trailing data are errors.
	withUnknown := validConfigJSON()
	withUnknown["upstream"] = []string{"8.8.8.8:53"}
	if _, err := ParseConfig(mustJSON(t, withUnknown)); err == nil || !strings.Contains(err.Error(), "unknown field") {
		t.Errorf("unknown field: %v", err)
	}
	if _, err := ParseConfig(append(mustJSON(t, validConfigJSON()), []byte(` {}`)...)); err == nil {
		t.Error("trailing data accepted")
	}
	if _, err := ParseConfig([]byte(`{"nodeId": 1}`)); err == nil {
		t.Error("wrong type accepted")
	}
}

func TestConfigValidation(t *testing.T) {
	cases := map[string]struct {
		edit func(map[string]any)
		want string // substring of the error; "" = valid
	}{
		"valid":                   {func(map[string]any) {}, ""},
		"iterative without roots": {func(m map[string]any) { m["mode"] = "iterative"; m["upstreams"] = []string{} }, ""},
		"host upstreams only":     {func(m map[string]any) { m["upstreams"] = []string{}; m["useHostNameservers"] = true }, ""},
		"empty log settings":      {func(m map[string]any) { m["logLevel"] = ""; m["logFormat"] = "" }, ""},
		"bad node id":             {func(m map[string]any) { m["nodeId"] = "a b" }, "nodeId"},
		"wildcard listen":         {func(m map[string]any) { m["listen"] = "0.0.0.0:53" }, "never a wildcard"},
		"ipv6 listen":             {func(m map[string]any) { m["listen"] = "[fd00::1]:53" }, "IPv4"},
		"listen without port":     {func(m map[string]any) { m["listen"] = "10.10.0.1" }, "listen"},
		"listen port 0":           {func(m map[string]any) { m["listen"] = "10.10.0.1:0" }, "listen"},
		"bad client":              {func(m map[string]any) { m["clients"] = []string{"10.10.0.0/33"} }, "clients"},
		"bad mode":                {func(m map[string]any) { m["mode"] = "disabled" }, "mode"},
		"recursive w/o servers":   {func(m map[string]any) { m["upstreams"] = []string{} }, "at least one upstream"},
		"upstream w/o port":       {func(m map[string]any) { m["upstreams"] = []string{"1.1.1.1"} }, "ip:port"},
		"upstream port 0":         {func(m map[string]any) { m["upstreams"] = []string{"1.1.1.1:0"} }, "port 0"},
		"link-local upstream":     {func(m map[string]any) { m["upstreams"] = []string{"[fe80::1]:53"} }, "link-local"},
		"zoned upstream":          {func(m map[string]any) { m["upstreams"] = []string{"[fe80::1%eth0]:53"} }, "link-local"},
		"ipv4 link-local server":  {func(m map[string]any) { m["upstreams"] = []string{"169.254.169.254:53"} }, ""},
		"multicast upstream":      {func(m map[string]any) { m["upstreams"] = []string{"239.1.1.1:53"} }, "unicast"},
		"ipv6 multicast root":     {func(m map[string]any) { m["rootServers"] = []string{"[ff02::1]:53"} }, "unicast"},
		"unspecified upstream":    {func(m map[string]any) { m["upstreams"] = []string{"0.0.0.0:53"} }, "unicast"},
		"unspecified v6 upstream": {func(m map[string]any) { m["upstreams"] = []string{"[::]:53"} }, "unicast"},
		"malformed v6 upstream":   {func(m map[string]any) { m["upstreams"] = []string{"[2001:db8::1::2]:53"} }, "ip:port"},
		"too many upstreams":      {func(m map[string]any) { m["upstreams"] = distinctServers(17) }, "at most 16"},
		"bad root":                {func(m map[string]any) { m["rootServers"] = []string{"a.root-servers.net"} }, "rootServers"},
		"bad trusted":             {func(m map[string]any) { m["trustedServers"] = []string{"172.17.0.1"} }, "trustedServers"},
		"bad local name":          {func(m map[string]any) { m["localNames"] = []string{"a..b"} }, "localNames"},
		"escaped local domain":    {func(m map[string]any) { m["localDomains"] = []string{`a\.b`} }, "localDomains"},
		"long local domain":       {func(m map[string]any) { m["localDomains"] = []string{strings.Repeat("a.", 127) + "aa"} }, "localDomains"},
		"bad deny":                {func(m map[string]any) { m["denyServers"] = []string{"169.254.0.0"} }, "denyServers"},
		"cache too small":         {func(m map[string]any) { m["cacheBytes"] = 1 << 20 }, "cacheBytes"},
		"cache too large":         {func(m map[string]any) { m["cacheBytes"] = int64(65) << 30 }, "cacheBytes"},
		"no lookups":              {func(m map[string]any) { m["maxLookups"] = 0 }, "maxLookups"},
		"too many lookups":        {func(m map[string]any) { m["maxLookups"] = 20001 }, "maxLookups"},
		"negative upstream qps":   {func(m map[string]any) { m["upstreamQps"] = -1 }, "upstreamQps"},
		"too high auth qps":       {func(m map[string]any) { m["authoritativeQps"] = 1000001 }, "authoritativeQps"},
		"bad log level":           {func(m map[string]any) { m["logLevel"] = "verbose" }, "logLevel"},
		"bad log format":          {func(m map[string]any) { m["logFormat"] = "xml" }, "logFormat"},
		// The opted-out domains travel as their own flag, never inside --config.
		"opt-out domains in config": {func(m map[string]any) { m["optOutDomains"] = []string{"example.org"} }, "unknown field"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			m := validConfigJSON()
			tc.edit(m)
			_, err := ParseConfig(mustJSON(t, m))
			switch {
			case tc.want == "" && err != nil:
				t.Errorf("valid config rejected: %v", err)
			case tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)):
				t.Errorf("error = %v, want one mentioning %q", err, tc.want)
			}
		})
	}
}

func distinctServers(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("198.51.100.%d:53", i+1)
	}
	return out
}

func TestConfigCompile(t *testing.T) {
	cfg, err := ParseConfig(mustJSON(t, validConfigJSON()))
	if err != nil {
		t.Fatal(err)
	}
	cfg.Upstreams = append(cfg.Upstreams, "[::ffff:8.8.8.8]:53")
	cfg.TrustedServers = []string{"172.17.0.1:53"}
	s, err := cfg.compile()
	if err != nil {
		t.Fatal(err)
	}
	if s.listen != netip.MustParseAddrPort("10.10.0.1:53") {
		t.Errorf("listen = %v", s.listen)
	}
	// v4-mapped servers are unmapped, names become lowercase FQDNs, built-in local domains are added.
	if s.upstreams[len(s.upstreams)-1] != netip.MustParseAddrPort("8.8.8.8:53") {
		t.Errorf("upstreams = %v", s.upstreams)
	}
	if !s.localNames["scantor.example.com."] || !s.trusted[netip.MustParseAddrPort("172.17.0.1:53")] {
		t.Errorf("localNames = %v, trusted = %v", s.localNames, s.trusted)
	}
	if s.localDomains[0] != "localhost." || s.localDomains[len(s.localDomains)-1] != "corp.example." {
		t.Errorf("localDomains = %v", s.localDomains)
	}
}

func TestSpecHashIgnoresOrderAndLogSettings(t *testing.T) {
	a, err := ParseConfig(mustJSON(t, validConfigJSON()))
	if err != nil {
		t.Fatal(err)
	}
	b := a
	b.Upstreams = []string{a.Upstreams[1], a.Upstreams[0], a.Upstreams[0]}
	b.LocalNames = []string{"Scantor.Example.com.", "amqp.scantor.example.com"}
	b.LogLevel, b.LogFormat = "debug", "text"
	if SpecHash("img", a) != SpecHash("img", b) {
		t.Error("equal configurations hash differently")
	}
	c := a
	c.Mode = ModeIterative
	if SpecHash("img", a) == SpecHash("img", c) || SpecHash("img", a) == SpecHash("other", a) {
		t.Error("different configurations hash equally")
	}
	if !reflect.DeepEqual(b.Normalize().Upstreams, a.Normalize().Upstreams) {
		t.Errorf("Normalize: %v vs %v", b.Normalize().Upstreams, a.Normalize().Upstreams)
	}
}

// optOutNames returns n distinct valid names of exactly size bytes each.
func optOutNames(t *testing.T, n, size int) []string {
	t.Helper()
	out := make([]string, n)
	for i := range out {
		name := fmt.Sprintf("n%06d", i)
		for len(name) < size {
			label := min(63, size-len(name)-1)
			if label < 1 { // a dot alone would end the name: lengthen the first label instead
				name = "x" + name
				continue
			}
			name += "." + strings.Repeat("a", label)
		}
		if len(name) != size || checkDomainName(name) != nil {
			t.Fatalf("name %q of %d bytes", name, len(name))
		}
		out[i] = name
	}
	return out
}

// The opted-out domains are normalized like the other names, compiled into a set of FQDNs and bounded by
// their number and their bytes (Σ len+1).
func TestOptOutDomainsConfig(t *testing.T) {
	base, err := ParseConfig(mustJSON(t, validConfigJSON()))
	if err != nil {
		t.Fatal(err)
	}
	cfg := base
	cfg.OptOutDomains = []string{"B.Example.org.", " a.example.org", "a.example.org", ""}
	if got := cfg.Normalize().OptOutDomains; !slices.Equal(got, []string{"a.example.org", "b.example.org"}) {
		t.Errorf("Normalize = %q", got)
	}
	s, err := cfg.compile()
	if err != nil {
		t.Fatal(err)
	}
	if len(s.optOut) != 2 || !s.optOut["a.example.org."] || !s.optOut["b.example.org."] {
		t.Errorf("compiled = %v", s.optOut)
	}
	// Never part of the --config JSON.
	if b := mustJSON(t, cfg); strings.Contains(string(b), "example.org") {
		t.Errorf("--config carries the opted-out domains: %s", b)
	}

	cases := map[string]struct {
		domains []string
		want    string // substring of the error; "" = valid
	}{
		"none":                  {nil, ""},
		"the most names":        {optOutNames(t, MaxOptOutDomains, 10), ""},
		"too many names":        {optOutNames(t, MaxOptOutDomains+1, 10), "optOutDomains: 20001 names, at most 20000"},
		"the most bytes":        {optOutNames(t, MaxOptOutDomainBytes/128, 127), ""},
		"too many bytes":        {optOutNames(t, MaxOptOutDomainBytes/128+1, 127), "optOutDomains: 262272 bytes, at most 262144"},
		"an invalid name":       {[]string{"ok.example", "a..b"}, `optOutDomains: invalid domain name "a..b"`},
		"several invalid names": {[]string{"x y.example", "ok.example", "a..b"}, "optOutDomains: 2 invalid names"},
		"a name too long":       {[]string{strings.Repeat("a.", 127) + "aa"}, "optOutDomains: invalid domain name"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			c := base
			c.OptOutDomains = tc.domains
			err := c.Validate()
			switch {
			case tc.want == "" && err != nil:
				t.Errorf("valid domains rejected: %v", err)
			case tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)):
				t.Errorf("error = %v, want one mentioning %q", err, tc.want)
			}
		})
	}
}

// Without opted-out domains the spec hash is the one of the configuration alone, so resolvers of nodes
// without opt-outs are not replaced; with them it follows the list's content.
func TestSpecHashOfOptOutDomains(t *testing.T) {
	cfg, err := ParseConfig(mustJSON(t, validConfigJSON()))
	if err != nil {
		t.Fatal(err)
	}
	legacy := func(image string, c Config) string {
		c = c.Normalize()
		c.LogLevel, c.LogFormat = "", ""
		b, err := json.Marshal(struct {
			Image  string `json:"image"`
			Config Config `json:"config"`
		}{image, c})
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(b)
		return "sha256:" + hex.EncodeToString(sum[:])
	}
	for _, none := range [][]string{nil, {}, {" "}} {
		cfg.OptOutDomains = none
		if SpecHash("img", cfg) != legacy("img", cfg) {
			t.Errorf("hash without domains (%q) changed", none)
		}
	}
	a, b, c := cfg, cfg, cfg
	a.OptOutDomains = []string{"example.org", "Example.net."}
	b.OptOutDomains = []string{"example.net", "example.org", "example.org"}
	c.OptOutDomains = []string{"example.org"}
	if SpecHash("img", a) == SpecHash("img", cfg) || SpecHash("img", a) == SpecHash("img", c) {
		t.Error("the opted-out domains do not change the hash")
	}
	if SpecHash("img", a) != SpecHash("img", b) {
		t.Error("equal lists hash differently")
	}
}

// The domains travel as repeated --opt-out-domains flags whose values stay below 60 000 bytes.
func TestOptOutDomainArgs(t *testing.T) {
	if args := OptOutDomainArgs(nil); args != nil {
		t.Errorf("no domains: %q", args)
	}
	if args := OptOutDomainArgs([]string{"a.example", "", "b.example"}); !slices.Equal(args, []string{"--opt-out-domains", "a.example,b.example"}) {
		t.Errorf("args = %q", args)
	}
	domains := optOutNames(t, 1000, 127) // 128 000 bytes with the commas: three values
	args := OptOutDomainArgs(domains)
	if len(args) != 6 {
		t.Fatalf("%d args, want three flags with a value each", len(args))
	}
	var values []string
	for i := 0; i < len(args); i += 2 {
		if args[i] != OptOutDomainsFlag || len(args[i+1]) > optOutChunkBytes {
			t.Errorf("arg %d: %q with a value of %d bytes", i, args[i], len(args[i+1]))
		}
		values = append(values, args[i+1])
	}
	// Each value but the last is full: the next name would not fit.
	for i, v := range values[:len(values)-1] {
		next, _, _ := strings.Cut(values[i+1], ",")
		if len(v)+1+len(next) <= optOutChunkBytes {
			t.Errorf("value %d of %d bytes could take %q", i, len(v), next)
		}
	}
	back, err := ParseOptOutDomainArgs(values)
	if err != nil || !slices.Equal(back, domains) {
		t.Errorf("round trip: %d domains, %v", len(back), err)
	}

	if got, err := ParseOptOutDomainArgs([]string{"a.example,,b.example,", "", " c.example "}); err != nil || !slices.Equal(got, []string{"a.example", "b.example", "c.example"}) {
		t.Errorf("parse = %q, %v", got, err)
	}
	if got, err := ParseOptOutDomainArgs(nil); err != nil || got != nil {
		t.Errorf("no values: %q, %v", got, err)
	}
	if _, err := ParseOptOutDomainArgs([]string{"a.example,a..b"}); err == nil || !strings.Contains(err.Error(), `invalid domain name "a..b"`) {
		t.Errorf("invalid name: %v", err)
	}
	if _, err := ParseOptOutDomainArgs([]string{strings.Repeat("a.example,", 6001)}); err == nil || !strings.Contains(err.Error(), "at most 60000") {
		t.Errorf("oversized value: %v", err)
	}
}
