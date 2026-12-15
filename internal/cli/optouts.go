package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
)

// `scantor opt-outs`: the opt-out list, the compiled blocklist and its enforcement on the nodes (docs/api.md,
// tag `opt-outs`; admins only). The opt-out requests of the disclaimer page are `scantor opt-outs requests`
// (optouts_requests.go), the export and import of the list are in optouts_transfer.go. Target values can come
// from anonymous visitors of the disclaimer page: human output is terminal-safe (Output.Print, Table).

func init() {
	registerGroup("", "opt-outs", "Manage the opt-out list and its enforcement (admins)", false)
	for _, build := range []CommandBuilder{
		newOptOutsListCommand, newOptOutsGetCommand, newOptOutsCreateCommand, newOptOutsUpdateCommand,
		newOptOutsDeleteCommand, newOptOutsCheckCommand, newOptOutsBlocklistCommand, newOptOutsRefreshCommand,
		newOptOutsExportCommand, newOptOutsImportCommand,
	} {
		registerCommand("opt-outs", build)
	}
}

const optOutsArgHelp = "An opt-out is addressed by its id ('scantor opt-outs list' shows it)."

const optOutsTargetHelp = "A target is an IP address (192.0.2.10), a CIDR range (198.51.100.0/24, at most /8 for IPv4 " +
	"and /16 for IPv6), a domain (example.org, which covers its subdomains) or an AS number (AS64500); a URL is " +
	"reduced to its host. Private, local and other special-purpose addresses, public suffixes, reserved AS numbers " +
	"and the hosts of this master are refused, and the whole list covers at most 2^26 IPv4 addresses and 16 IPv6 " +
	"prefixes shorter than /32."

const optOutsEnforcementHelp = "Every node enforces the opt-out list: a firewall table on its worker networks rejects " +
	"connections of workers, test runs and editors to opted-out addresses, and its node resolver refuses opted-out " +
	"domains and their subdomains. A domain also blocks the addresses it resolves to (re-resolved once a day) unless " +
	"it is DNS only; an AS number blocks the prefixes it announces (expanded once a day)."

// optOutsConfirmHelp explains --yes of create and requests approve.
const optOutsConfirmHelp = "Targets that add broad coverage (more than 65536 IPv4 addresses, an IPv6 prefix shorter " +
	"than /32 or any AS number) need --yes; without it the command fails with confirmationRequired and names what " +
	"they would add."

// optOutsCheckID validates an opt-out id before it reaches a request.
func optOutsCheckID(id string) error {
	if !apiIsUUID(id) {
		return UsageError(fmt.Errorf("%q is not an opt-out id ('scantor opt-outs list' shows them)", apiTruncate(id, 80)))
	}
	return nil
}

func newOptOutsListCommand(app *App) *cobra.Command {
	var query api.ListOptOutsQuery
	cmd := &cobra.Command{
		Use:   "list",
		Short: "List the opt-out list (admins)",
		Long: "Admins only. List the opt-outs, newest first, with what each one covers and the state of its " +
			"resolution: COVERS counts the addresses of an IP address, a range or the resolved addresses of a " +
			"domain (DNS only: the domain is only refused by DNS) and the announced prefixes of an AS number; " +
			"RESOLUTION is the last opt-out refresh of a domain or AS number. --kind keeps one kind (ip, cidr, " +
			"domain, asn); --search keeps the opt-outs whose value or note contains the text.",
		Example: `  scantor opt-outs list
  scantor opt-outs list --kind domain --search example`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if err := apiCheckLimit(query.Limit, 200); err != nil {
				return err
			}
			if err := optOutsCheckKind(query.Kind); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			page, err := client.ListOptOuts(cmd.Context(), query)
			if err != nil {
				return err
			}
			now := time.Now()
			err = app.Output().Print(page, func(w io.Writer) error {
				t := Table{Headers: []string{"ID", "KIND", "VALUE", "COVERS", "RESOLUTION", "CREATED"}}
				for _, o := range page.Items {
					t.Add(o.ID, o.Kind, o.Value, optOutsCovers(o), optOutsResolutionSummary(o.Resolution, now), apiTimeValue(o.CreatedAt))
				}
				return t.Write(w)
			})
			if err == nil {
				apiPrintMore(app, page.NextCursor, "--cursor")
			}
			return err
		},
	}
	cmd.Flags().StringVar(&query.Kind, "kind", "", "only opt-outs of this kind (ip, cidr, domain, asn)")
	cmd.Flags().StringVar(&query.Q, "search", "", "only opt-outs whose value or note contains this text")
	apiPageFlags(cmd, &query.PageQuery, 200)
	return cmd
}

