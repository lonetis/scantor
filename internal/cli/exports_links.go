package cli

import (
	"fmt"
	"io"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
)

// Export links of parquet exports (docs/api.md §2 ExportLinks, §9): `exports links` prints the caller's export link
// and the copyable commands of getExportLinks, `exports revoke-links` ends every link of an export. The link is a
// bearer credential bound to the caller; only these two commands ever handle it in the open (`exports download`
// fetches it itself and never prints it).

func init() {
	registerCommand("exports", newExportsLinksCommand)
	registerCommand("exports", newExportsRevokeLinksCommand)
}

// apiExportLinksSecretWarning is printed on stderr with every export link.
const apiExportLinksSecretWarning = "these links are secret: anyone holding them can download the export until it " +
	"expires, its links are revoked or you lose access"

func newExportsLinksCommand(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "links <export>",
		Short: "Show the download links of a parquet export",
		Long: "Show your export link of a ready parquet export and copyable commands that download it with wget or " +
			"aria2c, verify it with sha256sum and query it with DuckDB.\n\n" +
			"The link is a secret bound to you: anyone holding it can download the export and every file it lists " +
			"until the export expires, its links are revoked ('scantor exports revoke-links') or you lose access to " +
			"its scan. Links always use the public URL of the instance and do not work through its tunnel URL. " +
			"'scantor exports download' needs no link: it fetches one itself.",
		Example: `  scantor exports links 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b
  scantor exports links 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b -o json | jq -r .commands.wget | sh`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			links, err := client.GetExportLinks(ctx, args[0])
			if err != nil {
				return interruptedOr(ctx, err)
			}
			out := app.Output()
			if err := out.Print(links, func(w io.Writer) error { return apiWriteExportLinks(w, links) }); err != nil {
				return err
			}
			out.Warnf("%s", apiExportLinksSecretWarning)
			if tunnel, publicURL := apiThroughTunnel(ctx, client); tunnel {
				out.Warnf("the links work only where %s is reachable", publicURL)
			}
			return nil
		},
	}
}

// apiExportCommandTitles name the commands of ExportLinks in the order the web UI shows them.
var apiExportCommandTitles = []struct {
	title   string
	command func(api.ExportLinkCommands) string
}{
	{"Tables with wget", func(c api.ExportLinkCommands) string { return c.WgetTables }},
	{"Verify the tables", func(c api.ExportLinkCommands) string { return c.VerifyTables }},
	{"Tables and files with wget", func(c api.ExportLinkCommands) string { return c.Wget }},
	{"Tables and files with aria2c", func(c api.ExportLinkCommands) string { return c.Aria2c }},
	{"Verify the download", func(c api.ExportLinkCommands) string { return c.Verify }},
	{"Query with DuckDB", func(c api.ExportLinkCommands) string { return c.DuckDB }},
	{"With the scantor CLI", func(c api.ExportLinkCommands) string { return c.CLI }},
}

func apiWriteExportLinks(w io.Writer, l *api.ExportLinks) error {
	var kv apiKV
	kv.add("export", l.ExportID)
	kv.add("link", l.Base)
	kv.add("expires", apiTimeValue(l.ExpiresAt))
	kv.add("parts", fmt.Sprintf("%d", l.Parts))
	kv.add("files", fmt.Sprintf("%d (%s)", l.Files.Listed, HumanBytes(l.Files.Bytes)))
	kv.add("SHA256SUMS", l.Sums.SHA256)
	if err := kv.write(w); err != nil {
		return err
	}
	for _, c := range apiExportCommandTitles {
		if _, err := fmt.Fprintf(w, "\n%s:\n  %s\n", c.title, c.command(l.Commands)); err != nil {
			return err
		}
	}
	return nil
}

// apiExportLinksRevoked is the output of `exports revoke-links`.
type apiExportLinksRevoked struct {
	Export  string `json:"export"`
	Revoked bool   `json:"revoked"`
}

func newExportsRevokeLinksCommand(app *App) *cobra.Command {
	return &cobra.Command{
		Use:   "revoke-links <export>",
		Short: "Revoke the download links of a parquet export",
		Long: "Revoke every export link of a parquet export at once, including links you shared: wget, aria2c and " +
			"other downloads that use them stop working. Get new links with 'scantor exports links'; " +
			"'scantor exports download' fetches a new one by itself.",
		Example: "  scantor exports revoke-links 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			if err := client.RevokeExportLinks(ctx, args[0]); err != nil {
				return interruptedOr(ctx, err)
			}
			return app.Output().Print(apiExportLinksRevoked{Export: args[0], Revoked: true}, func(w io.Writer) error {
				_, err := fmt.Fprintf(w, "revoked the download links of export %s\n", args[0])
				return err
			})
		},
	}
}
