package cli

import (
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
)

// Git credentials: HTTPS tokens for importing and pulling tasks from private repositories (docs/api.md
// §4.5). Like every resource they live in a space; a task's credential must belong to the task's space.

func init() {
	registerGroup("", "credentials", "Manage git credentials for private repositories", false)
	registerCommand("credentials", newCredentialsListCommand)
	registerCommand("credentials", newCredentialsCreateCommand)
	registerCommand("credentials", newCredentialsDeleteCommand)
	registerCommand("credentials", newCredentialsMoveCommand)
}

const credentialsArgHelp = "A credential is addressed by its id ('scantor credentials list' shows it)." //nolint:gosec // help text, not a credential

func newCredentialsListCommand(app *App) *cobra.Command {
	var group string
	cmd := &cobra.Command{
		Use:   "list",
		Short: "List git credentials",
		Long: "List the git credentials of one space, sorted by name: your personal space, or with --group the space " +
			"of one of your groups (admins: any group). Tokens are never shown, only their last 4 characters.",
		Example: "  scantor credentials list\n  scantor credentials list --group team-a",
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if group != "" {
				if err := apiCheckGroupRef("--group", group); err != nil {
					return err
				}
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			items, err := client.ListCredentials(cmd.Context(), group)
			if err != nil {
				return err
			}
			return app.Output().Print(api.List[api.GitCredential]{Items: items}, func(w io.Writer) error {
				t := Table{Headers: []string{"ID", "NAME", "HOST", "USERNAME", "TOKEN", "LAST USED"}}
				for _, c := range items {
					t.Add(c.ID, c.Name, c.Host, c.Username, "…"+c.Last4, apiTime(c.LastUsedAt))
				}
				return t.Write(w)
			})
		},
	}
	cmd.Flags().StringVar(&group, "group", "", "list the credentials of this group (id or name) instead of your personal ones")
	return cmd
}

func newCredentialsCreateCommand(app *App) *cobra.Command {
	var body api.CreateCredential
	var tokenFile string
	cmd := &cobra.Command{
		Use:   "create <name>",
		Short: "Store a git token for private repositories",
		Long: "Store an HTTPS token for 'scantor tasks import-git --credential' and 'scantor tasks pull', encrypted at " +
			"rest. --host is the exact host[:port] the token is sent to (as Basic auth with --username, default " +
			"x-access-token, which works for GitHub and most forges). The token is read from --token-file, or from " +
			"stdin with --token-file - (one trailing line break is dropped), never from the command line, and is " +
			"never shown again. The credential is stored in your personal space, or with --group in that group's " +
			"space, where every member's tasks of the group can use it; names are unique per space.",
		Example: `  scantor credentials create github --host github.com --token-file token.txt
  printf %s "$GITHUB_TOKEN" | scantor credentials create github --host github.com --token-file - --group team-a`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			switch {
			case body.Host == "":
				return UsageError(errors.New("--host is required"))
			case tokenFile == "":
				return UsageError(errors.New("--token-file is required (- reads stdin)"))
			}
			if body.Group != "" {
				if err := apiCheckGroupRef("--group", body.Group); err != nil {
					return err
				}
			}
			token, err := credentialsReadToken(app, tokenFile)
			if err != nil {
				return err
			}
			body.Kind, body.Name, body.Token = api.CredentialKindGitToken, args[0], token
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			credential, err := client.CreateCredential(cmd.Context(), body)
			if err != nil {
				return err
			}
			return app.Output().Print(credential, func(w io.Writer) error {
				_, err := fmt.Fprintf(w, "stored credential %s for %s (id %s) in %s\n", credential.Name, credential.Host, credential.ID, apiMoveTargetText(credential.SpaceFields))
				return err
			})
		},
	}
	f := cmd.Flags()
	f.StringVar(&body.Host, "host", "", "host[:port] the token is sent to, for example github.com")
	f.StringVar(&body.Username, "username", "", "Basic auth username (server default x-access-token)")
	f.StringVar(&tokenFile, "token-file", "", "file with the token, or - for stdin")
	f.StringVar(&body.Group, "group", "", "store the credential in this group's space (id or name) instead of your personal space")
	return cmd
}

// credentialsReadToken reads a token from a file or stdin ("-") and drops one trailing line break; a
// token with an inner line break or an empty one is invalid. The token is never echoed in errors.
func credentialsReadToken(app *App, source string) (string, error) {
	in := newAPIInputs(app)
	var data []byte
	var err error
	if source == "-" {
		data, err = in.stdin("--token-file")
	} else {
		data, err = in.file("--token-file", source)
	}
	if err != nil {
		return "", err
	}
	token := strings.TrimSuffix(strings.TrimSuffix(string(data), "\n"), "\r")
	switch {
	case token == "":
		return "", ValidationError(errors.New("--token-file: the token is empty"))
	case strings.ContainsAny(token, "\r\n"):
		return "", ValidationError(errors.New("--token-file: the token must be one line"))
	}
	return token, nil
}

func newCredentialsDeleteCommand(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "delete <credential>",
		Short: "Delete a git credential",
		Long: "Delete a git credential. Tasks imported with it pull without a credential afterwards, which fails for " +
			"private repositories. " + credentialsArgHelp,
		Example: "  scantor credentials delete 2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			if err := client.DeleteCredential(cmd.Context(), args[0]); err != nil {
				return err
			}
			return app.Output().Print(apiDeleted{ID: args[0], Deleted: true}, func(w io.Writer) error {
				_, err := fmt.Fprintf(w, "deleted credential %s\n", args[0])
				return err
			})
		},
	}
}

func newCredentialsMoveCommand(app *App) *cobra.Command {
	var target apiTargetFlags
	cmd := &cobra.Command{
		Use:   "move <credential>",
		Short: "Move a git credential into a group or into your personal space",
		Long: "Move a git credential into another space. " + apiMoveHelp + " Its name must be free in the target " +
			"space (alreadyExists), and a credential that a task outside the target space uses for its git pulls is " +
			"refused (invalidState). " + credentialsArgHelp,
		Example: `  scantor credentials move 2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e --group team-a
  scantor credentials move 2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e --personal`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			body, err := target.moveTarget()
			if err != nil {
				return err
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			credential, err := client.MoveCredential(cmd.Context(), args[0], body)
			if err != nil {
				return err
			}
			return app.Output().Print(credential, func(w io.Writer) error {
				_, err := fmt.Fprintf(w, "credential %s is in %s\n", credential.Name, apiMoveTargetText(credential.SpaceFields))
				return err
			})
		},
	}
	target.addGroup(cmd, "move the credential into this group (id or name)")
	target.addPersonal(cmd, "move the credential into your personal space")
	return cmd
}