// optOutsCheckKind validates --kind.
func optOutsCheckKind(kind string) error {
	switch kind {
	case "", api.OptOutKindIP, api.OptOutKindCIDR, api.OptOutKindDomain, api.OptOutKindASN:
		return nil
	}
	return UsageError(fmt.Errorf("--kind must be ip, cidr, domain or asn, not %q", apiTruncate(kind, 40)))
}

// optOutsCovers renders what an opt-out covers: "1 address", "256 addresses", "IPv6 range", "DNS only",
// "3 prefixes", or "-" before its resolution.
func optOutsCovers(o api.OptOut) string {
	switch o.Kind {
	case api.OptOutKindIP:
		if strings.Contains(o.Value, ":") {
			return "IPv6 address"
		}
		return "1 address"
	case api.OptOutKindCIDR:
		return optOutsRangeSize(o.Value)
	case api.OptOutKindDomain:
		if !o.BlockAddresses {
			return "DNS only"
		}
		if o.Resolution == nil || o.Resolution.Addresses == nil {
			return "-"
		}
		return countNoun(len(o.Resolution.Addresses), "address", "addresses")
	case api.OptOutKindASN:
		if o.Resolution == nil || o.Resolution.PrefixCount == nil {
			return "-"
		}
		return countNoun(*o.Resolution.PrefixCount, "prefix", "prefixes")
	}
	return "-"
}

// optOutsRangeSize renders the size of a CIDR range: its IPv4 address count, or "IPv6 range".
func optOutsRangeSize(cidr string) string {
	p, err := netip.ParsePrefix(cidr)
	switch {
	case err != nil:
		return "-"
	case !p.Addr().Is4():
		return "IPv6 range"
	}
	return countNoun(1<<(32-p.Bits()), "address", "addresses")
}

// optOutsResolutionSummary renders the resolution of an opt-out for tables: "-" (ip and cidr), "pending",
// "resolved 3h ago" or "failed: dnsTimeout".
func optOutsResolutionSummary(r *api.OptOutResolution, now time.Time) string {
	if r == nil {
		return "-"
	}
	text := optOutsResolutionState(r)
	if r.State == api.OptOutResolutionResolved && r.At != nil {
		text = strings.Replace(text, "resolved", "resolved "+HumanAge(r.At, now)+" ago", 1)
	}
	return text
}

// optOutsResolutionState renders the state of a resolution with its error and the cap that left it out of the
// compile: "resolved", "failed: dnsFailed", "resolved (excluded: tooManyAddresses)" or
// "failed: asnTimeout (excluded: tooManyPrefixes)" (a failed entry keeps its previous data, which a cap can exclude).
func optOutsResolutionState(r *api.OptOutResolution) string {
	text := r.State
	if errText := apiDeref(r.Error); errText != "" {
		if r.State == api.OptOutResolutionFailed {
			text = "failed: " + errText
		} else {
			text += " (" + errText + ")"
		}
	}
	if excluded := apiDeref(r.Excluded); excluded != "" {
		text += " (excluded: " + excluded + ")"
	}
	return text
}

