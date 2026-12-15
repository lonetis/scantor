package hostmetrics

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/prometheus/procfs"
)

// MaxInterfaces bounds the interfaces of a sample (docs/nodes.md §6.13): the default-route interfaces
// come first, then the others by name.
const MaxInterfaces = 16

// interfaceName is the alphabet of an interface name the daemon reports (at most IFNAMSIZ − 1 bytes).
var interfaceName = regexp.MustCompile(`^[A-Za-z0-9_.:@-]{1,15}$`)

// ValidInterfaceName reports whether name is an interface name the daemon may report.
func ValidInterfaceName(name string) bool { return interfaceName.MatchString(name) }

// excludedPrefixes are the interfaces of containers and of the virtual bridges and overlays of Docker,
// libvirt and the usual Kubernetes network plugins: their traffic is also counted on a host interface or
// never leaves the host.
var excludedPrefixes = []string{"veth", "br-", "docker", "virbr", "cni", "flannel", "cali"}

// Excluded reports whether an interface is left out of the samples: the loopback interface and the
// interfaces of excludedPrefixes.
func Excluded(name string) bool {
	if name == "lo" {
		return true
	}
	for _, p := range excludedPrefixes {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

// Interface is the counters of one network interface (cumulative since it came up). Default marks an
// interface of an IPv4 default route.
type Interface struct {
	Name      string `json:"name"`
	Default   bool   `json:"default"`
	RxBytes   uint64 `json:"rxBytes"`
	TxBytes   uint64 `json:"txBytes"`
	RxPackets uint64 `json:"rxPackets"`
	TxPackets uint64 `json:"txPackets"`
}

// ReadNetwork reads the interface counters of the reading process's network namespace (/proc/net/dev)
// and marks the default-route interfaces (/proc/net/route; without that file none is marked).
func ReadNetwork(procRoot string) ([]Interface, error) {
	fs, err := procfs.NewFS(procRoot)
	if err != nil {
		return nil, fmt.Errorf("procfs %s: %w", procRoot, err)
	}
	var dev procfs.NetDev
	if err := guard(func() error {
		var err error
		dev, err = fs.NetDev()
		return err
	}); err != nil {
		return nil, fmt.Errorf("net/dev: %w", err)
	}
	defaults := map[string]bool{}
	_ = guard(func() error {
		routes, err := fs.NetRoute()
		if err != nil {
			return err
		}
		for name := range defaultRouteInterfaces(routes) {
			defaults[name] = true
		}
		return nil
	})
	return SelectInterfaces(dev, defaults), nil
}

// rtfUp is RTF_UP of a route's flags.
const rtfUp = 0x1

// defaultRouteInterfaces returns the interfaces of the IPv4 default routes that are up.
func defaultRouteInterfaces(routes []procfs.NetRouteLine) map[string]bool {
	out := map[string]bool{}
	for _, r := range routes {
		if r.Destination == 0 && r.Mask == 0 && r.Flags&rtfUp != 0 {
			out[r.Iface] = true
		}
	}
	return out
}

// SelectInterfaces turns the counters of /proc/net/dev into a sample's interfaces: excluded and invalid
// names are dropped, and so is every interface but a default-route one that never carried a packet (the
// fallback devices a kernel creates per tunnel module, such as gre0, sit0 or tunl0, would otherwise fill
// the bound before the interfaces that carry traffic). The default-route interfaces come first, the
// others follow by name, and at most MaxInterfaces remain.
func SelectInterfaces(dev procfs.NetDev, defaults map[string]bool) []Interface {
	out := make([]Interface, 0, len(dev))
	for name, line := range dev {
		if Excluded(name) || !ValidInterfaceName(name) {
			continue
		}
		if !defaults[name] && line.RxPackets == 0 && line.TxPackets == 0 {
			continue
		}
		out = append(out, Interface{
			Name: name, Default: defaults[name],
			RxBytes: line.RxBytes, TxBytes: line.TxBytes, RxPackets: line.RxPackets, TxPackets: line.TxPackets,
		})
	}
	slices.SortFunc(out, func(a, b Interface) int {
		switch {
		case a.Default && !b.Default:
			return -1
		case b.Default && !a.Default:
			return 1
		}
		return strings.Compare(a.Name, b.Name)
	})
	if len(out) > MaxInterfaces {
		out = out[:MaxInterfaces]
	}
	return out
}

// InterfaceRate is the traffic of one interface in bytes per second.
type InterfaceRate struct {
	Name          string
	Default       bool
	RxBytesPerSec float64
	TxBytesPerSec float64
}

// NetworkRates returns the rates of the interfaces of cur that prev holds too, in cur's order, over
// elapsed. An interface whose counters went back (it was recreated, or its counters wrapped) has no rate
// in this window; nothing has one when elapsed is not positive.
func NetworkRates(prev, cur []Interface, elapsed time.Duration) []InterfaceRate {
	if elapsed <= 0 {
		return nil
	}
	seconds := elapsed.Seconds()
	before := make(map[string]Interface, len(prev))
	for _, i := range prev {
		before[i.Name] = i
	}
	out := make([]InterfaceRate, 0, len(cur))
	for _, i := range cur {
		p, ok := before[i.Name]
		if !ok || i.RxBytes < p.RxBytes || i.TxBytes < p.TxBytes {
			continue
		}
		out = append(out, InterfaceRate{
			Name: i.Name, Default: i.Default,
			RxBytesPerSec: float64(i.RxBytes-p.RxBytes) / seconds,
			TxBytesPerSec: float64(i.TxBytes-p.TxBytes) / seconds,
		})
	}
	return out
}

// HasDefaultRoute reports whether a sample has a default-route interface.
func HasDefaultRoute(ifaces []Interface) bool {
	return slices.ContainsFunc(ifaces, func(i Interface) bool { return i.Default })
}

// TotalRates sums the rates of the default-route interfaces when the sample has one (anyDefault, see
// HasDefaultRoute), or of all interfaces when it has none: other interfaces of a host often carry the same
// traffic again (the members of a bond, a tunnel over the uplink), so the default routes are the node's
// traffic. anyDefault comes from the sample, not from rates, which lack the interfaces that are new or
// whose counters went back: a default-route interface without a rate in this window adds nothing, and
// the other interfaces never stand in for it.
func TotalRates(rates []InterfaceRate, anyDefault bool) (rx, tx float64) {
	for _, r := range rates {
		if anyDefault && !r.Default {
			continue
		}
		rx += r.RxBytesPerSec
		tx += r.TxBytesPerSec
	}
	return rx, tx
}
