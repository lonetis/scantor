package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
)

// Node allocations and scan node limits of a scan (docs/nodes.md §12.9), set by admins: `scans allocate`
// changes them on a scan, `scans start --node-allocation/--node-limit` sets them on a new one, and
// `scans get` shows them.

func init() {
	registerCommand("scans", newScansAllocateCommand)
}

// apiNodeAllocationHelp explains node allocations and scan node limits to the commands that set them.
const apiNodeAllocationHelp = "A node allocation keeps at least that many of the scan's runners on the node: they are " +
	"placed only there and wait while the node cannot take them. A scan node limit is the most runners of the scan on " +
	"the node (0: none). The other runners (workers minus the allocations) float over the nodes that match the scan's " +
	"node selector as usual, within the limits, and may join an allocation's runners on its node. Allocations and limits apply to runners only, never to the scheduler. A node " +
	"must exist, match the scan's node selector and, once it reported them, the revision's platform and " +
	"Docker-in-Docker for a privileged revision; the allocations sum to at most the scan's workers. Admins only. " +
	apiNodeArgHelp

// apiNodeValue is one NODE=N flag value; None is NODE=none.
type apiNodeValue struct {
	Node  string
	Value int
	None  bool
}

// apiParseNodeValues parses repeated NODE=N flags: N an integer of at least min, or none when allowNone.
// A node given twice in the same flag is a usage error.
func apiParseNodeValues(flag string, values []string, min int, allowNone bool) ([]apiNodeValue, error) {
	out := make([]apiNodeValue, 0, len(values))
	seen := map[string]bool{}
	for _, v := range values {
		node, raw, ok := strings.Cut(v, "=")
		node = strings.TrimSpace(node)
		if !ok || node == "" {
			return nil, UsageError(fmt.Errorf("invalid %s %q: use NODE=N (a node name or id)", flag, v))
		}
		if seen[node] {
			return nil, UsageError(fmt.Errorf("%s names node %s twice", flag, node))
		}
		seen[node] = true
		if allowNone && strings.TrimSpace(raw) == "none" {
			out = append(out, apiNodeValue{Node: node, None: true})
			continue
		}
		n, err := strconv.Atoi(strings.TrimSpace(raw))
		if err != nil || n < min {
			hint := ""
			if allowNone {
				hint = " or none"
			}
			return nil, UsageError(fmt.Errorf("invalid %s %q: N must be an integer of at least %d%s", flag, v, min, hint))
		}
		out = append(out, apiNodeValue{Node: node, Value: n})
	}
	return out, nil
}

// apiNodeAllocationRefs collects node allocations and scan node limits by node reference, in the order
// the nodes were first named.
type apiNodeAllocationRefs struct {
	order   []string
	patches map[string]*api.NodeAllocationPatch
}

func (r *apiNodeAllocationRefs) patch(node string) *api.NodeAllocationPatch {
	if r.patches == nil {
		r.patches = map[string]*api.NodeAllocationPatch{}
	}
	p, ok := r.patches[node]
	if !ok {
		p = &api.NodeAllocationPatch{}
		r.patches[node] = p
		r.order = append(r.order, node)
	}
	return p
}

// add records parsed --node / --limit values.
func (r *apiNodeAllocationRefs) add(values []apiNodeValue, limit bool) {
	for _, v := range values {
		p := r.patch(v.Node)
		value := v.Value
		switch {
		case limit && v.None:
			p.ClearMaxWorkers = true
		case limit:
			p.MaxWorkers = &value
		case v.None:
			p.ClearWorkers = true
		default:
			p.Workers = &value
		}
	}
}

// remove records --remove: both values null, which removes the node.
func (r *apiNodeAllocationRefs) remove(node string) error {
	if _, ok := r.patches[node]; ok {
		return UsageError(fmt.Errorf("node %s is given with --remove and with --node or --limit", node))
	}
	p := r.patch(node)
	p.ClearWorkers, p.ClearMaxWorkers = true, true
	return nil
}

// resolve turns the node references into ids (one listNodes call when names are used) and returns the
// patches in the order the nodes were named.
func (r *apiNodeAllocationRefs) resolve(ctx context.Context, client *api.Client) ([]api.NodeAllocationPatch, error) {
	if len(r.order) == 0 {
		return nil, nil
	}
	ids, err := apiResolveNodes(ctx, client, r.order)
	if err != nil {
		return nil, err
	}
	out := make([]api.NodeAllocationPatch, 0, len(r.order))
	for _, node := range r.order {
		p := *r.patches[node]
		p.NodeID = ids[node]
		out = append(out, p)
	}
	return out, nil
}

