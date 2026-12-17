package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/google/uuid"
	"github.com/spf13/cobra"

	"github.com/lonetis/scantor/internal/api"
)

// Shared helpers of the platform API commands (tasks, revisions, scans, analyses, exports, files,
// nodes, jobs, whoami). Identifiers carry an api prefix so they never collide with other command files
// of this package.

// apiPageFlags adds --limit and --cursor to a list command.
func apiPageFlags(cmd *cobra.Command, page *api.PageQuery, maxLimit int) {
	cmd.Flags().IntVar(&page.Limit, "limit", 0, fmt.Sprintf("maximum number of items (server default 50, max %d)", maxLimit))
	cmd.Flags().StringVar(&page.Cursor, "cursor", "", "continue a previous listing (the cursor it printed)")
}

// apiCheckLimit validates --limit.
func apiCheckLimit(limit, maxLimit int) error {
	if limit < 0 || limit > maxLimit {
		return UsageError(fmt.Errorf("--limit must be between 1 and %d", maxLimit))
	}
	return nil
}

// apiPrintMore tells a human where the next page starts (stderr; JSON output carries nextCursor).
func apiPrintMore(app *App, next *string, flag string) {
	out := app.Output()
	if out.JSON() || next == nil || *next == "" {
		return
	}
	out.Infof("more results: re-run with %s %s", flag, *next)
}

// apiKV renders aligned "key  value" lines for human detail views.
type apiKV struct {
	rows [][2]string
}

// add appends a row; empty values are skipped.
func (kv *apiKV) add(key, value string) {
	if value == "" {
		return
	}
	kv.rows = append(kv.rows, [2]string{key, value})
}

func (kv *apiKV) write(w io.Writer) error {
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	for _, r := range kv.rows {
		value := strings.ReplaceAll(normaliseNewlines(r[1]), "\n", "\n\t")
		if _, err := fmt.Fprintf(tw, "%s\t%s\n", r[0], value); err != nil {
			return err
		}
	}
	return tw.Flush()
}

// apiIsUUID reports whether s is a uuid (the form of every platform id except analysis ids).
func apiIsUUID(s string) bool {
	return len(s) == 36 && uuid.Validate(s) == nil
}

// apiShortID shortens a uuid for tables ("5e1f0c2d").
func apiShortID(id string) string {
	if apiIsUUID(id) {
		return id[:8]
	}
	return id
}

// apiSplitRevisionRef splits "<task>@<revision>" into task and revision; "<task>" alone means
// "<task>@latest" (docs/api.md §1.4). The task may be a group's, "<group>/<task>@<revision>"; group and
// task names never contain "@".
func apiSplitRevisionRef(ref string) (task, revision string, err error) {
	task, revision, found := strings.Cut(ref, "@")
	if !found {
		revision = "latest"
	}
	if task == "" || revision == "" || strings.Contains(revision, "@") {
		return "", "", UsageError(fmt.Errorf("invalid revision reference %q: use <task>@<number>, <task>@latest, <task>@<revisionId> or <task>, with <group>/<task> for a task of a group", ref))
	}
	return task, revision, nil
}

// apiRevisionRefHint explains a notFound for a bare uuid reference. Such a reference addresses the latest
// revision of a task id; the revision routes need the task, so a revision id has to be given as
// <task>@<revisionId> (only startScan resolves bare revision ids, docs/api.md §1.4).
func apiRevisionRefHint(ref string, err error) error {
	if strings.Contains(ref, "@") || !apiIsUUID(ref) {
		return err
	}
	return apiWithHint(err, api.CodeNotFound, "a revision id must be given with its task, as <task>@<revisionId>")
}

// apiIsTerminal reports whether w is a terminal (a character device), for live progress lines.
func apiIsTerminal(w io.Writer) bool {
	f, ok := w.(*os.File)
	if !ok {
		return false
	}
	info, err := f.Stat()
	return err == nil && info.Mode()&os.ModeCharDevice != 0
}

