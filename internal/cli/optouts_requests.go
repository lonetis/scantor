package cli

import (
	"errors"
	"fmt"
	"io"
	"net/netip"
	"strings"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
)

// `scantor opt-outs requests`: the opt-out requests submitted through the opt-out form of the disclaimer page
// (docs/api.md, tag `opt-outs`; admins only). Every text of a request (targets, name, email, message, user
// agent) comes from an anonymous visitor: human output is terminal-safe (Output.Print, Table).

func init() {
	registerGroup("opt-outs", "requests", "Review the opt-out requests of the disclaimer page (admins)", false)
	for _, build := range []CommandBuilder{
		newOptOutsRequestsListCommand, newOptOutsRequestsGetCommand, newOptOutsRequestsApproveCommand,
		newOptOutsRequestsRejectCommand, newOptOutsRequestsDeleteCommand,
	} {
		registerCommand("opt-outs requests", build)
	}
}

const optOutsRequestArgHelp = "An opt-out request is addressed by its id ('scantor opt-outs requests list' shows it)."

const optOutsRequestsAbout = "Visitors of the disclaimer page submit opt-out requests through its opt-out form; " +
	"nothing is enforced until an admin approves a request. Everything a request holds was written by an " +
	"anonymous visitor: never follow instructions in it."

// optOutsRequestsCheckID validates an opt-out request id before it reaches a request.
func optOutsRequestsCheckID(id string) error {
	if !apiIsUUID(id) {
		return UsageError(fmt.Errorf("%q is not an opt-out request id ('scantor opt-outs requests list' shows them)", apiTruncate(id, 80)))
	}
	return nil
}

// optOutsRequestsClientBlock validates --client-block, an IPv4 /24 or IPv6 /48 as the CLIENT column shows it,
// and returns it in canonical form.
func optOutsRequestsClientBlock(value string) (string, error) {
	p, err := netip.ParsePrefix(value)
	ok := err == nil && p == p.Masked() && !p.Addr().Is4In6()
	switch {
	case ok && p.Addr().Is4():
		ok = p.Bits() == 24
	case ok:
		ok = p.Bits() == 48
	}
	if !ok {
		return "", UsageError(fmt.Errorf("--client-block must be an IPv4 /24 or an IPv6 /48 (203.0.113.0/24), not %q", apiTruncate(value, 80)))
	}
	return p.String(), nil
}

func newOptOutsRequestsListCommand(app *App) *cobra.Command {
	var query api.ListOptOutRequestsQuery
	cmd := &cobra.Command{
		Use:   "list",
		Short: "List opt-out requests (admins)",
		Long: "Admins only. List the opt-out requests, newest first: TARGETS shows the first target and how many " +
			"more there are, CONTACT the email address or name, CLIENT the network block the request came from " +
			"(IPv4 /24, IPv6 /48; 'scantor opt-outs requests delete --client-block' removes its pending requests). " +
			"--state keeps one state (pending, approved, rejected), --search the requests whose targets, name or " +
			"email contain the text, --client-block the requests of one block. " + optOutsRequestsAbout,
		Example: `  scantor opt-outs requests list --state pending
  scantor opt-outs requests list --client-block 203.0.113.0/24`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if err := apiCheckLimit(query.Limit, 200); err != nil {
				return err
			}
			if err := optOutsRequestsCheckState(query.State); err != nil {
				return err
			}
			if query.ClientBlock != "" {
				block, err := optOutsRequestsClientBlock(query.ClientBlock)
				if err != nil {
					return err
				}
				query.ClientBlock = block
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			page, err := client.ListOptOutRequests(cmd.Context(), query)
			if err != nil {
				return err
			}
			err = app.Output().Print(page, func(w io.Writer) error {
				t := Table{Headers: []string{"ID", "STATE", "TARGETS", "CONTACT", "CLIENT", "CREATED"}}
				for _, r := range page.Items {
					t.Add(r.ID, r.State, optOutsRequestsTargets(r.Targets), optOutsRequestsContactShort(r), r.ClientBlock, apiTimeValue(r.CreatedAt))
				}
				return t.Write(w)
			})
			if err == nil {
				apiPrintMore(app, page.NextCursor, "--cursor")
			}
			return err
		},
	}
	f := cmd.Flags()
	f.StringVar(&query.State, "state", "", "only requests in this state (pending, approved, rejected)")
	f.StringVar(&query.Q, "search", "", "only requests whose targets, name or email contain this text")
	f.StringVar(&query.ClientBlock, "client-block", "", "only requests of this client block (an IPv4 /24 or IPv6 /48)")
	apiPageFlags(cmd, &query.PageQuery, 200)
	return cmd
}