func newOptOutsGetCommand(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "get <optOutId>",
		Short: "Show an opt-out (admins)",
		Long: "Admins only. Show an opt-out: its target, what it covers, the request it was approved from and the " +
			"last opt-out refresh of a domain or AS number with the resolved addresses (one per line) or the " +
			"announced prefixes (their number and the first 20). 'addresses changed' is the last time a refresh " +
			"changed them; a cname row shows a CNAME chain that leaves the domain. " + optOutsArgHelp,
		Example: "  scantor opt-outs get 0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := optOutsCheckID(args[0]); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			o, err := client.GetOptOut(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			return app.Output().Print(o, func(w io.Writer) error { return optOutsWrite(w, o) })
		},
	}
}

// optOutsMaxPrefixesShown bounds the prefixes of an asn opt-out a detail view lists.
const optOutsMaxPrefixesShown = 20

// optOutsWrite renders an opt-out for humans.
func optOutsWrite(w io.Writer, o *api.OptOut) error {
	var kv apiKV
	kv.add("opt-out", o.ID)
	kv.add("kind", o.Kind)
	kv.add("value", o.Value)
	kv.add("covers", optOutsCovers(*o))
	if o.Kind == api.OptOutKindDomain {
		kv.add("block addresses", apiYesNo(o.BlockAddresses))
	}
	kv.add("note", apiDeref(o.Note))
	kv.add("request", apiDeref(o.OptOutRequestID))
	kv.add("created", apiTimeBy(&o.CreatedAt, o.CreatedBy))
	kv.add("updated", apiTimeBy(&o.UpdatedAt, o.UpdatedBy))
	if r := o.Resolution; r != nil {
		kv.add("resolution", optOutsResolutionState(r))
		kv.add("last refresh", apiTime(r.At))
		if r.Addresses != nil {
			addresses := strings.Join(r.Addresses, "\n")
			if len(r.Addresses) == 0 {
				addresses = "none"
			}
			kv.add("addresses", addresses)
		}
		if r.IPv4Addresses != nil {
			kv.add("ipv4 addresses", fmt.Sprintf("%d", *r.IPv4Addresses))
		}
		if r.PrefixCount != nil {
			kv.add("prefixes", optOutsPrefixesText(*r.PrefixCount, r.Prefixes))
		}
		if o.Kind == api.OptOutKindDomain || o.Kind == api.OptOutKindASN {
			kv.add("addresses changed", apiTime(r.ChangedAt))
		}
		kv.add("cname", strings.Join(r.CNAME, " → "))
	}
	return kv.write(w)
}

// optOutsPrefixesText renders the prefix count of an asn opt-out and its first prefixes, one per line.
func optOutsPrefixesText(count int, prefixes []string) string {
	lines := []string{countNoun(count, "prefix", "prefixes")}
	shown := prefixes[:min(len(prefixes), optOutsMaxPrefixesShown)]
	lines = append(lines, shown...)
	if rest := len(prefixes) - len(shown); rest > 0 {
		lines = append(lines, fmt.Sprintf("… and %d more (-o json lists them all)", rest))
	}
	return strings.Join(lines, "\n")
}

// optOutsPrefixError puts the failed argument of a bulk command in front of its error message, keeping
// the API error (code, details, exit class).
func optOutsPrefixError(arg string, err error) error {
	if apiErr, ok := api.AsError(err); ok {
		withArg := *apiErr
		withArg.Message = arg + ": " + withArg.Message
		return &withArg
	}
	return fmt.Errorf("%s: %w", arg, err)
}

// optOutsConfirmHint names the coverage a 422 confirmationRequired refused and how to confirm it.
func optOutsConfirmHint(err error) error {
	apiErr, ok := api.AsError(err)
	if !ok || apiErr.Code != api.CodeConfirmationRequired {
		return err
	}
	hint := "re-run with --yes to confirm it"
	var details api.OptOutConfirmationDetails
	if apiErr.DecodeDetails(&details) == nil {
		if added := optOutsCoverageText(details); added != "" {
			hint = "it adds " + added + "; " + hint
		}
	}
	return apiWithHint(err, api.CodeConfirmationRequired, hint)
}