// apiThroughTunnel reports whether SCANTOR_URL is the master's tunnel URL, where presigned downloads and export links
// do not work (getInstanceInfo.origin, docs/deployment.md §10.2), and the public URL to use instead. An orchestrator
// without the field, or a failed lookup, counts as the public URL: the downloads are tried as before.
func apiThroughTunnel(ctx context.Context, client *api.Client) (bool, string) {
	info, err := client.GetInstanceInfo(ctx)
	if err != nil {
		return false, ""
	}
	return info.Origin == "tunnel", info.PublicURL
}

// apiWithHint appends a CLI hint to the message of an API error with the given code; other errors pass
// through unchanged.
func apiWithHint(err error, code, hint string) error {
	apiErr, ok := api.AsError(err)
	if !ok || apiErr.Code != code {
		return err
	}
	withHint := *apiErr
	withHint.Message = strings.TrimRight(withHint.Message, ". ") + "; " + hint
	return &withHint
}

// apiTime renders a nullable timestamp for tables and detail views.
func apiTime(t *api.Time) string { return HumanTime(t) }

// apiTimeValue renders a non-nullable timestamp.
func apiTimeValue(t api.Time) string { return HumanTime(&t) }

// apiTruncate shortens s to n runes with an ellipsis, on one line.
func apiTruncate(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n-1]) + "…"
}

// apiDeref returns *p or "" for nil.
func apiDeref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// apiDeleted is the JSON output of commands whose API call returns 204.
type apiDeleted struct {
	ID      string `json:"id"`
	Deleted bool   `json:"deleted"`
}

// countNoun renders "1 analysis" / "3 analyses".
func countNoun(n int, singular, plural string) string {
	if n == 1 {
		return "1 " + singular
	}
	return fmt.Sprintf("%d %s", n, plural)
}

// apiYesNo renders a boolean for tables.
func apiYesNo(b bool) string {
	if b {
		return "yes"
	}
	return "no"
}

// ── spaces ───────────────────────────────────────────────────────────────────

// Every task, script, scan, upload and credential lives in a space: the personal space of one user or the
// space of a group (docs/api.md §1.4). A group's task or script is addressed by its qualified name
// <group>/<name>; a bare name always means the caller's personal space.