// apiNodeAllocationsText renders a scan's node allocations, "" when it has none.
func apiNodeAllocationsText(s *api.Scan) string {
	if len(s.NodeAllocations) == 0 {
		return ""
	}
	parts := make([]string, 0, len(s.NodeAllocations))
	allocated := 0
	for _, a := range s.NodeAllocations {
		name := a.NodeID + " (deleted)"
		if a.NodeName != nil {
			name = *a.NodeName
		}
		var values []string
		if a.Workers != nil {
			allocated += *a.Workers
			values = append(values, apiCount(*a.Workers, "worker"))
		}
		if a.MaxWorkers != nil {
			values = append(values, fmt.Sprintf("limit %d", *a.MaxWorkers))
		}
		parts = append(parts, name+": "+strings.Join(values, ", "))
	}
	return fmt.Sprintf("%s (%d of %s floating)", strings.Join(parts, "; "), s.Settings.Workers-allocated, apiCount(s.Settings.Workers, "worker"))
}

func apiCount(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

func newScansAllocateCommand(app *App) *cobra.Command {
	var nodes, limits, removes []string
	var workers int
	var replace bool
	cmd := &cobra.Command{
		Use:   "allocate <scan>",
		Short: "Set the node allocations and scan node limits of a scan",
		Long: "Change the node allocations and scan node limits of a creating, running or paused scan. " +
			apiNodeAllocationHelp + "\n\n" +
			"--node NODE=N sets the node allocation and --limit NODE=M the scan node limit of a node (none removes " +
			"the value); --remove NODE removes both. Nodes you do not name keep their values, unless --replace makes " +
			"the named nodes the whole list (--replace alone removes every node allocation and limit). --workers sets " +
			"the scan's workers in the same change, for example to make room for a larger allocation. Runners above a " +
			"lowered limit drain gracefully, like a scale-in, and so do the floating runners that no longer fit when an " +
			"allocation grows or moves; new runners fill the allocations. Lowering an allocation alone drains nothing: " +
			"set a scan node limit to move runners off a node. The command prints the scan's node allocations afterwards.",
		Example: `  scantor scans allocate 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --node scan-eu-1=10 --node scan-eu-2=20 --workers 30
  scantor scans allocate 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --limit builtin=0
  scantor scans allocate 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --remove scan-eu-2
  scantor scans allocate 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --replace`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var refs apiNodeAllocationRefs
			allocations, err := apiParseNodeValues("--node", nodes, 1, true)
			if err != nil {
				return err
			}
			nodeLimits, err := apiParseNodeValues("--limit", limits, 0, true)
			if err != nil {
				return err
			}
			refs.add(allocations, false)
			refs.add(nodeLimits, true)
			for _, node := range removes {
				if err := refs.remove(strings.TrimSpace(node)); err != nil {
					return err
				}
			}
			var body api.UpdateScanNodeAllocations
			if cmd.Flags().Changed("workers") {
				if workers < 1 {
					return UsageError(errors.New("--workers must be at least 1"))
				}
				body.Workers = &workers
			}
			body.Replace = replace
			if len(refs.order) == 0 && body.Workers == nil && !replace {
				return UsageError(errors.New("give --node, --limit, --remove, --workers or --replace"))
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			if body.Nodes, err = refs.resolve(ctx, client); err != nil {
				return err
			}
			if replace && body.Nodes == nil {
				body.Nodes = []api.NodeAllocationPatch{}
			}
			scan, err := client.UpdateScanNodeAllocations(ctx, args[0], body)
			if err != nil {
				return err
			}
			return app.Output().Print(scan, func(w io.Writer) error {
				text := apiNodeAllocationsText(scan)
				if text == "" {
					text = "none"
				}
				_, err := fmt.Fprintf(w, "scan %s: %s; node allocations: %s\n", scan.ID, apiCount(scan.Settings.Workers, "worker"), text)
				return err
			})
		},
	}
	f := cmd.Flags()
	f.StringArrayVar(&nodes, "node", nil, "node allocation NODE=N: keep N runners on the node (none removes it; repeatable)")
	f.StringArrayVar(&limits, "limit", nil, "scan node limit NODE=M: at most M runners on the node, 0 for none (none removes it; repeatable)")
	f.StringArrayVar(&removes, "remove", nil, "remove the node allocation and the scan node limit of NODE (repeatable)")
	f.IntVar(&workers, "workers", 0, "set the scan's runner workers in the same change")
	f.BoolVar(&replace, "replace", false, "replace every node allocation and limit with the named nodes")
	return cmd
}