// optOutsCoverageText renders the coverage of a confirmation ("70000 IPv4 addresses, 1 AS number").
func optOutsCoverageText(d api.OptOutConfirmationDetails) string {
	var parts []string
	if d.IPv4Addresses > 0 {
		parts = append(parts, countNoun(int(d.IPv4Addresses), "IPv4 address", "IPv4 addresses"))
	}
	if d.IPv6Prefixes > 0 {
		parts = append(parts, countNoun(d.IPv6Prefixes, "IPv6 prefix shorter than /32", "IPv6 prefixes shorter than /32"))
	}
	if d.ASNs > 0 {
		parts = append(parts, countNoun(d.ASNs, "AS number", "AS numbers"))
	}
	return strings.Join(parts, ", ")
}

// optOutsExistsHint names the opt-out that holds a target already.
func optOutsExistsHint(err error) error {
	apiErr, ok := api.AsError(err)
	if !ok || apiErr.Code != api.CodeAlreadyExists {
		return err
	}
	var details struct {
		ID string `json:"id"`
	}
	if apiErr.DecodeDetails(&details) != nil || details.ID == "" {
		return err
	}
	return apiWithHint(err, api.CodeAlreadyExists, "it is opt-out "+details.ID)
}

// optOutsEach runs call for every argument; a failed argument prints its error and the others still run.
// It returns the exit class of the worst failure (ExitOK when none failed), or Interrupted() when the
// command was interrupted.
func optOutsEach(ctx context.Context, out *Output, args []string, call func(arg string) error) error {
	worst := ExitOK
	for _, arg := range args {
		err := call(arg)
		if err == nil {
			continue
		}
		if ctx.Err() != nil {
			return Interrupted()
		}
		out.PrintError(optOutsPrefixError(arg, err))
		worst = max(worst, ExitCode(err))
	}
	if worst != ExitOK {
		return SilentExit(worst)
	}
	return nil
}

func newOptOutsCreateCommand(app *App) *cobra.Command {
	var dnsOnly, yes bool
	var note string
	cmd := &cobra.Command{
		Use:   "create <target>...",
		Short: "Add targets to the opt-out list (admins)",
		Long: "Admins only. Add each target to the opt-out list, as written: the orchestrator parses and " +
			"canonicalizes it. The opt-out is enforced as soon as the nodes applied the next blocklist. " +
			optOutsTargetHelp + " --dns-only makes a domain DNS only (its addresses stay reachable). " +
			optOutsConfirmHelp + " A target that fails is reported on stderr and the others are still created; " +
			"the command then exits with 2 (or 3 for a platform error). " + optOutsEnforcementHelp,
		Example: `  scantor opt-outs create 198.51.100.0/24 192.0.2.10 --note "mail from the operator, 2026-10-21"
  scantor opt-outs create example.org --dns-only
  scantor opt-outs create AS64500 --yes`,
		Args: cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			body := api.CreateOptOut{Confirm: yes}
			if dnsOnly {
				blockAddresses := false
				body.BlockAddresses = &blockAddresses
			}
			if cmd.Flags().Changed("note") {
				if note == "" {
					return UsageError(errors.New("--note must not be empty"))
				}
				body.Note = &note
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			out := app.Output()
			created := []api.OptOut{}
			failed := optOutsEach(ctx, out, args, func(target string) error {
				body.Target = target
				o, err := client.CreateOptOut(ctx, body)
				if err != nil {
					return optOutsExistsHint(optOutsConfirmHint(err))
				}
				created = append(created, *o)
				return nil
			})
			if len(created) > 0 || out.JSON() {
				err := out.Print(api.List[api.OptOut]{Items: created}, func(w io.Writer) error {
					t := Table{Headers: []string{"ID", "KIND", "VALUE"}}
					for _, o := range created {
						t.Add(o.ID, o.Kind, o.Value)
					}
					return t.Write(w)
				})
				if err != nil {
					return err
				}
			}
			return failed
		},
	}
	f := cmd.Flags()
	f.BoolVar(&dnsOnly, "dns-only", false, "domains: only refuse them by DNS, do not block their addresses")
	f.StringVar(&note, "note", "", "note for the admins (why the targets were opted out)")
	f.BoolVar(&yes, "yes", false, "confirm targets that add broad coverage")
	return cmd
}