// apiNamePattern is the rule of task, script and group names (lowercase slugs of 1–64 characters).
var apiNamePattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$`)

// apiIsQualifiedRef reports whether s has the form of a qualified name <group>/<name>.
func apiIsQualifiedRef(s string) bool {
	group, name, found := strings.Cut(s, api.QualifiedNameSeparator)
	return found && apiNamePattern.MatchString(group) && apiNamePattern.MatchString(name)
}

// apiCheckGroupRef validates a group given by id or name before it reaches a request.
func apiCheckGroupRef(flag, value string) error {
	if apiIsUUID(value) || apiNamePattern.MatchString(value) {
		return nil
	}
	return UsageError(fmt.Errorf("%s %q is not a group id or name", flag, apiTruncate(value, 80)))
}

// apiGroupName renders the group column of tables and detail views: the group name, or "-" for a
// resource of a personal space.
func apiGroupName(s api.SpaceFields) string {
	if name := s.GroupName(); name != "" {
		return name
	}
	return "-"
}

// apiAddGroupRow adds a "group" row to a detail view of a resource in a group space.
func apiAddGroupRow(kv *apiKV, s api.SpaceFields) {
	if s.Group != nil {
		kv.add("group", fmt.Sprintf("%s (%s)", s.Group.Name, s.Group.ID))
	}
}

// apiTargetFlags are --group and --personal of the commands that create or move a resource.
type apiTargetFlags struct {
	group    string
	personal bool
}

// addGroup adds --group; what describes the effect in the help text.
func (t *apiTargetFlags) addGroup(cmd *cobra.Command, what string) {
	cmd.Flags().StringVar(&t.group, "group", "", what)
}

// addPersonal adds --personal, which excludes --group.
func (t *apiTargetFlags) addPersonal(cmd *cobra.Command, what string) {
	cmd.Flags().BoolVar(&t.personal, "personal", false, what)
	cmd.MarkFlagsMutuallyExclusive("group", "personal")
}

// validate checks the --group value.
func (t apiTargetFlags) validate() error {
	if t.group == "" {
		return nil
	}
	return apiCheckGroupRef("--group", t.group)
}

// moveTarget returns the target of a move command: exactly one of --group and --personal is required.
func (t apiTargetFlags) moveTarget() (api.MoveTarget, error) {
	if t.group == "" && !t.personal {
		return api.MoveTarget{}, UsageError(errors.New("give the target: --group <group> or --personal"))
	}
	if err := t.validate(); err != nil {
		return api.MoveTarget{}, err
	}
	return api.MoveTarget{Group: t.group}, nil
}

// apiMoveTargetText names the target of a move in messages.
func apiMoveTargetText(s api.SpaceFields) string {
	if s.Group != nil {
		return "group " + s.Group.Name
	}
	return "your personal space"
}

// apiMoveHelp is the common part of the help of the move commands.
const apiMoveHelp = "--group moves it into one of your groups (an id or a name; admins: any group) and --personal into " +
	"your own personal space. Moving changes who can see and use it: the members of the target group, or only " +
	"you, and nobody of the old space any more. A resource that already is in the target space is left as it " +
	"is. A target you cannot create in is notFound (exit 2)."

// apiSpaceListFlags adds the space filters --group, --user and --mine to a list command; at most one of
// them applies. what names the listed resources in the help text.
func apiSpaceListFlags(cmd *cobra.Command, sel *api.SpaceSelector, what string) {
	f := cmd.Flags()
	f.StringVar(&sel.Group, "group", "", "only "+what+" of this group (id or name)")
	f.StringVar(&sel.UserID, "user", "", "only "+what+" of this user's personal space (a user id; others than admins only their own)")
	f.BoolVar(&sel.Mine, "mine", false, "only "+what+" of your personal space and your groups (for admins, who otherwise see every space)")
	cmd.MarkFlagsMutuallyExclusive("group", "user", "mine")
}

// apiCheckSpaceSelector validates the space filters of a list command.
func apiCheckSpaceSelector(sel api.SpaceSelector) error {
	if sel.Group != "" {
		if err := apiCheckGroupRef("--group", sel.Group); err != nil {
			return err
		}
	}
	return nil
}

// apiSpaceListHelp is the common part of the help of the lists of spaced resources.
const apiSpaceListHelp = "Without a filter you see your personal space and the spaces of your groups; admins see every " +
	"space. --group keeps one group, --user one user's personal space and --mine your personal space and your groups."

// ── waiting ──────────────────────────────────────────────────────────────────

// apiWaitOptions are the --wait and --timeout flags of commands that can wait for a resource to settle.
type apiWaitOptions struct {
	wait    bool
	timeout time.Duration
}

// apiWaitFlags adds --wait and --timeout; what names the settled condition in the help text.
func apiWaitFlags(cmd *cobra.Command, w *apiWaitOptions, what string) {
	cmd.Flags().BoolVar(&w.wait, "wait", false, "wait until "+what)
	cmd.Flags().DurationVar(&w.timeout, "timeout", 0, "give up waiting after this duration (0 = no limit)")
}

func (w apiWaitOptions) validate() error {
	if w.timeout < 0 {
		return UsageError(errors.New("--timeout must not be negative"))
	}
	return nil
}

// apiMaxWaitSeconds is the longest server-side wait of one long-poll request (docs/api.md §1.9).
const apiMaxWaitSeconds = 120

// apiTransientBudget bounds how long a wait keeps retrying while the orchestrator is unreachable.
const apiTransientBudget = 2 * time.Minute

// apiPollMinInterval is the shortest time between two polls of a wait, for servers that answer a
// long-poll early without the resource having settled (tests lower it).
var apiPollMinInterval = time.Second

// errAPIWaitTimeout is wrapped by the error of a wait whose --timeout elapsed.
var errAPIWaitTimeout = errors.New("timed out")

// apiPollUntil long-polls until poll reports a settled resource. poll receives the server-side wait in
// seconds; every request stays within the remaining --timeout. Temporary failures (network, 429, 5xx)
// are retried with backoff for up to apiTransientBudget. An interrupt returns Interrupted().
func apiPollUntil[T any](ctx context.Context, timeout time.Duration, what string, poll func(ctx context.Context, wait int) (T, bool, error)) (T, error) {
	var zero T
	var deadline time.Time
	if timeout > 0 {
		deadline = time.Now().Add(timeout)
	}
	backoff := api.RetryPolicy{Initial: time.Second, Max: 15 * time.Second, Factor: 2, Jitter: api.JitterFull}
	var failingSince time.Time
	for attempt := 1; ; {
		wait := apiMaxWaitSeconds
		if !deadline.IsZero() {
			remaining := time.Until(deadline)
			if remaining <= 0 {
				return zero, PlatformError(fmt.Errorf("%w after %s waiting for %s", errAPIWaitTimeout, timeout, what))
			}
			wait = min(wait, max(1, int(remaining.Seconds())))
		}
		started := time.Now()
		value, settled, err := poll(ctx, wait)
		switch {
		case err == nil && settled:
			return value, nil
		case err == nil:
			failingSince, attempt = time.Time{}, 1
			// A server that answers before the wait elapsed without settling must not cause a hot loop.
			if elapsed := time.Since(started); elapsed < apiPollMinInterval {
				if err := apiSleep(ctx, apiPollMinInterval-elapsed); err != nil {
					return zero, err
				}
			}
		case ctx.Err() != nil:
			return zero, Interrupted()
		case !api.Temporary(err):
			return zero, err
		default:
			if failingSince.IsZero() {
				failingSince = time.Now()
			}
			if time.Since(failingSince) > apiTransientBudget {
				return zero, err
			}
			if err := apiSleep(ctx, backoff.Delay(attempt)); err != nil {
				return zero, err
			}
			attempt++
		}
	}
}

// apiSleep waits for d or until ctx ends (then it returns Interrupted()).
func apiSleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return Interrupted()
	case <-t.C:
		return nil
	}
}

// apiJobSettled reports whether a job reached a final state.
func apiJobSettled(state string) bool {
	return state == api.JobSucceeded || state == api.JobFailed || state == api.JobCancelled
}

// apiWaitJob waits until the job settles and returns it; a failed or cancelled job is a platform error.
func apiWaitJob(ctx context.Context, client *api.Client, jobID string, timeout time.Duration) (*api.Job, error) {
	job, err := apiPollUntil(ctx, timeout, "job "+jobID, func(ctx context.Context, wait int) (*api.Job, bool, error) {
		job, err := client.GetJob(ctx, jobID, wait)
		if err != nil {
			return nil, false, err
		}
		return job, apiJobSettled(job.State), nil
	})
	if err != nil {
		return nil, err
	}
	return job, apiJobOutcome(job)
}

// apiJobOutcome returns the error of a failed or cancelled job.
func apiJobOutcome(job *api.Job) error {
	switch job.State {
	case api.JobFailed:
		msg := "failed"
		if job.Error != nil {
			msg = fmt.Sprintf("failed: %s (%s)", job.Error.Message, job.Error.Code)
		}
		return PlatformError(fmt.Errorf("job %s (%s) %s", job.ID, job.Kind, msg))
	case api.JobCancelled:
		return PlatformError(fmt.Errorf("job %s (%s) was cancelled", job.ID, job.Kind))
	default:
		return nil
	}
}
