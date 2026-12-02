package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
)

// `scantor groups`: user groups that share a space (docs/api.md, tag `groups`). Every user lists and reads
// the groups they are a member of; admins create, change and delete groups and manage their members.
// Identifiers carry a groups prefix: registerGroup and the registry's groups are cobra command groups,
// which are unrelated.

func init() {
	registerGroup("", "groups", "List your groups; admins manage groups and their members", false)
	registerGroup("groups", "members", "Add and remove the members of a group (admins)", false)
	registerCommand("groups", newGroupsListCommand)
	registerCommand("groups", newGroupsGetCommand)
	registerCommand("groups", newGroupsCreateCommand)
	registerCommand("groups", newGroupsUpdateCommand)
	registerCommand("groups", newGroupsDeleteCommand)
	registerCommand("groups members", newGroupsMembersAddCommand)
	registerCommand("groups members", newGroupsMembersRemoveCommand)
}

const groupsArgHelp = "A group is addressed by its name or its id."

const groupsAbout = "A group is a set of users that share a space: its members see and use its tasks, scripts, scans, " +
	"uploads and git credentials, all with the same rights. A group's task or script is addressed as <group>/<name> " +
	"(team-a/echo, and team-a/echo@3 for a revision); a bare name always means your personal space."

// groupsUserHelp explains the <user> arguments of the admin commands.
const groupsUserHelp = "A user is given by id or by email address."

func newGroupsListCommand(app *App) *cobra.Command {
	var query api.ListGroupsQuery
	cmd := &cobra.Command{
		Use:   "list",
		Short: "List groups",
		Long: "List the groups you are a member of, newest first; admins see every group, also those being deleted, " +
			"and may keep the groups of one member with --user. " + groupsAbout,
		Example: "  scantor groups list\n  scantor groups list --search team -o json",
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if err := apiCheckLimit(query.Limit, 200); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			page, err := client.ListGroups(cmd.Context(), query)
			if err != nil {
				return err
			}
			err = app.Output().Print(page, func(w io.Writer) error {
				t := Table{Headers: []string{"NAME", "MEMBERS", "DESCRIPTION", "CREATED", "ID"}}
				for _, g := range page.Items {
					name := g.Name
					if g.Deleting {
						name += " (deleting)"
					}
					description := apiTruncate(apiDeref(g.Description), 50)
					if description == "" {
						description = "-"
					}
					t.Add(name, fmt.Sprintf("%d", g.MemberCount), description, apiTimeValue(g.CreatedAt), g.ID)
				}
				return t.Write(w)
			})
			if err == nil {
				apiPrintMore(app, page.NextCursor, "--cursor")
			}
			return err
		},
	}
	cmd.Flags().StringVar(&query.Q, "search", "", "only groups whose name starts with this text")
	cmd.Flags().StringVar(&query.UserID, "user", "", "only groups with this member (a user id; admins)")
	apiPageFlags(cmd, &query.PageQuery, 200)
	return cmd
}

func newGroupsGetCommand(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "get <group>",
		Short: "Show a group",
		Long: "Show a group you are a member of (admins: any group): its members, whether its space may run " +
			"privileged revisions, and its cap on active workers. Admins also see the members' email addresses and " +
			"how many tasks, scripts, scans, uploads and credentials the group's space holds. A group you are not a " +
			"member of is notFound. " + groupsArgHelp,
		Example: "  scantor groups get team-a",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := apiCheckGroupRef("group", args[0]); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			group, err := client.GetGroup(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			return app.Output().Print(group, func(w io.Writer) error { return groupsWrite(w, group) })
		},
	}
}

// groupsWrite renders a group for humans.
func groupsWrite(w io.Writer, g *api.Group) error {
	var kv apiKV
	kv.add("group", g.Name)
	kv.add("id", g.ID)
	kv.add("description", apiDeref(g.Description))
	if g.Deleting {
		kv.add("state", "being deleted")
	}
	kv.add("members", fmt.Sprintf("%d", g.MemberCount))
	kv.add("privileged", apiYesNo(g.CanRunPrivileged))
	kv.add("max workers", apiUserWorkerCap(g.MaxWorkers))
	if u := g.Usage; u != nil {
		kv.add("usage", groupsUsageText(*u))
	}
	kv.add("created", apiTimeValue(g.CreatedAt))
	if err := kv.write(w); err != nil {
		return err
	}
	if len(g.Members) == 0 {
		return nil
	}
	if _, err := fmt.Fprintln(w, "members:"); err != nil {
		return err
	}
	t := Table{Headers: []string{"  NAME", "EMAIL", "ID"}}
	for _, m := range g.Members {
		email := m.Email
		if email == "" {
			email = "-"
		}
		t.Add("  "+m.Name, email, m.ID)
	}
	return t.Write(w)
}

// groupsUsageText renders the documents of a group space ("2 tasks, 1 scan, 0 uploads, …").
func groupsUsageText(u api.GroupUsage) string {
	return strings.Join([]string{
		countNoun(u.Tasks, "task", "tasks"),
		countNoun(u.Scripts, "script", "scripts"),
		countNoun(u.Scans, "scan", "scans"),
		countNoun(u.Uploads, "upload", "uploads"),
		countNoun(u.Credentials, "credential", "credentials"),
	}, ", ")
}

