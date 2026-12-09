package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
)

// `scantor disclaimer`: the disclaimer page of the master (docs/api.md, tag `disclaimer`; admins only). There
// is one page per master, so the group is singular like `instance`.

func init() {
	registerGroup("", "disclaimer", "Show and edit the public disclaimer page (admins)", false)
	registerCommand("disclaimer", newDisclaimerGetCommand)
	registerCommand("disclaimer", newDisclaimerSetCommand)
	registerCommand("disclaimer", newDisclaimerPreviewCommand)
}

// disclaimerContentMaxBytes is the server's cap on the disclaimer content (128 KiB); checked locally so a
// large file is refused before it is sent.
const disclaimerContentMaxBytes = 131_072

// disclaimerFormPlaceholder matches the opt-out form placeholder like the orchestrator does (optional
// inner whitespace).
var disclaimerFormPlaceholder = regexp.MustCompile(`\{\{\s*optOutForm\s*\}\}`)

const disclaimerAbout = "The disclaimer page is the one public page of the master, served at SCANTOR_DISCLAIMER_URL: it " +
	"tells the operators of scanned hosts who scans them, and its opt-out form takes their opt-out requests " +
	"('scantor opt-outs requests'). It is published while SCANTOR_DISCLAIMER_URL is set, the page is enabled " +
	"and the content is not empty."

const disclaimerContentHelp = "The content is Markdown (format markdown, rendered inside the built-in layout with the " +
	"title) or a complete HTML document (format html, served as it is). Placeholders: {{optOutForm}} renders the " +
	"opt-out form (submissions are accepted only while the published content has it), {{disclaimerUrl}} the URL of " +
	"the page and {{visitorIp}} the visitor's IP address. Raw HTML is not sanitized, but scripts never run on the " +
	"page (its Content-Security-Policy forbids them). Content is at most 128 KiB, the title at most 200 characters."

const disclaimerInputHelp = "--content takes the text inline, @file for a file or - for stdin (with the scantor.sh " +
	"shim, a file must lie below the current directory)."

func newDisclaimerGetCommand(app *App) *cobra.Command {
	var contentOnly bool
	cmd := &cobra.Command{
		Use:   "get",
		Short: "Show the disclaimer page (admins)",
		Long: "Admins only. Show the disclaimer page: its URL, whether it is published and why not, whether the " +
			"opt-out form is active, format, title, revision and last change. --content prints only the content: " +
			"the raw bytes into a pipe or file (to edit it and save it again with 'scantor disclaimer set'), " +
			"escaped on a terminal. With -o json the page representation is printed. " + disclaimerAbout,
		Example: `  scantor disclaimer get
  scantor disclaimer get --content > disclaimer.md`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			page, err := client.GetDisclaimer(cmd.Context())
			if err != nil {
				return err
			}
			out := app.Output()
			if contentOnly && !out.JSON() {
				_, err := io.WriteString(out.Out, out.TerminalText(page.Content))
				return err
			}
			return out.Print(page, func(w io.Writer) error { return disclaimerWrite(w, page) })
		},
	}
	cmd.Flags().BoolVar(&contentOnly, "content", false, "print only the content")
	return cmd
}

// disclaimerWrite renders the disclaimer page for humans.
func disclaimerWrite(w io.Writer, page *api.Disclaimer) error {
	var kv apiKV
	if page.URL != nil && *page.URL != "" {
		kv.add("url", *page.URL)
	} else {
		kv.add("url", "not configured (SCANTOR_DISCLAIMER_URL is empty)")
	}
	kv.add("state", disclaimerState(page))
	kv.add("opt-out form", disclaimerFormState(page))
	kv.add("format", page.Format)
	kv.add("title", page.Title)
	kv.add("revision", fmt.Sprintf("%d", page.Revision))
	kv.add("updated", apiTimeBy(page.UpdatedAt, page.UpdatedBy))
	kv.add("size", HumanBytes(int64(len(page.Content))))
	return kv.write(w)
}

// disclaimerState renders whether the page is published, with every reason why not.
func disclaimerState(page *api.Disclaimer) string {
	if page.Published {
		return "published"
	}
	var reasons []string
	if page.URL == nil || *page.URL == "" {
		reasons = append(reasons, "SCANTOR_DISCLAIMER_URL is empty")
	}
	if !page.Enabled {
		reasons = append(reasons, "disabled")
	}
	if strings.TrimSpace(page.Content) == "" {
		reasons = append(reasons, "the content is empty")
	}
	if len(reasons) == 0 {
		return "not published"
	}
	return "not published: " + strings.Join(reasons, ", ")
}