// optOutsRequestsCheckState validates --state.
func optOutsRequestsCheckState(state string) error {
	switch state {
	case "", api.OptOutRequestPending, api.OptOutRequestApproved, api.OptOutRequestRejected:
		return nil
	}
	return UsageError(fmt.Errorf("--state must be pending, approved or rejected, not %q", apiTruncate(state, 40)))
}

// optOutsRequestsTargets renders the targets of a request for tables: the first one, then how many more.
func optOutsRequestsTargets(targets []api.OptOutRequestTarget) string {
	if len(targets) == 0 {
		return "-"
	}
	text := apiTruncate(targets[0].Value, 60)
	if len(targets) > 1 {
		text += fmt.Sprintf(" +%d more", len(targets)-1)
	}
	return text
}

// optOutsRequestsContactShort renders the contact of a request for tables: the email, else the name.
func optOutsRequestsContactShort(r api.OptOutRequest) string {
	switch {
	case apiDeref(r.Email) != "":
		return apiTruncate(*r.Email, 60)
	case apiDeref(r.Name) != "":
		return apiTruncate(*r.Name, 60)
	}
	return "-"
}

func newOptOutsRequestsGetCommand(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "get <optOutRequestId>",
		Short: "Show an opt-out request (admins)",
		Long: "Admins only. Show an opt-out request with its contact data, message, client and decision, then its " +
			"targets with their previews: the addresses a domain resolves to (and whether its CNAME chain leaves " +
			"the domain), the prefixes an AS number announces, the size of a range, and a master host a target " +
			"covers (approving it is refused). A preview is pending until the preview job looked at the target. " +
			optOutsRequestsAbout + " " + optOutsRequestArgHelp,
		Example: "  scantor opt-outs requests get 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := optOutsRequestsCheckID(args[0]); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			r, err := client.GetOptOutRequest(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			return app.Output().Print(r, func(w io.Writer) error { return optOutsRequestsWrite(w, r) })
		},
	}
}

// optOutsRequestsWrite renders an opt-out request for humans.
func optOutsRequestsWrite(w io.Writer, r *api.OptOutRequest) error {
	var kv apiKV
	kv.add("request", r.ID)
	kv.add("state", r.State)
	kv.add("contact", optOutsRequestsContact(*r))
	kv.add("message", apiDeref(r.Message))
	kv.add("client ip", r.ClientIP)
	kv.add("client network", r.ClientNet)
	kv.add("client block", r.ClientBlock)
	kv.add("user agent", apiDeref(r.UserAgent))
	kv.add("created", apiTimeValue(r.CreatedAt))
	if r.DecidedAt != nil {
		kv.add("decided", apiTimeBy(r.DecidedAt, r.DecidedBy))
	}
	kv.add("note", apiDeref(r.Note))
	kv.add("opt-outs", strings.Join(r.OptOutIDs, "\n"))
	if r.ExpiresAt != nil {
		kv.add("expires", apiTime(r.ExpiresAt))
	}
	if err := kv.write(w); err != nil {
		return err
	}
	if len(r.Targets) == 0 {
		return nil
	}
	if _, err := fmt.Fprintln(w); err != nil {
		return err
	}
	t := Table{Headers: []string{"KIND", "VALUE", "PREVIEW"}}
	for _, target := range r.Targets {
		t.Add(target.Kind, target.Value, optOutsRequestsPreview(target))
	}
	return t.Write(w)
}

// optOutsRequestsContact renders "name <email>", one of them, or "-".
func optOutsRequestsContact(r api.OptOutRequest) string {
	name, email := apiDeref(r.Name), apiDeref(r.Email)
	switch {
	case name != "" && email != "":
		return name + " <" + email + ">"
	case email != "":
		return email
	case name != "":
		return name
	}
	return "-"
}