// groupsResolveUser returns the id of a user given by id or email address. An email is matched exactly
// (case-insensitively) among the users listUsers finds for it (admins only).
func groupsResolveUser(ctx context.Context, client *api.Client, ref string) (string, error) {
	if apiIsUUID(ref) {
		return strings.ToLower(ref), nil
	}
	if !strings.Contains(ref, "@") || len(ref) > 254 {
		return "", UsageError(fmt.Errorf("%q is neither a user id nor an email address", apiTruncate(ref, 80)))
	}
	query := api.ListUsersQuery{PageQuery: api.PageQuery{Limit: 200}, Q: ref}
	for {
		page, err := client.ListUsers(ctx, query)
		if err != nil {
			return "", err
		}
		for _, u := range page.Items {
			if strings.EqualFold(u.Email, ref) {
				return u.ID, nil
			}
		}
		if page.NextCursor == nil || *page.NextCursor == "" {
			return "", ValidationError(fmt.Errorf("no user has the email address %s", ref))
		}
		query.Cursor = *page.NextCursor
	}
}

// groupsResolveUsers resolves user arguments to ids, keeping their order and dropping duplicates.
func groupsResolveUsers(ctx context.Context, client *api.Client, refs []string) ([]string, error) {
	ids := make([]string, 0, len(refs))
	for _, ref := range refs {
		id, err := groupsResolveUser(ctx, client, ref)
		if err != nil {
			return nil, interruptedOr(ctx, err)
		}
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func newGroupsCreateCommand(app *App) *cobra.Command {
	var body api.CreateGroup
	var members []string
	var maxWorkers int
	cmd := &cobra.Command{
		Use:   "create <name>",
		Short: "Create a group (admins)",
		Long: "Create a group. Admins only. The name follows the task-name rules (lowercase letters, digits and " +
			"hyphens) and never changes: it is the <group> of the qualified names <group>/<name> and the folder of " +
			"the group's workspace in the editor. --member adds members (repeatable); --privileged lets the group's " +
			"space run privileged revisions; --max-workers caps the active workers of the group's scans (0 = " +
			"unlimited; default: the deployment's per-user default). " + groupsUserHelp + " " + groupsAbout,
		Example: `  scantor groups create team-a --description "Team A" --member ada@example.org --member grace@example.org
  scantor groups create lab --max-workers 20 --privileged`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !apiNamePattern.MatchString(args[0]) || apiIsUUID(args[0]) {
				return UsageError(fmt.Errorf("invalid group name %q: use 1–64 lowercase letters, digits or hyphens, starting and ending with a letter or digit", apiTruncate(args[0], 80)))
			}
			if cmd.Flags().Changed("max-workers") {
				if maxWorkers < 0 {
					return UsageError(errors.New("--max-workers must not be negative (0 = unlimited)"))
				}
				body.MaxWorkers = &maxWorkers
			}
			body.Name = args[0]
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			if body.MemberIDs, err = groupsResolveUsers(ctx, client, members); err != nil {
				return err
			}
			group, err := client.CreateGroup(ctx, body)
			if err != nil {
				return err
			}
			return app.Output().Print(group, func(w io.Writer) error {
				_, err := fmt.Fprintf(w, "created group %s (id %s, %s)\n", group.Name, group.ID, countNoun(group.MemberCount, "member", "members"))
				return err
			})
		},
	}
	f := cmd.Flags()
	f.StringVar(&body.Description, "description", "", "short description")
	f.StringArrayVar(&members, "member", nil, "add this user (id or email; repeatable)")
	f.BoolVar(&body.CanRunPrivileged, "privileged", false, "let the group's space run privileged revisions")
	f.IntVar(&maxWorkers, "max-workers", 0, "cap on the active workers of the group's scans (0 = unlimited; default: the deployment default)")
	return cmd
}

func newGroupsUpdateCommand(app *App) *cobra.Command {
	var description string
	var clearDescription, privileged bool
	var maxWorkers int
	cmd := &cobra.Command{
		Use:   "update <group>",
		Short: "Change a group (admins)",
		Long: "Change the description of a group, whether its space may run privileged revisions (--privileged or " +
			"--privileged=false) and the cap on its active workers (--max-workers, 0 = unlimited). Admins only; the " +
			"name of a group never changes. " + groupsArgHelp,
		Example: `  scantor groups update team-a --description "Team A of the lab"
  scantor groups update team-a --privileged=false --max-workers 10`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := apiCheckGroupRef("group", args[0]); err != nil {
				return err
			}
			var body api.UpdateGroup
			f := cmd.Flags()
			if f.Changed("description") {
				if description == "" {
					return UsageError(errors.New("--description must not be empty; use --clear-description to remove it"))
				}
				body.Description = &description
			}
			body.ClearDescription = clearDescription
			if f.Changed("privileged") {
				body.CanRunPrivileged = &privileged
			}
			if f.Changed("max-workers") {
				if maxWorkers < 0 {
					return UsageError(errors.New("--max-workers must not be negative (0 = unlimited)"))
				}
				body.MaxWorkers = &maxWorkers
			}
			if body.Empty() {
				return UsageError(errors.New("nothing to change: give --description, --clear-description, --privileged or --max-workers"))
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			group, err := client.UpdateGroup(cmd.Context(), args[0], body)
			if err != nil {
				return err
			}
			return app.Output().Print(group, func(w io.Writer) error { return groupsWrite(w, group) })
		},
	}
	f := cmd.Flags()
	f.StringVar(&description, "description", "", "new description")
	f.BoolVar(&clearDescription, "clear-description", false, "remove the description")
	f.BoolVar(&privileged, "privileged", false, "let the group's space run privileged revisions (--privileged=false forbids it)")
	f.IntVar(&maxWorkers, "max-workers", 0, "cap on the active workers of the group's scans (0 = unlimited)")
	cmd.MarkFlagsMutuallyExclusive("description", "clear-description")
	return cmd
}

func newGroupsDeleteCommand(app *App) *cobra.Command {
	var wait apiWaitOptions
	cmd := &cobra.Command{
		Use:   "delete <group>",
		Short: "Delete an empty group (admins)",
		Long: "Delete a group whose space holds nothing any more. Admins only. While the group still has tasks, " +
			"scripts, scans (until they are deleted), uploads or credentials the command fails with groupInUse and " +
			"names how many; move them out ('scantor tasks move … --personal', …) or delete them first. Otherwise " +
			"the group disappears at once and a background job stops the members' editors and removes the group's " +
			"workspace. " + groupsArgHelp,
		Example: "  scantor groups delete team-a --wait",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := wait.validate(); err != nil {
				return err
			}
			if err := apiCheckGroupRef("group", args[0]); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			ref, err := client.DeleteGroup(ctx, args[0])
			if err != nil {
				return groupsInUseHint(err)
			}
			return apiPrintJobRef(ctx, app, client, *ref, wait, "deleting group "+args[0])
		},
	}
	apiWaitFlags(cmd, &wait, "the deletion has finished")
	return cmd
}

