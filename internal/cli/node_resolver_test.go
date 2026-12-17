package cli

import (
	"encoding/json"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/zmap/dns"

	"github.com/lonetis/scantor/internal/resolver"
)

func TestNodeResolverCommandsAreHidden(t *testing.T) {
	app, out, _ := testApp(nil)
	if code := run(app, "node", "--help"); code != ExitOK {
		t.Fatalf("exit %d", code)
	}
	if strings.Contains(out.String(), "resolver") {
		t.Errorf("node --help lists the resolver:\n%s", out.String())
	}
}

func TestNodeResolverServeValidatesItsFlags(t *testing.T) {
	app, _, errOut := testApp(nil)
	if code := run(app, "node", "resolver", "serve", "--spec-hash", "sha256:x"); code != ExitValidation || !strings.Contains(errOut.String(), "config") {
		t.Errorf("missing --config: exit %d, stderr %q", code, errOut.String())
	}
	app, _, errOut = testApp(nil)
	if code := run(app, "node", "resolver", "serve", "--config", `{"nodeId":"n","bogus":1}`, "--spec-hash", "sha256:x"); code != ExitValidation ||
		!strings.Contains(errOut.String(), "--config") || !strings.Contains(errOut.String(), "unknown field") {
		t.Errorf("unknown field: exit %d, stderr %q", code, errOut.String())
	}
	cfg := validResolverConfig(t, "127.0.0.1:53")
	app, _, errOut = testApp(nil)
	if code := run(app, "node", "resolver", "serve", "--config", cfg, "--spec-hash", "sha256:x", "--opt-out-domains", "ok.example,a..b"); code != ExitValidation ||
		!strings.Contains(errOut.String(), "--opt-out-domains") || !strings.Contains(errOut.String(), "a..b") {
		t.Errorf("invalid opted-out domain: exit %d, stderr %q", code, errOut.String())
	}
	app, _, errOut = testApp(nil)
	if code := run(app, "node", "resolver", "serve", "--config", cfg, "--spec-hash", "sha256:x", "--opt-out-domains", strings.Repeat("x.example,", 6001)); code != ExitValidation ||
		!strings.Contains(errOut.String(), "--opt-out-domains") {
		t.Errorf("oversized value: exit %d, stderr %q", code, errOut.String())
	}
}

// validResolverConfig is the --config of a recursive resolver on addr.
func validResolverConfig(t *testing.T, addr string) string {
	t.Helper()
	cfg, err := json.Marshal(resolver.Config{
		NodeID: "2d9e1f6a-0b7c-4c3e-9f1a-5b6c7d8e9f00", Listen: addr, Clients: []string{"127.0.0.0/8"}, Mode: resolver.ModeRecursive,
		// A closed loopback port: the upstream check fails at once and no query leaves the host.
		Upstreams: []string{"127.0.0.1:9"}, TrustedServers: []string{"127.0.0.1:9"},
		CacheBytes: resolver.MinCacheBytes, MaxLookups: 4, LogLevel: "info", LogFormat: "json",
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(cfg)
}

// freeUDPAndTCPAddr is a loopback address whose port is free for UDP and for TCP: the resolver binds both, and a port
// that is only free for UDP (another test's TCP socket holds it) fails the bind until its retry.
func freeUDPAndTCPAddr(t *testing.T) string {
	t.Helper()
	for range 20 {
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := ln.Addr().String()
		pc, err := net.ListenPacket("udp4", addr)
		_ = ln.Close()
		if err == nil {
			_ = pc.Close()
			return addr
		}
	}
	t.Fatal("no loopback port is free for both UDP and TCP")
	return ""
}

// serve answers until SIGINT/SIGTERM, then drains and exits 0; it refuses the domains of its repeated
// --opt-out-domains flags.
func TestNodeResolverServeStopsOnSignal(t *testing.T) {
	addr := freeUDPAndTCPAddr(t)
	cfg := validResolverConfig(t, addr)
	app, out, errOut := testApp(nil)
	done := make(chan int, 1)
	go func() {
		done <- run(app, "node", "resolver", "serve", "--config", cfg, "--spec-hash", "sha256:abc",
			"--opt-out-domains", "a.example,Blocked.Example", "--opt-out-domains", "c.example")
	}()
	q := new(dns.Msg)
	q.SetQuestion(resolver.ProbeName, dns.TypeTXT)
	// Longer than one bind retry (5 s): a port another test's socket holds for a moment delays the bind once.
	deadline := time.Now().Add(15 * time.Second)
	for {
		r, _, err := (&dns.Client{Timeout: 200 * time.Millisecond}).Exchange(q, addr)
		if err == nil && len(r.Answer) == 1 && strings.Contains(r.Answer[0].String(), "spec=sha256:abc") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the resolver did not answer: %v (stderr %q, log %q)", err, errOut.String(), out.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
	for _, name := range []string{"x.blocked.example.", "c.example."} {
		q := new(dns.Msg)
		q.SetQuestion(name, dns.TypeA)
		q.SetEdns0(1232, false)
		r, _, err := (&dns.Client{Timeout: time.Second}).Exchange(q, addr)
		if err != nil || r.Rcode != dns.RcodeNameError || r.IsEdns0() == nil || len(r.IsEdns0().Option) != 1 {
			t.Errorf("%s: %v %v", name, r, err)
			continue
		}
		if e, ok := r.IsEdns0().Option[0].(*dns.EDNS0_EDE); !ok || e.InfoCode != dns.ExtendedErrorCodeBlocked {
			t.Errorf("%s: option %v, want EDE 15", name, r.IsEdns0().Option[0])
		}
	}
	if err := syscall.Kill(os.Getpid(), syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
	select {
	case code := <-done:
		if code != ExitOK {
			t.Errorf("exit %d, stderr %q", code, errOut.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("serve did not stop")
	}
	if !strings.Contains(out.String(), "node resolver listening") || !strings.Contains(out.String(), "node resolver stopped") {
		t.Errorf("log:\n%s", out.String())
	}
}

func TestNodeResolverHealthcheckFailsWithoutState(t *testing.T) {
	if _, err := os.Stat(resolver.StatePath); err == nil {
		t.Skip("a resolver state file exists on this host")
	}
	app, out, errOut := testApp(nil)
	if code := run(app, "node", "resolver", "healthcheck"); code != 1 || out.Len() != 0 || !strings.Contains(errOut.String(), "state") {
		t.Errorf("exit %d, stdout %q, stderr %q", code, out.String(), errOut.String())
	}
}