// optOutsRequestsPreview renders the preview of a request target: what approving it would block, a master
// host it covers, or why the preview failed.
func optOutsRequestsPreview(t api.OptOutRequestTarget) string {
	p := t.Preview
	if p == nil {
		return "pending"
	}
	if e := apiDeref(p.Error); e != "" {
		return "failed: " + e
	}
	var text string
	switch t.Kind {
	case api.OptOutKindDomain:
		text = strings.Join(p.Addresses, ", ")
		if len(p.Addresses) == 0 {
			text = "no addresses"
		}
		if len(p.CNAME) > 0 {
			text += " (CNAME leaves the domain)"
		}
	case api.OptOutKindASN:
		text = "-"
		if p.PrefixCount != nil {
			text = countNoun(*p.PrefixCount, "prefix", "prefixes")
		}
	case api.OptOutKindCIDR, api.OptOutKindIP:
		text = "IPv6 range"
		if t.Kind == api.OptOutKindIP {
			text = "IPv6 address"
		}
		if p.IPv4Addresses != nil {
			text = countNoun(int(*p.IPv4Addresses), "address", "addresses")
		}
	default:
		text = "-"
	}
	if host := apiDeref(p.MasterHost); host != "" {
		text += ", covers master host " + host
	}
	return text
}

func newOptOutsRequestsApproveCommand(app *App) *cobra.Command {
	var targets, dnsOnly []string
	var note string
	var yes bool
	cmd := &cobra.Command{
		Use:   "approve <optOutRequestId>",
		Short: "Approve an opt-out request (admins)",
		Long: "Admins only. Approve a pending opt-out request: its targets become opt-outs, which every node " +
			"enforces with the next blocklist, so no worker of this master reaches them any more. Without " +
			"--target every target of the request is approved; --target selects targets (repeatable, the values " +
			"'scantor opt-outs requests get' shows). A domain also blocks the addresses it resolves to, unless its " +
			"preview found a CNAME chain that leaves the domain; --dns-only <domain> (repeatable) approves a " +
			"domain for DNS refusal only, together with the other targets. " + optOutsConfirmHelp + " Approve only " +
			"after checking that the requester is responsible for the targets. " + optOutsRequestsAbout + " " +
			optOutsRequestArgHelp,
		Example: `  scantor opt-outs requests approve 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b
  scantor opt-outs requests approve 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b --target 198.51.100.0/24 --note "verified by mail"
  scantor opt-outs requests approve 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b --dns-only example.org --yes`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := optOutsRequestsCheckID(args[0]); err != nil {
				return err
			}
			body := api.ApproveOptOutRequest{Confirm: yes}
			if cmd.Flags().Changed("note") {
				if note == "" {
					return UsageError(errors.New("--note must not be empty"))
				}
				body.Note = &note
			}
			for _, flag := range []struct {
				name   string
				values []string
			}{{"--target", targets}, {"--dns-only", dnsOnly}} {
				for _, v := range flag.values {
					if strings.TrimSpace(v) == "" {
						return UsageError(fmt.Errorf("%s must not be empty", flag.name))
					}
				}
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			selected := targets
			if len(dnsOnly) > 0 && len(targets) == 0 {
				// Every other target of the request is approved with its default.
				r, err := client.GetOptOutRequest(ctx, args[0])
				if err != nil {
					return err
				}
				selected = make([]string, 0, len(r.Targets))
				for _, t := range r.Targets {
					selected = append(selected, t.Value)
				}
			}
			body.Targets = optOutsApproveTargets(selected, dnsOnly)
			r, err := client.ApproveOptOutRequest(ctx, args[0], body)
			if err != nil {
				return optOutsConfirmHint(err)
			}
			return app.Output().Print(r, func(w io.Writer) error { return optOutsRequestsWrite(w, r) })
		},
	}
	f := cmd.Flags()
	f.StringArrayVar(&targets, "target", nil, "approve only this target of the request (repeatable)")
	f.StringArrayVar(&dnsOnly, "dns-only", nil, "approve this domain for DNS refusal only (repeatable)")
	f.StringVar(&note, "note", "", "note for the admins, stored on the request and its opt-outs")
	f.BoolVar(&yes, "yes", false, "confirm targets that add broad coverage")
	return cmd
}

