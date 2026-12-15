package hostmetrics

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/procfs"
)

// The fixture's interfaces: lo, docker0, br-…, veth… are left out, eth0 carries the default route and
// comes first.
func TestReadNetworkFixture(t *testing.T) {
	got, err := ReadNetwork(fixture)
	if err != nil {
		t.Fatal(err)
	}
	want := []Interface{
		{Name: "eth0", Default: true, RxBytes: 5000000000, TxBytes: 2000000000, RxPackets: 4000000, TxPackets: 3000000},
		{Name: "eth1", RxBytes: 100000, TxBytes: 200000, RxPackets: 1000, TxPackets: 2000},
		{Name: "wg0", RxBytes: 10000, TxBytes: 20000, RxPackets: 100, TxPackets: 200},
	}
	if !slices.Equal(got, want) {
		t.Errorf("interfaces = %+v\nwant %+v", got, want)
	}
}

// Without /proc/net/route no interface is a default-route interface; without /proc/net/dev the sample
// fails.
func TestReadNetworkWithoutRoutes(t *testing.T) {
	dir := writeProc(t, map[string]string{
		"net/dev": "h1\nh2\n  eth0: 1 2 0 0 0 0 0 0 3 4 0 0 0 0 0 0\n",
	})
	got, err := ReadNetwork(dir)
	if err != nil || len(got) != 1 || got[0].Default || got[0].RxBytes != 1 || got[0].TxPackets != 4 {
		t.Errorf("interfaces = %+v, %v", got, err)
	}
	if _, err := ReadNetwork(writeProc(t, map[string]string{"stat": ""})); err == nil {
		t.Error("no error without net/dev")
	}
	// A garbled line (too few columns) is an error, never a panic.
	if _, err := ReadNetwork(writeProc(t, map[string]string{"net/dev": "h1\nh2\n  eth0: 1 2\n"})); err == nil {
		t.Error("no error for a garbled net/dev")
	}
}

func TestInterfaceNames(t *testing.T) {
	for _, name := range []string{"eth0", "enp3s0f1", "bond0.100", "wlan0@x", "tap0", "ens3:1", "a-b_c"} {
		if !ValidInterfaceName(name) {
			t.Errorf("%q refused", name)
		}
	}
	for _, name := range []string{"", "sixteen-chars-xx", "eth 0", "eth$0", "ä0", "a/b", `a"b`} {
		if ValidInterfaceName(name) {
			t.Errorf("%q accepted", name)
		}
	}
	for _, name := range []string{"lo", "veth1a2b", "br-0123456789ab", "docker0", "virbr0", "cni0", "flannel.1", "cali123"} {
		if !Excluded(name) {
			t.Errorf("%q not excluded", name)
		}
	}
	for _, name := range []string{"eth0", "lo0", "bridge0", "tap0", "tun0", "wg0", "ens5"} {
		if Excluded(name) {
			t.Errorf("%q excluded", name)
		}
	}
}

// Default-route interfaces first, then by name; invalid names are dropped; at most MaxInterfaces remain.
func TestSelectInterfaces(t *testing.T) {
	dev := procfs.NetDev{"bad name": {Name: "bad name", RxPackets: 1}, "lo": {Name: "lo", RxPackets: 1}}
	for i := range 20 {
		name := fmt.Sprintf("eth%02d", i)
		dev[name] = procfs.NetDevLine{Name: name, RxBytes: uint64(i), RxPackets: 1}
	}
	// Idle tunnel fallback devices never crowd out the interfaces that carry traffic.
	for _, name := range []string{"erspan0", "gre0", "gretap0", "ip6_vti0", "ip6gre0", "ip6tnl0", "ip_vti0", "sit0", "tunl0"} {
		dev[name] = procfs.NetDevLine{Name: name}
	}
	got := SelectInterfaces(dev, map[string]bool{"eth19": true, "eth07": true})
	if len(got) != MaxInterfaces {
		t.Fatalf("%d interfaces", len(got))
	}
	names := make([]string, 0, len(got))
	for _, i := range got {
		names = append(names, i.Name)
	}
	if !strings.HasPrefix(strings.Join(names, ","), "eth07,eth19,eth00,eth01,") || !got[0].Default || got[2].Default || names[15] != "eth14" {
		t.Errorf("order = %v", names)
	}
}

func TestDefaultRouteInterfaces(t *testing.T) {
	routes := []procfs.NetRouteLine{
		{Iface: "eth0", Destination: 0, Mask: 0, Flags: 0x3},
		{Iface: "eth1", Destination: 0x0001A8C0, Mask: 0x00FFFFFF, Flags: 0x1},
		{Iface: "eth2", Destination: 0, Mask: 0, Flags: 0x2}, // not up
		{Iface: "wg0", Destination: 0, Mask: 0, Flags: 0x1},
	}
	got := defaultRouteInterfaces(routes)
	if len(got) != 2 || !got["eth0"] || !got["wg0"] {
		t.Errorf("defaults = %v", got)
	}
}