func newOptOutsUpdateCommand(app *App) *cobra.Command {
	var blockAddresses, dnsOnly, clearNote bool
	var note string
	cmd := &cobra.Command{
		Use:   "update <optOutId>",
		Short: "Change an opt-out (admins)",
		Long: "Admins only. Change an opt-out: --block-addresses also blocks the addresses a domain resolves to, " +
			"--dns-only only refuses it by DNS (domains only); --note sets the note and --clear-note removes it. " +
			"The target itself never changes: delete the opt-out and create another one. " + optOutsArgHelp,
		Example: `  scantor opt-outs update 0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d --dns-only
  scantor opt-outs update 0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d --note "CDN addresses, DNS only"`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := optOutsCheckID(args[0]); err != nil {
				return err
			}
			var body api.UpdateOptOut
			switch {
			case blockAddresses:
				body.BlockAddresses = &blockAddresses
			case dnsOnly:
				block := false
				body.BlockAddresses = &block
			}
			if cmd.Flags().Changed("note") {
				if note == "" {
					return UsageError(errors.New("--note must not be empty; use --clear-note to remove it"))
				}
				body.Note = &note
			}
			body.ClearNote = clearNote
			if body.Empty() {
				return UsageError(errors.New("nothing to change: give --block-addresses, --dns-only, --note or --clear-note"))
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			o, err := client.UpdateOptOut(cmd.Context(), args[0], body)
			if err != nil {
				return err
			}
			return app.Output().Print(o, func(w io.Writer) error { return optOutsWrite(w, o) })
		},
	}
	f := cmd.Flags()
	f.BoolVar(&blockAddresses, "block-addresses", false, "domains: also block the addresses the domain resolves to")
	f.BoolVar(&dnsOnly, "dns-only", false, "domains: only refuse the domain by DNS")
	f.StringVar(&note, "note", "", "new note")
	f.BoolVar(&clearNote, "clear-note", false, "remove the note")
	cmd.MarkFlagsMutuallyExclusive("block-addresses", "dns-only")
	cmd.MarkFlagsMutuallyExclusive("note", "clear-note")
	return cmd
}

func newOptOutsDeleteCommand(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "delete <optOutId>...",
		Short: "Remove opt-outs from the opt-out list (admins)",
		Long: "Admins only. Delete opt-outs: the nodes stop enforcing them with the next blocklist. The request an " +
			"opt-out was approved from stays as it is. An opt-out that fails is reported on stderr and the others " +
			"are still deleted. With -o json one document lists the deleted opt-outs ({\"items\": [{\"id\", " +
			"\"deleted\": true}]}). " + optOutsArgHelp,
		Example: "  scantor opt-outs delete 0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d",
		Args:    cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			for _, id := range args {
				if err := optOutsCheckID(id); err != nil {
					return err
				}
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			out := app.Output()
			// Like create, one JSON document whatever the number of ids, also when some fail.
			deleted := []apiDeleted{}
			failed := optOutsEach(ctx, out, args, func(id string) error {
				if err := client.DeleteOptOut(ctx, id); err != nil {
					return err
				}
				deleted = append(deleted, apiDeleted{ID: id, Deleted: true})
				if out.JSON() {
					return nil
				}
				return out.Print(nil, func(w io.Writer) error {
					_, err := fmt.Fprintf(w, "deleted opt-out %s\n", id)
					return err
				})
			})
			if out.JSON() {
				if err := out.PrintJSON(api.List[apiDeleted]{Items: deleted}); err != nil {
					return err
				}
			}
			return failed
		},
	}
}

