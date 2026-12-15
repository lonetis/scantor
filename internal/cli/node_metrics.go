package cli

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/hostmetrics"
)

// The hidden `scantor node metrics` commands run inside the metrics helper, the host-network container
// the node daemon creates from its own image (docs/nodes.md §6.13): `serve` is its command and
// `healthcheck` its container healthcheck. Neither reads the environment: serve gets everything from its
// flags.

// Bounds of serve's --interval: the healthcheck counts a sample older than hostmetrics.StateMaxAge as
// stale, so at least two samples fall into that age.
const (
	minMetricsInterval = 500 * time.Millisecond
	maxMetricsInterval = hostmetrics.StateMaxAge / 2
)

func newNodeMetricsCommand(app *App) *cobra.Command {
	cmd := &cobra.Command{
		Use:    "metrics",
		Short:  "Run the metrics helper (runs inside the metrics helper container of the node daemon)",
		Hidden: true,
		Args:   cobra.NoArgs,
		RunE:   func(cmd *cobra.Command, _ []string) error { return cmd.Help() },
	}
	cmd.AddCommand(newNodeMetricsServeCommand(app), newNodeMetricsHealthcheckCommand(app))
	return cmd
}

func newNodeMetricsServeCommand(app *App) *cobra.Command {
	var nodeID, specHash string
	var interval time.Duration
	cmd := &cobra.Command{
		Use:   "serve",
		Short: "Print the host network counters as one JSON line per interval until SIGTERM",
		Long: "Read the interface counters of this network namespace (/proc/net/dev, default routes from " +
			"/proc/net/route) every interval, print each sample as one line of JSON on stdout and keep " +
			hostmetrics.StatePath + " current for the healthcheck. Loopback, container and bridge interfaces are " +
			"left out; at most 16 interfaces are listed, the default-route ones first.",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			switch {
			case strings.TrimSpace(nodeID) == "" || len(nodeID) > 64:
				return ValidationError(errors.New("--node: a node id is required"))
			case !strings.HasPrefix(specHash, "sha256:") || len(specHash) > 128:
				return ValidationError(errors.New("--spec-hash: must be sha256:<hex>"))
			case interval < minMetricsInterval || interval > maxMetricsInterval:
				return ValidationError(fmt.Errorf("--interval: must be between %s and %s", minMetricsInterval, maxMetricsInterval))
			}
			err := hostmetrics.Serve(cmd.Context(), hostmetrics.ServeOptions{
				ProcRoot: hostmetrics.DefaultProcRoot, StatePath: hostmetrics.StatePath,
				Node: nodeID, Spec: specHash, Interval: interval, Out: app.Stdout,
			})
			if err != nil {
				return PlatformError(err)
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&nodeID, "node", "", "id of the node the helper samples for")
	cmd.Flags().StringVar(&specHash, "spec-hash", "", "spec hash of the helper container (sha256:<hex>)")
	cmd.Flags().DurationVar(&interval, "interval", hostmetrics.DefaultInterval, "time between two samples")
	_ = cmd.MarkFlagRequired("node")
	_ = cmd.MarkFlagRequired("spec-hash")
	return cmd
}

func newNodeMetricsHealthcheckCommand(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "healthcheck",
		Short: "Print the helper's newest sample and exit 0 when it is fresh",
		Long: "Read " + hostmetrics.StatePath + ", print its sample as one line of JSON and exit 0 when the sample " +
			"is younger than " + hostmetrics.StateMaxAge.String() + " and holds the interface counters; exit 1 otherwise.",
		Args: cobra.NoArgs,
		RunE: func(*cobra.Command, []string) error {
			line, err := hostmetrics.Healthcheck(hostmetrics.StatePath, time.Now())
			if line != nil {
				if _, werr := fmt.Fprintln(app.Stdout, string(line)); werr != nil && err == nil {
					err = werr
				}
			}
			if err != nil {
				return WithExit(1, err)
			}
			return nil
		},
	}
}