// disclaimerFormState renders whether the opt-out form takes requests. A content without the placeholder
// is named first: publishing the page would not activate the form either.
func disclaimerFormState(page *api.Disclaimer) string {
	switch {
	case page.FormActive:
		return "active"
	case !disclaimerFormPlaceholder.MatchString(page.Content):
		return "inactive: the content has no {{optOutForm}}"
	default:
		return "inactive: the page is not published"
	}
}

// apiTimeBy renders "<time> by <id>" for the audit fields of admin resources ("-" without a time).
func apiTimeBy(at *api.Time, by *string) string {
	s := apiTime(at)
	if at != nil && by != nil && *by != "" {
		s += " by " + *by
	}
	return s
}

// disclaimerFormatFlag validates --format.
func disclaimerFormatFlag(format string) error {
	if format != api.DisclaimerFormatMarkdown && format != api.DisclaimerFormatHTML {
		return UsageError(fmt.Errorf("--format must be markdown or html, not %q", apiTruncate(format, 40)))
	}
	return nil
}

// disclaimerReadContent reads --content (inline, @file or -) as UTF-8 text of at most 128 KiB.
func disclaimerReadContent(in *apiInputs, value string) (string, error) {
	data, err := in.bytes("--content", value)
	if err != nil {
		return "", err
	}
	if !utf8.Valid(data) {
		return "", ValidationError(errors.New("--content is not valid UTF-8 text"))
	}
	if len(data) > disclaimerContentMaxBytes {
		return "", ValidationError(fmt.Errorf("--content has %s; the disclaimer content is at most 128 KiB", HumanBytes(int64(len(data)))))
	}
	return string(data), nil
}

func newDisclaimerSetCommand(app *App) *cobra.Command {
	var enable, disable bool
	var format, title, content string
	var revision int64
	cmd := &cobra.Command{
		Use:   "set",
		Short: "Change the disclaimer page (admins)",
		Long: "Admins only. Change the disclaimer page: --enable or --disable publishes it or takes it offline, " +
			"--format, --title and --content replace those parts; what is not given stays. --revision makes the " +
			"change conditional: it fails with invalidState when someone saved another revision in the meantime " +
			"(use the revision 'scantor disclaimer get' printed). " + disclaimerInputHelp + " " +
			disclaimerContentHelp + " " + disclaimerAbout + " Opt-outs stay enforced whether or not the page is " +
			"published.",
		Example: `  scantor disclaimer set --content @disclaimer.md --title "Research scans by Example University" --enable
  scantor disclaimer get --content > page.md && scantor disclaimer set --content @page.md --revision 3
  scantor disclaimer set --disable`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			f := cmd.Flags()
			var body api.UpdateDisclaimer
			switch {
			case enable:
				body.Enabled = &enable
			case disable:
				enabled := false
				body.Enabled = &enabled
			}
			if f.Changed("format") {
				if err := disclaimerFormatFlag(format); err != nil {
					return err
				}
				body.Format = &format
			}
			if f.Changed("title") {
				body.Title = &title
			}
			if f.Changed("revision") {
				if revision < 0 {
					return UsageError(errors.New("--revision must not be negative"))
				}
				body.Revision = &revision
			}
			if body.Empty() && !f.Changed("content") {
				return UsageError(errors.New("nothing to change: give --enable, --disable, --format, --title or --content"))
			}
			if f.Changed("content") {
				text, err := disclaimerReadContent(newAPIInputs(app), content)
				if err != nil {
					return err
				}
				body.Content = &text
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			page, err := client.UpdateDisclaimer(cmd.Context(), body)
			if err != nil {
				return disclaimerRevisionHint(err)
			}
			out := app.Output()
			if page.Enabled && !page.FormActive && !disclaimerFormPlaceholder.MatchString(page.Content) {
				out.Warnf("the page has no {{optOutForm}}: the opt-out form is off")
			}
			return out.Print(page, func(w io.Writer) error { return disclaimerWrite(w, page) })
		},
	}
	f := cmd.Flags()
	f.BoolVar(&enable, "enable", false, "publish the page (while SCANTOR_DISCLAIMER_URL is set and the content is not empty)")
	f.BoolVar(&disable, "disable", false, "take the page offline")
	f.StringVar(&format, "format", "", "markdown or html")
	f.StringVar(&title, "title", "", "title of the built-in layout (markdown); empty removes it")
	f.StringVar(&content, "content", "", "the content: text, @file or - (stdin)")
	f.Int64Var(&revision, "revision", 0, "change the page only while it is at this revision")
	cmd.MarkFlagsMutuallyExclusive("enable", "disable")
	return cmd
}