func newOptOutsCheckCommand(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "check <target>",
		Short: "Check whether the opt-out list covers a target (admins)",
		Long: "Admins only. Check whether the blocklist covers a target and which opt-outs cover it: an IP address " +
			"is covered when the blocklist holds it, a CIDR range when it holds all of it, a domain when DNS refuses " +
			"it, an AS number when it is opted out itself. The target is written like an opt-out target.",
		Example: "  scantor opt-outs check 192.0.2.10\n  scantor opt-outs check www.example.org",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			check, err := client.CheckOptOut(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			return app.Output().Print(check, func(w io.Writer) error {
				verdict := "not covered"
				if check.Covered {
					verdict = "covered"
				}
				if _, err := fmt.Fprintf(w, "%s %s: %s (blocklist revision %d)\n", check.Target.Kind, check.Target.Value, verdict, check.BlocklistRevision); err != nil {
					return err
				}
				if len(check.Matches) == 0 {
					return nil
				}
				t := Table{Headers: []string{"ID", "KIND", "VALUE", "VIA"}}
				for _, m := range check.Matches {
					t.Add(m.OptOutID, m.Kind, m.Value, m.Via)
				}
				return t.Write(w)
			})
		},
	}
}

func newOptOutsBlocklistCommand(app *App) *cobra.Command {
	var prefixes bool
	cmd := &cobra.Command{
		Use:   "blocklist",
		Short: "Show the blocklist and its enforcement on the nodes (admins)",
		Long: "Admins only. Show the blocklist compiled from the opt-out list (its revision, the revision nodes must " +
			"enforce, the enforcement mode and the counts) and, per node, whether it enforces it: ENFORCING is the " +
			"node enforcing the required revision, CURRENT the node reporting the newest revision. In strict mode " +
			"(SCANTOR_OPT_OUT_ENFORCEMENT) placement and test runs wait for enforcing nodes. --prefixes also " +
			"prints the compiled prefixes and domains, one per line. " + optOutsEnforcementHelp,
		Example: "  scantor opt-outs blocklist\n  scantor opt-outs blocklist --prefixes",
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			b, err := client.GetOptOutBlocklist(cmd.Context(), prefixes)
			if err != nil {
				return err
			}
			return app.Output().Print(b, func(w io.Writer) error { return optOutsBlocklistWrite(w, b, prefixes) })
		},
	}
	cmd.Flags().BoolVar(&prefixes, "prefixes", false, "also print the compiled prefixes and domains")
	return cmd
}

// optOutsBlocklistWrite renders the blocklist, the enforcement table of the nodes and, with prefixes, the
// compiled lists.
func optOutsBlocklistWrite(w io.Writer, b *api.OptOutBlocklist, prefixes bool) error {
	var kv apiKV
	c := b.Counts
	kv.add("revision", fmt.Sprintf("%d", b.Revision))
	required := "none"
	if b.RequiredRevision != nil {
		required = fmt.Sprintf("%d", *b.RequiredRevision)
	}
	kv.add("required revision", required)
	enforcement := b.Enforcement
	if b.Gating {
		enforcement += " (placement waits for enforcing nodes)"
	}
	kv.add("enforcement", enforcement)
	kv.add("prefixes", fmt.Sprintf("%d IPv4, %d IPv6 (%s)", c.V4, c.V6, countNoun(int(c.IPv4Addresses), "IPv4 address", "IPv4 addresses")))
	kv.add("domains", fmt.Sprintf("%d", c.Domains))
	kv.add("opt-outs", fmt.Sprintf("%d", c.OptOuts))
	excluded := fmt.Sprintf("%d", c.Excluded)
	if c.Excluded > 0 {
		excluded += " (left out because of a cap; 'scantor opt-outs list' shows which cap)"
	}
	kv.add("excluded", excluded)
	kv.add("pending requests", fmt.Sprintf("%d", b.PendingRequests))
	kv.add("compiled", apiTime(b.CompiledAt))
	kv.add("refreshed", apiTime(b.RefreshedAt))
	if e := b.Error; e != nil {
		kv.add("error", fmt.Sprintf("%s: %s (%s)", e.Code, e.Message, apiTimeValue(e.At)))
	}
	if r := b.Refresh; r != nil {
		kv.add("refresh", fmt.Sprintf("job %s (%s)", r.ID, r.State))
	}
	if err := kv.write(w); err != nil {
		return err
	}
	if len(b.Nodes) > 0 {
		if _, err := fmt.Fprintln(w); err != nil {
			return err
		}
		t := Table{Headers: []string{"NODE", "STATE", "ENFORCING", "CURRENT", "REVISION", "IPV4", "IPV6", "DOMAINS", "ERROR"}}
		for _, n := range b.Nodes {
			t.Add(optOutsNodeRow(n)...)
		}
		if err := t.Write(w); err != nil {
			return err
		}
	}
	if !prefixes {
		return nil
	}
	var lists api.OptOutBlocklistPrefixes
	if b.Prefixes != nil {
		lists = *b.Prefixes
	}
	for _, section := range []struct {
		title   string
		entries []string
	}{{"IPv4 prefixes", lists.V4}, {"IPv6 prefixes", lists.V6}, {"Domains", lists.Domains}} {
		if err := optOutsWriteSection(w, section.title, section.entries); err != nil {
			return err
		}
	}
	return nil
}