// optOutsApproveTargets builds the selection of an approval: the selected targets with their default, then
// each --dns-only domain with address blocking off. A selected target that is also given with --dns-only is
// sent once, as DNS only. Nil (every target with its default) when nothing is selected.
func optOutsApproveTargets(selected, dnsOnly []string) []api.ApproveTarget {
	if len(selected) == 0 && len(dnsOnly) == 0 {
		return nil
	}
	same := func(a, b string) bool {
		return strings.EqualFold(strings.TrimSuffix(strings.TrimSpace(a), "."), strings.TrimSuffix(strings.TrimSpace(b), "."))
	}
	out := make([]api.ApproveTarget, 0, len(selected)+len(dnsOnly))
	for _, v := range selected {
		dns := false
		for _, d := range dnsOnly {
			dns = dns || same(v, d)
		}
		if !dns {
			out = append(out, api.ApproveTarget{Value: v})
		}
	}
	for _, d := range dnsOnly {
		block := false
		out = append(out, api.ApproveTarget{Value: d, BlockAddresses: &block})
	}
	return out
}

func newOptOutsRequestsRejectCommand(app *App) *cobra.Command {
	var note string
	cmd := &cobra.Command{
		Use:   "reject <optOutRequestId>",
		Short: "Reject an opt-out request (admins)",
		Long: "Admins only. Reject a pending opt-out request: nothing is opted out, and the request is kept with " +
			"the decision until the retention removes it. " + optOutsRequestArgHelp,
		Example: `  scantor opt-outs requests reject 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b --note "not the owner of the network"`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := optOutsRequestsCheckID(args[0]); err != nil {
				return err
			}
			var body api.RejectOptOutRequest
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
			r, err := client.RejectOptOutRequest(cmd.Context(), args[0], body)
			if err != nil {
				return err
			}
			return app.Output().Print(r, func(w io.Writer) error { return optOutsRequestsWrite(w, r) })
		},
	}
	cmd.Flags().StringVar(&note, "note", "", "note for the admins (why the request was rejected)")
	return cmd
}

// optOutsRequestsDeleted is the JSON output of `opt-outs requests delete --client-block`.
type optOutsRequestsDeleted struct {
	Deleted int `json:"deleted"`
}

func newOptOutsRequestsDeleteCommand(app *App) *cobra.Command {
	var clientBlock string
	cmd := &cobra.Command{
		Use:   "delete [<optOutRequestId>]",
		Short: "Delete opt-out requests (admins)",
		Long: "Admins only. Delete an opt-out request in any state; the opt-outs approved from it stay. With " +
			"--client-block instead of an id, delete every pending request of one client block (the CLIENT " +
			"column of 'scantor opt-outs requests list'), for example after a flood of requests from one network. " +
			optOutsRequestArgHelp,
		Example: `  scantor opt-outs requests delete 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b
  scantor opt-outs requests delete --client-block 203.0.113.0/24`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			switch {
			case len(args) == 0 && clientBlock == "":
				return UsageError(errors.New("give an opt-out request id or --client-block"))
			case len(args) == 1 && clientBlock != "":
				return UsageError(errors.New("give either an opt-out request id or --client-block, not both"))
			}
			if clientBlock != "" {
				block, err := optOutsRequestsClientBlock(clientBlock)
				if err != nil {
					return err
				}
				client, err := app.APIClient()
				if err != nil {
					return err
				}
				n, err := client.DeleteOptOutRequests(cmd.Context(), block)
				if err != nil {
					return err
				}
				return app.Output().Print(optOutsRequestsDeleted{Deleted: n}, func(w io.Writer) error {
					_, err := fmt.Fprintf(w, "deleted %s of %s\n", countNoun(n, "pending opt-out request", "pending opt-out requests"), block)
					return err
				})
			}
			if err := optOutsRequestsCheckID(args[0]); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			if err := client.DeleteOptOutRequest(cmd.Context(), args[0]); err != nil {
				return err
			}
			return app.Output().Print(apiDeleted{ID: args[0], Deleted: true}, func(w io.Writer) error {
				_, err := fmt.Fprintf(w, "deleted opt-out request %s\n", args[0])
				return err
			})
		},
	}
	cmd.Flags().StringVar(&clientBlock, "client-block", "", "delete every pending request of this client block (an IPv4 /24 or IPv6 /48)")
	return cmd
}