func TestNetworkRates(t *testing.T) {
	prev := []Interface{{Name: "eth0", Default: true, RxBytes: 1000, TxBytes: 2000}, {Name: "eth1", RxBytes: 500, TxBytes: 500}, {Name: "wg0", RxBytes: 100, TxBytes: 100}}
	cur := []Interface{
		{Name: "eth0", Default: true, RxBytes: 21000, TxBytes: 4000},
		{Name: "eth1", RxBytes: 10, TxBytes: 900}, // recreated: its counters went back
		{Name: "wg0", RxBytes: 2100, TxBytes: 100},
		{Name: "eth2", RxBytes: 50, TxBytes: 50}, // new
	}
	got := NetworkRates(prev, cur, 2*time.Second)
	want := []InterfaceRate{
		{Name: "eth0", Default: true, RxBytesPerSec: 10000, TxBytesPerSec: 1000},
		{Name: "wg0", RxBytesPerSec: 1000, TxBytesPerSec: 0},
	}
	if !slices.Equal(got, want) {
		t.Errorf("rates = %+v", got)
	}
	if rx, tx := TotalRates(got, HasDefaultRoute(cur)); rx != 10000 || tx != 1000 {
		t.Errorf("total with a default route = %v %v", rx, tx)
	}
	if rx, tx := TotalRates(want[1:], false); rx != 1000 || tx != 0 {
		t.Errorf("total without one = %v %v", rx, tx)
	}
	if NetworkRates(prev, cur, 0) != nil {
		t.Error("rates without elapsed time")
	}
}

// A default-route interface without a rate in the window (its counters went back, or it is new) leaves
// the other interfaces out of the sums all the same: they would count the uplink's traffic again.
func TestTotalRatesDefaultRouteWithoutRate(t *testing.T) {
	prev := []Interface{
		{Name: "ppp0", Default: true, RxBytes: 50000, TxBytes: 50000},
		{Name: "tun0", Default: true, RxBytes: 1000, TxBytes: 1000},
		{Name: "eth0", RxBytes: 100000, TxBytes: 100000},
		{Name: "wg0", RxBytes: 100, TxBytes: 100},
	}
	reset := []Interface{
		{Name: "ppp0", Default: true, RxBytes: 10, TxBytes: 10}, // reconnected: its counters went back
		{Name: "eth0", RxBytes: 120000, TxBytes: 110000},
		{Name: "wg0", RxBytes: 2100, TxBytes: 100},
		{Name: "tun0", Default: true, RxBytes: 3000, TxBytes: 2000},
	}
	if !HasDefaultRoute(reset) || HasDefaultRoute(prev[2:]) {
		t.Fatal("HasDefaultRoute")
	}
	rates := NetworkRates(prev, reset, 2*time.Second)
	if rx, tx := TotalRates(rates, HasDefaultRoute(reset)); rx != 1000 || tx != 500 {
		t.Errorf("total with one default route left = %v %v", rx, tx)
	}
	// The only default-route interface is reset or new: the sums are 0 for this window.
	only := []Interface{{Name: "ppp0", Default: true, RxBytes: 10, TxBytes: 10}, reset[1], reset[2]}
	rates = NetworkRates(prev, only, 2*time.Second)
	if len(rates) != 2 {
		t.Fatalf("rates = %+v", rates)
	}
	if rx, tx := TotalRates(rates, HasDefaultRoute(only)); rx != 0 || tx != 0 {
		t.Errorf("total without a default-route rate = %v %v", rx, tx)
	}
	fresh := []Interface{{Name: "ppp1", Default: true, RxBytes: 10, TxBytes: 10}, reset[1], reset[2]}
	if rx, tx := TotalRates(NetworkRates(prev, fresh, 2*time.Second), HasDefaultRoute(fresh)); rx != 0 || tx != 0 {
		t.Errorf("total with a new default-route interface = %v %v", rx, tx)
	}
}

// A default-route interface stays even before it carried a packet; every other idle interface is left out.
func TestSelectInterfacesKeepsAnIdleDefaultRoute(t *testing.T) {
	dev := procfs.NetDev{
		"eth0": {Name: "eth0"},
		"eth1": {Name: "eth1", TxPackets: 3, TxBytes: 180},
		"sit0": {Name: "sit0"},
	}
	got := SelectInterfaces(dev, map[string]bool{"eth0": true})
	if len(got) != 2 || got[0].Name != "eth0" || !got[0].Default || got[1].Name != "eth1" {
		t.Errorf("interfaces = %+v", got)
	}
}