// optOutsNodeRow renders one node of the blocklist's enforcement table.
func optOutsNodeRow(n api.OptOutBlocklistNode) []string {
	name := n.Name
	if n.State != api.NodeOnline {
		name += " (" + n.State + ")"
	}
	r := n.OptOut
	if r == nil {
		return []string{name, "-", apiYesNo(n.Enforcing), apiYesNo(n.Current), "-", "-", "-", "-", "not reported yet: just started, or older than opt-out enforcement (upgrade it)"}
	}
	revision := "-"
	if r.Revision != nil {
		revision = fmt.Sprintf("%d", *r.Revision)
	}
	errText := "-"
	if e := apiDeref(r.Error); e != "" {
		errText = e
		if r.State == api.OptOutApplied {
			errText = "stale: " + e
		}
	}
	return []string{name, r.State, apiYesNo(n.Enforcing), apiYesNo(n.Current), revision,
		fmt.Sprintf("%d", r.V4), fmt.Sprintf("%d", r.V6), fmt.Sprintf("%d", r.Domains), errText}
}

// optOutsWriteSection prints a titled list, one entry per line.
func optOutsWriteSection(w io.Writer, title string, entries []string) error {
	if _, err := fmt.Fprintf(w, "\n%s:\n", title); err != nil {
		return err
	}
	if len(entries) == 0 {
		_, err := fmt.Fprintln(w, "  none")
		return err
	}
	for _, e := range entries {
		if _, err := fmt.Fprintf(w, "  %s\n", e); err != nil {
			return err
		}
	}
	return nil
}

func newOptOutsRefreshCommand(app *App) *cobra.Command {
	var partial bool
	var wait apiWaitOptions
	cmd := &cobra.Command{
		Use:   "refresh",
		Short: "Run the opt-out refresh now (admins)",
		Long: "Admins only. Start the opt-out refresh: it resolves every domain and expands every AS number of the " +
			"opt-out list, then compiles the blocklist the nodes enforce. It runs once a day and after every change " +
			"on its own; a refresh that is running already is returned as it is. --partial resolves only the " +
			"opt-outs that were never resolved or failed more than an hour ago.",
		Example: "  scantor opt-outs refresh --wait",
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if err := wait.validate(); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			ref, err := client.RefreshOptOuts(ctx, !partial)
			if err != nil {
				return err
			}
			return apiPrintJobRef(ctx, app, client, *ref, wait, "refreshing the opt-out list")
		},
	}
	cmd.Flags().BoolVar(&partial, "partial", false, "resolve only the opt-outs not resolved yet")
	apiWaitFlags(cmd, &wait, "the refresh has finished")
	return cmd
}