// groupsInUseHint appends what a group still holds to a groupInUse error.
func groupsInUseHint(err error) error {
	apiErr, ok := api.AsError(err)
	if !ok || apiErr.Code != api.CodeGroupInUse {
		return err
	}
	var usage api.GroupInUseDetails
	if apiErr.DecodeDetails(&usage) != nil || usage.Total() == 0 {
		return apiWithHint(err, api.CodeGroupInUse, "move or delete its resources first")
	}
	return apiWithHint(err, api.CodeGroupInUse, "it still holds "+groupsUsageText(usage)+"; move or delete them first")
}

func newGroupsMembersAddCommand(app *App) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "add <group> <user>...",
		Short: "Add members to a group (admins)",
		Long: "Add users to a group; a user who is a member already stays one. Admins only. A new member can use the " +
			"group's space with the next request; a running editor shows the group's folder after a restart. " +
			groupsUserHelp + " " + groupsArgHelp,
		Example: "  scantor groups members add team-a ada@example.org 0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
		Args:    cobra.MinimumNArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := apiCheckGroupRef("group", args[0]); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			ids, err := groupsResolveUsers(ctx, client, args[1:])
			if err != nil {
				return err
			}
			var group *api.Group
			for _, id := range ids {
				if group, err = client.AddGroupMember(ctx, args[0], id); err != nil {
					return interruptedOr(ctx, err)
				}
			}
			return app.Output().Print(group, func(w io.Writer) error {
				_, err := fmt.Fprintf(w, "added %s to group %s (%s)\n", countNoun(len(ids), "user", "users"), group.Name, countNoun(group.MemberCount, "member", "members"))
				return err
			})
		},
	}
	return cmd
}

// groupsMembersRemoved is the JSON output of `groups members remove`.
type groupsMembersRemoved struct {
	Group   string   `json:"group"`
	Removed []string `json:"removed"`
}

func newGroupsMembersRemoveCommand(app *App) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "remove <group> <user>...",
		Short: "Remove members from a group (admins)",
		Long: "Remove users from a group; removing a user who is no member is no error. Admins only. A removed " +
			"member loses access to the group's space with the next request, and a running editor of theirs that " +
			"shows the group's folder stops. What they created in the group stays with the group. " + groupsUserHelp +
			" " + groupsArgHelp,
		Example: "  scantor groups members remove team-a ada@example.org",
		Args:    cobra.MinimumNArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := apiCheckGroupRef("group", args[0]); err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			ids, err := groupsResolveUsers(ctx, client, args[1:])
			if err != nil {
				return err
			}
			for _, id := range ids {
				if err := client.RemoveGroupMember(ctx, args[0], id); err != nil {
					return interruptedOr(ctx, err)
				}
			}
			res := groupsMembersRemoved{Group: args[0], Removed: ids}
			return app.Output().Print(res, func(w io.Writer) error {
				_, err := fmt.Fprintf(w, "removed %s from group %s\n", countNoun(len(ids), "user", "users"), args[0])
				return err
			})
		},
	}
	return cmd
}