// disclaimerRevisionHint names the current revision of a page that changed in the meantime.
func disclaimerRevisionHint(err error) error {
	apiErr, ok := api.AsError(err)
	if !ok || apiErr.Code != api.CodeInvalidState {
		return err
	}
	var details struct {
		Revision *int64 `json:"revision"`
	}
	if apiErr.DecodeDetails(&details) != nil || details.Revision == nil {
		return err
	}
	return apiWithHint(err, api.CodeInvalidState, fmt.Sprintf("the page is at revision %d now; check it with 'scantor disclaimer get' and retry", *details.Revision))
}

func newDisclaimerPreviewCommand(app *App) *cobra.Command {
	var format, title, content, outPath string
	cmd := &cobra.Command{
		Use:   "preview",
		Short: "Render the disclaimer page without saving it (admins)",
		Long: "Admins only. Render a disclaimer page as the public page would serve it, without saving anything, " +
			"and print the HTML document (escaped on a terminal) or write it to --out. --format, --title and " +
			"--content give the page to render; each one not given is taken from the saved page. {{visitorIp}} " +
			"shows your own address, {{disclaimerUrl}} the configured URL. " + disclaimerInputHelp + " " +
			disclaimerContentHelp,
		Example: `  scantor disclaimer preview --content @disclaimer.md --out preview.html
  scantor disclaimer preview --format html --content - < page.html > preview.html`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			f := cmd.Flags()
			var body api.PreviewDisclaimerRequest
			if f.Changed("format") {
				if err := disclaimerFormatFlag(format); err != nil {
					return err
				}
				body.Format = format
			}
			body.Title = title
			if f.Changed("content") {
				text, err := disclaimerReadContent(newAPIInputs(app), content)
				if err != nil {
					return err
				}
				body.Content = text
			}
			client, err := app.APIClient()
			if err != nil {
				return err
			}
			ctx := cmd.Context()
			if err := disclaimerPreviewDefaults(ctx, client, f.Changed("format"), f.Changed("title"), f.Changed("content"), &body); err != nil {
				return err
			}
			preview, err := client.PreviewDisclaimer(ctx, body)
			if err != nil {
				return err
			}
			out := app.Output()
			if outPath != "" {
				if err := os.WriteFile(outPath, []byte(preview.HTML), 0o600); err != nil {
					return ValidationError(fmt.Errorf("write %s: %w", outPath, err))
				}
				if !out.JSON() {
					out.Infof("wrote %s", outPath)
					return nil
				}
			}
			if out.JSON() {
				return out.PrintJSON(preview)
			}
			_, err = io.WriteString(out.Out, out.TerminalText(preview.HTML))
			return err
		},
	}
	f := cmd.Flags()
	f.StringVar(&format, "format", "", "markdown or html (default: the saved format)")
	f.StringVar(&title, "title", "", "title of the built-in layout (default: the saved title)")
	f.StringVar(&content, "content", "", "the content: text, @file or - (stdin) (default: the saved content)")
	f.StringVar(&outPath, "out", "", "write the HTML document to this file")
	return cmd
}

// disclaimerPreviewDefaults fills the parts of a preview that were not given from the saved page.
func disclaimerPreviewDefaults(ctx context.Context, client *api.Client, haveFormat, haveTitle, haveContent bool, body *api.PreviewDisclaimerRequest) error {
	if haveFormat && haveTitle && haveContent {
		return nil
	}
	page, err := client.GetDisclaimer(ctx)
	if err != nil {
		return err
	}
	if !haveFormat {
		body.Format = page.Format
	}
	if !haveTitle {
		body.Title = page.Title
	}
	if !haveContent {
		body.Content = page.Content
	}
	return nil
}
