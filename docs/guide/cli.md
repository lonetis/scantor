# CLI reference

<!-- Generated from the cobra command tree by `just docs` (hidden command `scantor docs cli`); do not edit. -->

The `scantor` CLI authors, validates, publishes and runs tasks and inspects scans and results. It is a
single binary (release downloads for Linux and macOS) and also runs through the Docker shim `scantor.sh`.

- **Credentials** come only from `SCANTOR_URL` and `SCANTOR_TOKEN` (an API key from "CLI & MCP access" in the web
  UI). The other variables the CLI reads are listed in the CLI section of `.env.example`.
- **Output**: human-readable by default; `-o json` prints JSON on stdout (one document, or one object per line
  for streams such as `scans watch` and `revisions logs`). Progress and errors go to stderr; in JSON mode
  errors are printed as `{"error": {code, message, exitCode, …}}`. Human output shows control characters
  escaped (`\x1b`), so task-controlled text cannot drive the terminal; raw content (`tasks files cat`,
  `scans worker logs`) keeps its exact bytes in a pipe or file, and `-o json` always carries the exact text.
- **Exit codes**:

| Code | Meaning |
|---|---|
| 0 | success |
| 1 | analyses failed: `dev run`, and the waiting scan commands (`scans start --wait`, `scans get --wait`, `scans watch`) when the scan failed, was cancelled, paused by the circuit breaker, or completed with failed or lost analyses |
| 2 | invalid input: usage, configuration, task content, configs, requests the platform rejected (4xx except 408, 426 and 429) |
| 3 | platform failure: Docker, network, orchestrator errors (5xx), rate limits (429), request timeouts (408), version mismatches (426), timeouts, interrupts |


## scantor

Run scanning tasks at scale

### Synopsis

scantor runs user-defined scanning tasks at large scale. The CLI authors, validates, publishes and runs tasks and inspects scans and results.

Credentials come only from SCANTOR_URL and SCANTOR_TOKEN.

```
scantor [flags]
```

### Options

```
  -h, --help            help for scantor
  -o, --output format   output format: human or json (default human)
  -v, --version         version for scantor
```

### SEE ALSO

* [scantor analyses](#scantor-analyses)	 - Inspect and query the analyses of a scan
* [scantor completion](#scantor-completion)	 - Generate the autocompletion script for the specified shell
* [scantor credentials](#scantor-credentials)	 - Manage git credentials for private repositories
* [scantor dev](#scantor-dev)	 - Run and debug a task folder
* [scantor disclaimer](#scantor-disclaimer)	 - Show and edit the public disclaimer page (admins)
* [scantor export](#scantor-export)	 - Export the analyses of a scan as JSONL, CSV or Parquet
* [scantor exports](#scantor-exports)	 - Manage background exports of scan results
* [scantor files](#scantor-files)	 - Download the files attached to analyses
* [scantor groups](#scantor-groups)	 - List your groups; admins manage groups and their members
* [scantor init](#scantor-init)	 - Create a task folder from a scaffold
* [scantor instance](#scantor-instance)	 - Show the orchestrator's version, URLs, features and limits
* [scantor jobs](#scantor-jobs)	 - Inspect background jobs (deletions, retries, exports, builds)
* [scantor node](#scantor-node)	 - Run the node daemon that runs workers on this Docker host
* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)
* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)
* [scantor push](#scantor-push)	 - Upload a task or script folder (and publish a task revision)
* [scantor revisions](#scantor-revisions)	 - Publish and inspect task revisions
* [scantor scans](#scantor-scans)	 - Start, follow and control scans
* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs
* [scantor tasks](#scantor-tasks)	 - Manage tasks and their workspace files
* [scantor templates](#scantor-templates)	 - List the templates and estimate scan sizes
* [scantor uploads](#scantor-uploads)	 - Upload list files for scans of the list template
* [scantor validate](#scantor-validate)	 - Run every publish check on a task folder with local Docker
* [scantor version](#scantor-version)	 - Print the scantor version
* [scantor whoami](#scantor-whoami)	 - Show the account of SCANTOR_TOKEN


## scantor analyses

Inspect and query the analyses of a scan

```
scantor analyses [flags]
```

### Options

```
  -h, --help   help for analyses
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor analyses aggregate](#scantor-analyses-aggregate)	 - Run a MongoDB aggregation over the analyses of a scan
* [scantor analyses get](#scantor-analyses-get)	 - Show one analysis
* [scantor analyses list](#scantor-analyses-list)	 - List the analyses of a scan by seq
* [scantor analyses query](#scantor-analyses-query)	 - Query the analyses of a scan with a MongoDB filter


## scantor analyses aggregate

Run a MongoDB aggregation over the analyses of a scan

### Synopsis

Run a MongoDB aggregation pipeline (a JSON array of stages) over the analyses of a scan. Allowed stages: $match, $project, $addFields, $set, $unset, $group, $sort, $limit, $skip, $count, $unwind, $bucket, $bucketAuto, $sortByCount, $facet, $replaceRoot, $replaceWith and $sample. Pipelines that reference secret config values are rejected. Humans get one compact JSON document per line. Filters, projections, sorts and pipelines are MongoDB documents given inline, as @file or as - (stdin); they always apply to this scan only. Operators that execute code or read other collections ($where, $function, $lookup, $out, …) are rejected.

```
scantor analyses aggregate <scan> [flags]
```

### Examples

```
  scantor analyses aggregate 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --pipeline '[{"$group": {"_id": "$status", "n": {"$sum": 1}}}]'
```

### Options

```
  -h, --help              help for aggregate
      --limit int         maximum number of output documents (≤ the instance limit)
      --pipeline string   aggregation pipeline (JSON array, @file or -)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor analyses](#scantor-analyses)	 - Inspect and query the analyses of a scan


## scantor analyses get

Show one analysis

### Synopsis

Show one analysis, addressed as &lt;scanId&gt;-&lt;seq&gt;: status, config, result, error, attempts, files and log tail. Download its files with 'scantor files get'.

```
scantor analyses get <analysis> [flags]
```

### Examples

```
  scantor analyses get 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f-42
```

### Options

```
  -h, --help   help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor analyses](#scantor-analyses)	 - Inspect and query the analyses of a scan


## scantor analyses list

List the analyses of a scan by seq

### Synopsis

List the analyses of a scan in schedule order (seq ascending). Resume a listing with --after-seq (the last seq printed). --fields limits the returned fields to dot paths.

```
scantor analyses list <scan> [flags]
```

### Examples

```
  scantor analyses list 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --status failed
  scantor analyses list 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --after-seq 999 --limit 1000 -o json
```

### Options

```
      --after-seq int    start after this seq
      --fields strings   return only these fields (dot paths, comma-separated)
  -h, --help             help for list
      --limit int        maximum number of analyses (server default 50, max 1000)
      --status strings   only analyses with these statuses (pending, retrying, succeeded, failed, lost, cancelled)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor analyses](#scantor-analyses)	 - Inspect and query the analyses of a scan


## scantor analyses query

Query the analyses of a scan with a MongoDB filter

### Synopsis

Find analyses of a scan with a MongoDB filter, optionally with a projection and a sort. Results are sorted by seq unless --sort is given; continue an unsorted query with --after-seq (the cursor it printed). Humans get one compact JSON document per line. Filters, projections, sorts and pipelines are MongoDB documents given inline, as @file or as - (stdin); they always apply to this scan only. Operators that execute code or read other collections ($where, $function, $lookup, $out, …) are rejected.

```
scantor analyses query <scan> [flags]
```

### Examples

```
  scantor analyses query 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --filter '{"result.status": {"$gte": 500}}' --projection '{"config": 1, "result.status": 1}'
  scantor analyses query 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --filter @filter.json --limit 1000 -o json
```

### Options

```
      --after-seq int       continue after this seq (unsorted queries)
      --filter string       MongoDB filter (JSON object, @file or -; default {})
  -h, --help                help for query
      --limit int           maximum number of documents (server default 20, max 1000)
      --projection string   MongoDB projection (JSON object, @file or -)
      --sort string         MongoDB sort (JSON object, @file or -)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor analyses](#scantor-analyses)	 - Inspect and query the analyses of a scan


## scantor completion

Generate the autocompletion script for the specified shell

### Synopsis

Generate the autocompletion script for scantor for the specified shell.
See each sub-command's help for details on how to use the generated script.


### Options

```
  -h, --help   help for completion
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor completion bash](#scantor-completion-bash)	 - Generate the autocompletion script for bash
* [scantor completion fish](#scantor-completion-fish)	 - Generate the autocompletion script for fish
* [scantor completion powershell](#scantor-completion-powershell)	 - Generate the autocompletion script for powershell
* [scantor completion zsh](#scantor-completion-zsh)	 - Generate the autocompletion script for zsh


## scantor completion bash

Generate the autocompletion script for bash

### Synopsis

Generate the autocompletion script for the bash shell.

This script depends on the 'bash-completion' package.
If it is not installed already, you can install it via your OS's package manager.

To load completions in your current shell session:

	source &lt;(scantor completion bash)

To load completions for every new session, execute once:

#### Linux:

	scantor completion bash &gt; /etc/bash_completion.d/scantor

#### macOS:

	scantor completion bash &gt; $(brew --prefix)/etc/bash_completion.d/scantor

You will need to start a new shell for this setup to take effect.


```
scantor completion bash
```

### Options

```
  -h, --help              help for bash
      --no-descriptions   disable completion descriptions
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor completion](#scantor-completion)	 - Generate the autocompletion script for the specified shell


## scantor completion fish

Generate the autocompletion script for fish

### Synopsis

Generate the autocompletion script for the fish shell.

To load completions in your current shell session:

	scantor completion fish | source

To load completions for every new session, execute once:

	scantor completion fish &gt; ~/.config/fish/completions/scantor.fish

You will need to start a new shell for this setup to take effect.


```
scantor completion fish [flags]
```

### Options

```
  -h, --help              help for fish
      --no-descriptions   disable completion descriptions
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor completion](#scantor-completion)	 - Generate the autocompletion script for the specified shell


## scantor completion powershell

Generate the autocompletion script for powershell

### Synopsis

Generate the autocompletion script for powershell.

To load completions in your current shell session:

	scantor completion powershell | Out-String | Invoke-Expression

To load completions for every new session, add the output of the above command
to your powershell profile.


```
scantor completion powershell [flags]
```

### Options

```
  -h, --help              help for powershell
      --no-descriptions   disable completion descriptions
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor completion](#scantor-completion)	 - Generate the autocompletion script for the specified shell


## scantor completion zsh

Generate the autocompletion script for zsh

### Synopsis

Generate the autocompletion script for the zsh shell.

If shell completion is not already enabled in your environment you will need
to enable it.  You can execute the following once:

	echo "autoload -U compinit; compinit" &gt;&gt; ~/.zshrc

To load completions in your current shell session:

	source &lt;(scantor completion zsh)

To load completions for every new session, execute once:

#### Linux:

	scantor completion zsh &gt; "${fpath[1]}/_scantor"

#### macOS:

	scantor completion zsh &gt; $(brew --prefix)/share/zsh/site-functions/_scantor

You will need to start a new shell for this setup to take effect.


```
scantor completion zsh [flags]
```

### Options

```
  -h, --help              help for zsh
      --no-descriptions   disable completion descriptions
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor completion](#scantor-completion)	 - Generate the autocompletion script for the specified shell


## scantor credentials

Manage git credentials for private repositories

```
scantor credentials [flags]
```

### Options

```
  -h, --help   help for credentials
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor credentials create](#scantor-credentials-create)	 - Store a git token for private repositories
* [scantor credentials delete](#scantor-credentials-delete)	 - Delete a git credential
* [scantor credentials list](#scantor-credentials-list)	 - List git credentials
* [scantor credentials move](#scantor-credentials-move)	 - Move a git credential into a group or into your personal space


## scantor credentials create

Store a git token for private repositories

### Synopsis

Store an HTTPS token for 'scantor tasks import-git --credential' and 'scantor tasks pull', encrypted at rest. --host is the exact host[:port] the token is sent to (as Basic auth with --username, default x-access-token, which works for GitHub and most forges). The token is read from --token-file, or from stdin with --token-file - (one trailing line break is dropped), never from the command line, and is never shown again. The credential is stored in your personal space, or with --group in that group's space, where every member's tasks of the group can use it; names are unique per space.

```
scantor credentials create <name> [flags]
```

### Examples

```
  scantor credentials create github --host github.com --token-file token.txt
  printf %s "$GITHUB_TOKEN" | scantor credentials create github --host github.com --token-file - --group team-a
```

### Options

```
      --group string        store the credential in this group's space (id or name) instead of your personal space
  -h, --help                help for create
      --host string         host[:port] the token is sent to, for example github.com
      --token-file string   file with the token, or - for stdin
      --username string     Basic auth username (server default x-access-token)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor credentials](#scantor-credentials)	 - Manage git credentials for private repositories


## scantor credentials delete

Delete a git credential

### Synopsis

Delete a git credential. Tasks imported with it pull without a credential afterwards, which fails for private repositories. A credential is addressed by its id ('scantor credentials list' shows it).

```
scantor credentials delete <credential> [flags]
```

### Examples

```
  scantor credentials delete 2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e
```

### Options

```
  -h, --help   help for delete
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor credentials](#scantor-credentials)	 - Manage git credentials for private repositories


## scantor credentials list

List git credentials

### Synopsis

List the git credentials of one space, sorted by name: your personal space, or with --group the space of one of your groups (admins: any group). Tokens are never shown, only their last 4 characters.

```
scantor credentials list [flags]
```

### Examples

```
  scantor credentials list
  scantor credentials list --group team-a
```

### Options

```
      --group string   list the credentials of this group (id or name) instead of your personal ones
  -h, --help           help for list
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor credentials](#scantor-credentials)	 - Manage git credentials for private repositories


## scantor credentials move

Move a git credential into a group or into your personal space

### Synopsis

Move a git credential into another space. --group moves it into one of your groups (an id or a name; admins: any group) and --personal into your own personal space. Moving changes who can see and use it: the members of the target group, or only you, and nobody of the old space any more. A resource that already is in the target space is left as it is. A target you cannot create in is notFound (exit 2). Its name must be free in the target space (alreadyExists), and a credential that a task outside the target space uses for its git pulls is refused (invalidState). A credential is addressed by its id ('scantor credentials list' shows it).

```
scantor credentials move <credential> [flags]
```

### Examples

```
  scantor credentials move 2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e --group team-a
  scantor credentials move 2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e --personal
```

### Options

```
      --group string   move the credential into this group (id or name)
  -h, --help           help for move
      --personal       move the credential into your personal space
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor credentials](#scantor-credentials)	 - Manage git credentials for private repositories


## scantor dev

Run and debug a task folder

```
scantor dev [flags]
```

### Options

```
  -h, --help   help for dev
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor dev debug](#scantor-dev-debug)	 - Run a task folder under a debugger and wait for your IDE to attach
* [scantor dev run](#scantor-dev-run)	 - Build and run a task folder (locally, or as a platform test run)


## scantor dev debug

Run a task folder under a debugger and wait for your IDE to attach

### Synopsis

Like 'dev run' on local Docker, with one connector process started by the base image's debug command (debugpy, the Node inspector or Delve; Go is built with SCANTOR_GCFLAGS="all=-N -l"), timeouts disabled, and the debugger port published on 127.0.0.1. The scaffold's launch configuration 'scantor: attach to dev debug' attaches to it. Debugging needs local Docker, so it is not available with SCANTOR_DEV_MODE=remote (exit 3).

```
scantor dev debug [dir] [flags]
```

### Examples

```
  scantor dev debug
  scantor dev debug ./echo --analysis-config '{}'
```

### Options

```
      --analysis-config string   run once with this analysis config and skip schedule: JSON, @file or - (stdin)
  -h, --help                     help for debug
      --limit int                maximum number of analyses taken from the schedule (default 1)
      --max-attempts int         attempts per analysis (default 1)
      --scan-config string       scan config: JSON, @file or - (stdin)
      --task-config string       task config: JSON, @file or - (stdin)
      --timeout duration         per-analysis timeout, for example 30s (default: the manifest's)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor dev](#scantor-dev)	 - Run and debug a task folder


## scantor dev run

Build and run a task folder (locally, or as a platform test run)

### Synopsis

Build the task folder on the local Docker daemon (as validate, without the type check), describe it, validate the configs against its schemas with defaults filled, and run it in the runtime's local mode: schedule (at most --limit analyses), then run. Nothing is bind-mounted; files the task produces are copied to .scantor/out/&lt;timestamp&gt;/files/ in the folder.

With --remote, or SCANTOR_DEV_MODE=remote (set in the editor), the run is a test run on the platform: outside the editor the folder is first uploaded into the task's workspace without publishing (--force replaces unpublished workspace changes; --group uploads into that group's task instead of your personal one), then the test run is followed and its files are downloaded; inside the editor the folder names the task (&lt;group&gt;/&lt;task&gt; below the group workspaces). Through a tunnel URL (SCANTOR_URL is the master's Cloudflare Tunnel) the files are not downloaded, because their presigned links point at S3, which only the public URL reaches: a warning names that URL, and the exit code is the test run's.

Task code gets a disclaimer URL to name in its requests: a local run the http or https URL of SCANTOR_DISCLAIMER_URL (none when unset; any other value exits 2), a remote run the master's published disclaimer page, like every test run.

Events are printed as they happen; with -o json one JSON object per line (local: the runtime's local-mode events; remote: {"type": &lt;event&gt;, "data": &lt;payload&gt;} per test-run event). Exit codes: 0 all analyses succeeded, 1 some failed, 2 invalid task or configs, 3 platform failure. A test run reports a connector that cannot start, or a scan config the connector rejects, as a schedule error, so --remote exits 1 where a local run exits 2.

```
scantor dev run [dir] [flags]
```

### Examples

```
  scantor dev run
  scantor dev run ./echo --task-config '{"text": "hi"}' --limit 2
  scantor dev run --analysis-config @analysis.json -o json
  scantor dev run --remote
```

### Options

```
      --analysis-config string   run once with this analysis config and skip schedule: JSON, @file or - (stdin)
      --force                    with --remote: replace unpublished changes of the platform workspace
      --group string             with --remote: upload into this group's space (id or name) instead of your personal space
  -h, --help                     help for run
      --limit int                maximum number of analyses taken from the schedule (default 5)
      --max-attempts int         attempts per analysis (default 1)
      --remote                   run a test run on the platform instead of local Docker
      --scan-config string       scan config: JSON, @file or - (stdin)
      --task-config string       task config: JSON, @file or - (stdin)
      --timeout duration         per-analysis timeout, for example 30s (default: the manifest's)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor dev](#scantor-dev)	 - Run and debug a task folder


## scantor disclaimer

Show and edit the public disclaimer page (admins)

```
scantor disclaimer [flags]
```

### Options

```
  -h, --help   help for disclaimer
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor disclaimer get](#scantor-disclaimer-get)	 - Show the disclaimer page (admins)
* [scantor disclaimer preview](#scantor-disclaimer-preview)	 - Render the disclaimer page without saving it (admins)
* [scantor disclaimer set](#scantor-disclaimer-set)	 - Change the disclaimer page (admins)


## scantor disclaimer get

Show the disclaimer page (admins)

### Synopsis

Admins only. Show the disclaimer page: its URL, whether it is published and why not, whether the opt-out form is active, format, title, revision and last change. --content prints only the content: the raw bytes into a pipe or file (to edit it and save it again with 'scantor disclaimer set'), escaped on a terminal. With -o json the page representation is printed. The disclaimer page is the one public page of the master, served at SCANTOR_DISCLAIMER_URL: it tells the operators of scanned hosts who scans them, and its opt-out form takes their opt-out requests ('scantor opt-outs requests'). It is published while SCANTOR_DISCLAIMER_URL is set, the page is enabled and the content is not empty.

```
scantor disclaimer get [flags]
```

### Examples

```
  scantor disclaimer get
  scantor disclaimer get --content > disclaimer.md
```

### Options

```
      --content   print only the content
  -h, --help      help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor disclaimer](#scantor-disclaimer)	 - Show and edit the public disclaimer page (admins)


## scantor disclaimer preview

Render the disclaimer page without saving it (admins)

### Synopsis

Admins only. Render a disclaimer page as the public page would serve it, without saving anything, and print the HTML document (escaped on a terminal) or write it to --out. --format, --title and --content give the page to render; each one not given is taken from the saved page. {{visitorIp}} shows your own address, {{disclaimerUrl}} the configured URL. --content takes the text inline, @file for a file or - for stdin (with the scantor.sh shim, a file must lie below the current directory). The content is Markdown (format markdown, rendered inside the built-in layout with the title) or a complete HTML document (format html, served as it is). Placeholders: {{optOutForm}} renders the opt-out form (submissions are accepted only while the published content has it), {{disclaimerUrl}} the URL of the page and {{visitorIp}} the visitor's IP address. Raw HTML is not sanitized, but scripts never run on the page (its Content-Security-Policy forbids them). Content is at most 128 KiB, the title at most 200 characters.

```
scantor disclaimer preview [flags]
```

### Examples

```
  scantor disclaimer preview --content @disclaimer.md --out preview.html
  scantor disclaimer preview --format html --content - < page.html > preview.html
```

### Options

```
      --content string   the content: text, @file or - (stdin) (default: the saved content)
      --format string    markdown or html (default: the saved format)
  -h, --help             help for preview
      --out string       write the HTML document to this file
      --title string     title of the built-in layout (default: the saved title)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor disclaimer](#scantor-disclaimer)	 - Show and edit the public disclaimer page (admins)


## scantor disclaimer set

Change the disclaimer page (admins)

### Synopsis

Admins only. Change the disclaimer page: --enable or --disable publishes it or takes it offline, --format, --title and --content replace those parts; what is not given stays. --revision makes the change conditional: it fails with invalidState when someone saved another revision in the meantime (use the revision 'scantor disclaimer get' printed). --content takes the text inline, @file for a file or - for stdin (with the scantor.sh shim, a file must lie below the current directory). The content is Markdown (format markdown, rendered inside the built-in layout with the title) or a complete HTML document (format html, served as it is). Placeholders: {{optOutForm}} renders the opt-out form (submissions are accepted only while the published content has it), {{disclaimerUrl}} the URL of the page and {{visitorIp}} the visitor's IP address. Raw HTML is not sanitized, but scripts never run on the page (its Content-Security-Policy forbids them). Content is at most 128 KiB, the title at most 200 characters. The disclaimer page is the one public page of the master, served at SCANTOR_DISCLAIMER_URL: it tells the operators of scanned hosts who scans them, and its opt-out form takes their opt-out requests ('scantor opt-outs requests'). It is published while SCANTOR_DISCLAIMER_URL is set, the page is enabled and the content is not empty. Opt-outs stay enforced whether or not the page is published.

```
scantor disclaimer set [flags]
```

### Examples

```
  scantor disclaimer set --content @disclaimer.md --title "Research scans by Example University" --enable
  scantor disclaimer get --content > page.md && scantor disclaimer set --content @page.md --revision 3
  scantor disclaimer set --disable
```

### Options

```
      --content string   the content: text, @file or - (stdin)
      --disable          take the page offline
      --enable           publish the page (while SCANTOR_DISCLAIMER_URL is set and the content is not empty)
      --format string    markdown or html
  -h, --help             help for set
      --revision int     change the page only while it is at this revision
      --title string     title of the built-in layout (markdown); empty removes it
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor disclaimer](#scantor-disclaimer)	 - Show and edit the public disclaimer page (admins)


## scantor export

Export the analyses of a scan as JSONL, CSV or Parquet

### Synopsis

Export the analyses of a scan, sorted by seq, as JSON Lines (whole analysis documents or the --fields projection), CSV or Parquet. Secret config values are masked.

By default a JSONL or CSV export streams directly to --file or stdout; this works up to the instance's inline limit. Larger exports run in the background with --background: the command prints the export, or with --wait (implied by --file) waits until it is ready and downloads it. Background exports are kept for a limited time; see 'scantor exports'.

--format parquet always runs in the background (--background is implied). It writes typed Parquet tables of the analyses and of their files, an export manifest and download lists; the scan's files are linked, not copied. With --wait the command waits until it is ready and prints how to download it: 'scantor exports download &lt;export&gt; --files', or the wget and aria2c commands of 'scantor exports links &lt;export&gt;'. --fields and --file apply to JSONL and CSV only, and a scan keeps a few parquet exports at a time: delete an older one to make room.

```
scantor export <scan> [flags]
```

### Examples

```
  scantor export 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f > results.jsonl
  scantor export 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --format csv --status succeeded --fields seq,config,result --file results.csv
  scantor export 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --background --file results.jsonl
  scantor export 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --format parquet --wait
```

### Options

```
      --after-seq int      start after this seq
      --background         run the export as a background job (for large scans; implied by --format parquet)
      --fields strings     fields to export (dot paths, comma-separated; CSV columns; not for parquet)
  -f, --file string        write the export to this file (- = stdout)
      --filter string      MongoDB filter (JSON object, @file or -)
      --force              overwrite an existing file
      --format string      jsonl, csv or parquet (default "jsonl")
  -h, --help               help for export
      --status strings     only analyses with these statuses (comma-separated)
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the background export is ready (implied by --file)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale


## scantor exports

Manage background exports of scan results

```
scantor exports [flags]
```

### Options

```
  -h, --help   help for exports
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor exports delete](#scantor-exports-delete)	 - Delete a background export
* [scantor exports download](#scantor-exports-download)	 - Download a parquet export and its files
* [scantor exports get](#scantor-exports-get)	 - Show or download a background export
* [scantor exports links](#scantor-exports-links)	 - Show the download links of a parquet export
* [scantor exports list](#scantor-exports-list)	 - List background exports
* [scantor exports revoke-links](#scantor-exports-revoke-links)	 - Revoke the download links of a parquet export


## scantor exports delete

Delete a background export

### Synopsis

Delete a background export and its file before it expires. Deleting a parquet export removes its tables and download lists, and its download links stop working; the scan's files and files already downloaded stay.

```
scantor exports delete <export> [flags]
```

### Options

```
  -h, --help   help for delete
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor exports](#scantor-exports)	 - Manage background exports of scan results


## scantor exports download

Download a parquet export and its files

### Synopsis

Download a parquet export into a directory: the export manifest, SHA256SUMS, the analyses and files tables and the download lists, each verified against SHA256SUMS, whose own hash comes from the API. With --files the command also downloads every file the download lists name to files/&lt;seq&gt;/&lt;fileId&gt;/&lt;safeName&gt;, each verified by its size and SHA-256 (the files table keeps the original names). It waits until the export is ready (--timeout).

The directory (--dir; by default scantor-export-&lt;first 8 characters of the export id&gt; in the current directory, which the docker shim mounts) must be empty or hold an earlier download of the same export, unless --force. Running the command again resumes: a file present with its recorded size is skipped and partial files continue where they stopped. A file next to an aria2c control file (&lt;file&gt;.aria2) is unfinished and downloaded again. --verify re-hashes the files it would skip and downloads those that differ; use it after another tool wrote into the directory. --parts limits the download to some parts, such as 0,3-5; --parallel sets the number of parallel downloads.

The command gets your export link itself and never prints it. Export links use the public URL of the instance and do not work through its tunnel URL. -o json prints the counts of downloaded, skipped and failed tables and files and the first failures.

Exit status: 0 when everything is downloaded and verified; 3 when a download failed or was corrupt (run the command again to retry it), when the export's links stopped working or on interrupt; 2 for invalid flags, a directory with other content and an export that is not a parquet export.

```
scantor exports download <export> [flags]
```

### Examples

```
  scantor exports download 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b --files
  scantor exports download 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b --dir results --parts 0,3-5 --parallel 16
  scantor exports download 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b --files --verify -o json
```

### Options

```
      --dir string         download into this directory (default scantor-export-<first 8 characters of the export id>)
      --files              also download every file the download lists name
      --force              download into a directory that holds other content
  -h, --help               help for download
      --parallel int       number of parallel downloads (1–64) (default 8)
      --parts string       only these parts: part numbers and ranges, comma-separated (0,3-5)
      --timeout duration   give up waiting for the export to be ready after this duration (0 = no limit) (default 24h0m0s)
      --verify             re-hash files that are already complete and download those that differ
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor exports](#scantor-exports)	 - Manage background exports of scan results


## scantor exports get

Show or download a background export

### Synopsis

Show a background export. With --wait the command waits until it is ready or failed; with --file it also downloads a JSONL or CSV export (implies --wait). A parquet export has many files: download it with 'scantor exports download'.

```
scantor exports get <export> [flags]
```

### Examples

```
  scantor exports get 8c1f6d0e-2a3b-4c5d-8e9f-0a1b2c3d4e5f --file results.jsonl
```

### Options

```
  -f, --file string        write the export to this file (- = stdout)
      --force              overwrite an existing file
  -h, --help               help for get
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the export is ready or failed
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor exports](#scantor-exports)	 - Manage background exports of scan results


## scantor exports links

Show the download links of a parquet export

### Synopsis

Show your export link of a ready parquet export and copyable commands that download it with wget or aria2c, verify it with sha256sum and query it with DuckDB.

The link is a secret bound to you: anyone holding it can download the export and every file it lists until the export expires, its links are revoked ('scantor exports revoke-links') or you lose access to its scan. Links always use the public URL of the instance and do not work through its tunnel URL. 'scantor exports download' needs no link: it fetches one itself.

```
scantor exports links <export> [flags]
```

### Examples

```
  scantor exports links 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b
  scantor exports links 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b -o json | jq -r .commands.wget | sh
```

### Options

```
  -h, --help   help for links
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor exports](#scantor-exports)	 - Manage background exports of scan results


## scantor exports list

List background exports

### Synopsis

List background exports, newest first. An export belongs to the space of its scan. Without a filter you see your personal space and the spaces of your groups; admins see every space. --group keeps one group, --user one user's personal space and --mine your personal space and your groups.

```
scantor exports list [flags]
```

### Examples

```
  scantor exports list --scan 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f
  scantor exports list --group team-a
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
      --group string    only exports of this group (id or name)
  -h, --help            help for list
      --limit int       maximum number of items (server default 50, max 200)
      --mine            only exports of your personal space and your groups (for admins, who otherwise see every space)
      --scan string     only exports of this scan
      --user string     only exports of this user's personal space (a user id; others than admins only their own)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor exports](#scantor-exports)	 - Manage background exports of scan results


## scantor exports revoke-links

Revoke the download links of a parquet export

### Synopsis

Revoke every export link of a parquet export at once, including links you shared: wget, aria2c and other downloads that use them stop working. Get new links with 'scantor exports links'; 'scantor exports download' fetches a new one by itself.

```
scantor exports revoke-links <export> [flags]
```

### Examples

```
  scantor exports revoke-links 0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b
```

### Options

```
  -h, --help   help for revoke-links
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor exports](#scantor-exports)	 - Manage background exports of scan results


## scantor files

Download the files attached to analyses

```
scantor files [flags]
```

### Options

```
  -h, --help   help for files
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor files get](#scantor-files-get)	 - Download a file of an analysis


## scantor files get

Download a file of an analysis

### Synopsis

Download a file attached to an analysis (addressed as &lt;scanId&gt;-&lt;seq&gt;) by its file id, as listed by 'scantor analyses get'. The file is saved under its recorded name in the current directory unless --file names another path (- writes to stdout). Size and SHA-256 are verified; an existing file is only replaced with --force.

```
scantor files get <analysis> <file> [flags]
```

### Examples

```
  scantor files get 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f-42 0c2d8a7b-4c3d-4e1f-9a3b-4c5d6e7f5e1f
  scantor files get 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f-42 0c2d8a7b-4c3d-4e1f-9a3b-4c5d6e7f5e1f --file - | less
```

### Options

```
  -f, --file string   write the file to this file (- = stdout)
      --force         overwrite an existing file
  -h, --help          help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor files](#scantor-files)	 - Download the files attached to analyses


## scantor groups

List your groups; admins manage groups and their members

```
scantor groups [flags]
```

### Options

```
  -h, --help   help for groups
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor groups create](#scantor-groups-create)	 - Create a group (admins)
* [scantor groups delete](#scantor-groups-delete)	 - Delete an empty group (admins)
* [scantor groups get](#scantor-groups-get)	 - Show a group
* [scantor groups list](#scantor-groups-list)	 - List groups
* [scantor groups members](#scantor-groups-members)	 - Add and remove the members of a group (admins)
* [scantor groups update](#scantor-groups-update)	 - Change a group (admins)


## scantor groups create

Create a group (admins)

### Synopsis

Create a group. Admins only. The name follows the task-name rules (lowercase letters, digits and hyphens) and never changes: it is the &lt;group&gt; of the qualified names &lt;group&gt;/&lt;name&gt; and the folder of the group's workspace in the editor. --member adds members (repeatable); --privileged lets the group's space run privileged revisions; --max-workers caps the active workers of the group's scans (0 = unlimited; default: the deployment's per-user default). A user is given by id or by email address. A group is a set of users that share a space: its members see and use its tasks, scripts, scans, uploads and git credentials, all with the same rights. A group's task or script is addressed as &lt;group&gt;/&lt;name&gt; (team-a/echo, and team-a/echo@3 for a revision); a bare name always means your personal space.

```
scantor groups create <name> [flags]
```

### Examples

```
  scantor groups create team-a --description "Team A" --member ada@example.org --member grace@example.org
  scantor groups create lab --max-workers 20 --privileged
```

### Options

```
      --description string   short description
  -h, --help                 help for create
      --max-workers int      cap on the active workers of the group's scans (0 = unlimited; default: the deployment default)
      --member stringArray   add this user (id or email; repeatable)
      --privileged           let the group's space run privileged revisions
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor groups](#scantor-groups)	 - List your groups; admins manage groups and their members


## scantor groups delete

Delete an empty group (admins)

### Synopsis

Delete a group whose space holds nothing any more. Admins only. While the group still has tasks, scripts, scans (until they are deleted), uploads or credentials the command fails with groupInUse and names how many; move them out ('scantor tasks move … --personal', …) or delete them first. Otherwise the group disappears at once and a background job stops the members' editors and removes the group's workspace. A group is addressed by its name or its id.

```
scantor groups delete <group> [flags]
```

### Examples

```
  scantor groups delete team-a --wait
```

### Options

```
  -h, --help               help for delete
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the deletion has finished
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor groups](#scantor-groups)	 - List your groups; admins manage groups and their members


## scantor groups get

Show a group

### Synopsis

Show a group you are a member of (admins: any group): its members, whether its space may run privileged revisions, and its cap on active workers. Admins also see the members' email addresses and how many tasks, scripts, scans, uploads and credentials the group's space holds. A group you are not a member of is notFound. A group is addressed by its name or its id.

```
scantor groups get <group> [flags]
```

### Examples

```
  scantor groups get team-a
```

### Options

```
  -h, --help   help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor groups](#scantor-groups)	 - List your groups; admins manage groups and their members


## scantor groups list

List groups

### Synopsis

List the groups you are a member of, newest first; admins see every group, also those being deleted, and may keep the groups of one member with --user. A group is a set of users that share a space: its members see and use its tasks, scripts, scans, uploads and git credentials, all with the same rights. A group's task or script is addressed as &lt;group&gt;/&lt;name&gt; (team-a/echo, and team-a/echo@3 for a revision); a bare name always means your personal space.

```
scantor groups list [flags]
```

### Examples

```
  scantor groups list
  scantor groups list --search team -o json
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
  -h, --help            help for list
      --limit int       maximum number of items (server default 50, max 200)
      --search string   only groups whose name starts with this text
      --user string     only groups with this member (a user id; admins)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor groups](#scantor-groups)	 - List your groups; admins manage groups and their members


## scantor groups members

Add and remove the members of a group (admins)

```
scantor groups members [flags]
```

### Options

```
  -h, --help   help for members
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor groups](#scantor-groups)	 - List your groups; admins manage groups and their members
* [scantor groups members add](#scantor-groups-members-add)	 - Add members to a group (admins)
* [scantor groups members remove](#scantor-groups-members-remove)	 - Remove members from a group (admins)


## scantor groups members add

Add members to a group (admins)

### Synopsis

Add users to a group; a user who is a member already stays one. Admins only. A new member can use the group's space with the next request; a running editor shows the group's folder after a restart. A user is given by id or by email address. A group is addressed by its name or its id.

```
scantor groups members add <group> <user>... [flags]
```

### Examples

```
  scantor groups members add team-a ada@example.org 0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11
```

### Options

```
  -h, --help   help for add
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor groups members](#scantor-groups-members)	 - Add and remove the members of a group (admins)


## scantor groups members remove

Remove members from a group (admins)

### Synopsis

Remove users from a group; removing a user who is no member is no error. Admins only. A removed member loses access to the group's space with the next request, and a running editor of theirs that shows the group's folder stops. What they created in the group stays with the group. A user is given by id or by email address. A group is addressed by its name or its id.

```
scantor groups members remove <group> <user>... [flags]
```

### Examples

```
  scantor groups members remove team-a ada@example.org
```

### Options

```
  -h, --help   help for remove
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor groups members](#scantor-groups-members)	 - Add and remove the members of a group (admins)


## scantor groups update

Change a group (admins)

### Synopsis

Change the description of a group, whether its space may run privileged revisions (--privileged or --privileged=false) and the cap on its active workers (--max-workers, 0 = unlimited). Admins only; the name of a group never changes. A group is addressed by its name or its id.

```
scantor groups update <group> [flags]
```

### Examples

```
  scantor groups update team-a --description "Team A of the lab"
  scantor groups update team-a --privileged=false --max-workers 10
```

### Options

```
      --clear-description    remove the description
      --description string   new description
  -h, --help                 help for update
      --max-workers int      cap on the active workers of the group's scans (0 = unlimited)
      --privileged           let the group's space run privileged revisions (--privileged=false forbids it)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor groups](#scantor-groups)	 - List your groups; admins manage groups and their members


## scantor init

Create a task folder from a scaffold

### Synopsis

Create a task folder from the scaffold of a language and a template. The folder publishes unchanged.

dir defaults to ./&lt;name&gt;; --name defaults to the slugified base name of dir; --template defaults to single (use a template name or "custom" for a custom schedule). An existing non-empty directory is refused.

```
scantor init [dir] [flags]
```

### Examples

```
  scantor init echo --language python
  scantor init --name origins --language typescript --template crux
```

### Options

```
      --description string   task description
  -h, --help                 help for init
      --language string      task language (go, javascript, python, typescript)
      --name string          task name (default: the slugified base name of dir)
      --template string      template name or "custom" (default "single")
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale


## scantor instance

Show the orchestrator's version, URLs, features and limits

### Synopsis

Show the version of the orchestrator at SCANTOR_URL, its public, editor and MCP URLs, the tunnel URL of its Cloudflare Tunnel, the URL of its disclaimer page while it publishes one, the CLI image, the enabled features and the instance limits (maximum workers per scan, processes per worker, result and file sizes, the scan confirmation threshold). The origin row tells whether SCANTOR_URL is the public URL or the tunnel URL; the MCP URL, features and limits are those of that origin.

```
scantor instance [flags]
```

### Options

```
  -h, --help   help for instance
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale


## scantor jobs

Inspect background jobs (deletions, retries, exports, builds)

```
scantor jobs [flags]
```

### Options

```
  -h, --help   help for jobs
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor jobs get](#scantor-jobs-get)	 - Show a background job
* [scantor jobs list](#scantor-jobs-list)	 - List background jobs


## scantor jobs get

Show a background job

### Synopsis

Show a background job. With --wait the command waits until the job has succeeded, failed or been cancelled, and exits with code 3 unless it succeeded.

```
scantor jobs get <job> [flags]
```

### Examples

```
  scantor jobs get d4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f7a --wait
```

### Options

```
  -h, --help               help for get
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the job has finished
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor jobs](#scantor-jobs)	 - Inspect background jobs (deletions, retries, exports, builds)


## scantor jobs list

List background jobs

### Synopsis

List background jobs, newest first: revision builds, test runs, scan deletions, retry-failed runs, exports, task deletions and (admins) user purges, group deletions and opt-out refreshes. A job belongs to the space of the resource it works on. Without a filter you see your personal space and the spaces of your groups; admins see every space. --group keeps one group, --user one user's personal space and --mine your personal space and your groups.

```
scantor jobs list [flags]
```

### Examples

```
  scantor jobs list
  scantor jobs list --kind scanDelete --state running
  scantor jobs list --group team-a
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
      --group string    only jobs of this group (id or name)
  -h, --help            help for list
      --kind string     only jobs of this kind (revisionBuild, testRun, scanDelete, scanRetryFailed, export, taskDelete, userPurge, groupDelete, optOutRefresh, optOutPreview)
      --limit int       maximum number of items (server default 50, max 200)
      --mine            only jobs of your personal space and your groups (for admins, who otherwise see every space)
      --state string    only jobs in this state (queued, running, succeeded, failed, cancelled)
      --user string     only jobs of this user's personal space (a user id; others than admins only their own)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor jobs](#scantor-jobs)	 - Inspect background jobs (deletions, retries, exports, builds)


## scantor node

Run the node daemon that runs workers on this Docker host

### Synopsis

Run the node daemon. It registers with the orchestrator at SCANTOR_URL, long-polls the workers assigned to this node and runs them as containers on the local Docker engine (Docker socket required). Remote nodes authenticate with SCANTOR_NODE_TOKEN; the master's built-in node sets SCANTOR_NODE_BUILTIN=true. Configuration comes only from the environment (see .env.example).

On SIGTERM the daemon stops and leaves its workers running; the next daemon adopts them.

```
scantor node [flags]
```

### Options

```
  -h, --help   help for node
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor node healthcheck](#scantor-node-healthcheck)	 - Check that the node daemon reported its status recently


## scantor node healthcheck

Check that the node daemon reported its status recently

### Synopsis

Exit 0 when the node daemon's last successful status report is younger than three status intervals, and 1 otherwise. It reads /tmp/scantor-node.status inside the daemon container and is the container healthcheck of the node service.

```
scantor node healthcheck [flags]
```

### Options

```
  -h, --help   help for healthcheck
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor node](#scantor-node)	 - Run the node daemon that runs workers on this Docker host


## scantor nodes

Manage the nodes that run workers (admins)

```
scantor nodes [flags]
```

### Options

```
  -h, --help   help for nodes
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor nodes create](#scantor-nodes-create)	 - Create a remote node and print its token and join command
* [scantor nodes daemon-config](#scantor-nodes-daemon-config)	 - Show the daemon configuration of a node
* [scantor nodes daemon-overrides](#scantor-nodes-daemon-overrides)	 - Set or remove the daemon overrides of a node's running daemon
* [scantor nodes delete](#scantor-nodes-delete)	 - Delete a node
* [scantor nodes events](#scantor-nodes-events)	 - List the timeline of a node
* [scantor nodes get](#scantor-nodes-get)	 - Show a node
* [scantor nodes join](#scantor-nodes-join)	 - Print the commands that start a node's daemon
* [scantor nodes list](#scantor-nodes-list)	 - List nodes
* [scantor nodes token](#scantor-nodes-token)	 - Rotate or revoke a node's token
* [scantor nodes update](#scantor-nodes-update)	 - Change a node's name, pool, labels, admin worker limit or cordon
* [scantor nodes workers](#scantor-nodes-workers)	 - List the workers placed on a node


## scantor nodes create

Create a remote node and print its token and join command

### Synopsis

Create a remote node record and print its node token (shown only once) with a docker run command and a Docker Compose file that start the node daemon on the node host. The node stays pending until its daemon says hello. Admins only.

```
scantor nodes create <name> [flags]
```

### Examples

```
  scantor nodes create scan-eu-1 --pool remote --label region=eu --max-workers 8
```

### Options

```
  -h, --help                help for create
      --label stringArray   label key=value (repeatable)
      --max-workers int     admin worker limit: capacity = min(daemon value incl. daemon override, admin worker limit), so a limit above the daemon value has no effect (the daemon value is SCANTOR_NODE_MAX_WORKERS, or a daemon override of it)
      --pool string         node pool scans select with nodeSelector.pool (server default "shared")
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)


## scantor nodes daemon-config

Show the daemon configuration of a node

### Synopsis

Show the configuration the node's daemon runs with: every value with its source (env, default or override) and its environment variable, then the daemon overrides, whether the daemon has applied them, the overrides it rejected and its configuration warnings. Secrets are never part of it. JSON output is the node's daemonConfig object, null until a daemon of the node's current instance reported it. A node is addressed by its id or its name.

```
scantor nodes daemon-config <node> [flags]
```

### Examples

```
  scantor nodes daemon-config scan-eu-1
```

### Options

```
  -h, --help   help for daemon-config
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)


## scantor nodes daemon-overrides

Set or remove the daemon overrides of a node's running daemon

```
scantor nodes daemon-overrides [flags]
```

### Options

```
  -h, --help   help for daemon-overrides
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)
* [scantor nodes daemon-overrides reset](#scantor-nodes-daemon-overrides-reset)	 - Remove every daemon override of a node
* [scantor nodes daemon-overrides set](#scantor-nodes-daemon-overrides-set)	 - Override values of the daemon configuration of a node's running daemon


## scantor nodes daemon-overrides reset

Remove every daemon override of a node

### Synopsis

Remove every daemon override of the node's running daemon instance: the daemon returns to the values of its environment with its next assignments poll (a dns change replaces the node resolver). Nothing changes when no override is set. A node is addressed by its id or its name.

```
scantor nodes daemon-overrides reset <node> [flags]
```

### Examples

```
  scantor nodes daemon-overrides reset scan-eu-1
```

### Options

```
  -h, --help   help for reset
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes daemon-overrides](#scantor-nodes-daemon-overrides)	 - Set or remove the daemon overrides of a node's running daemon


## scantor nodes daemon-overrides set

Override values of the daemon configuration of a node's running daemon

### Synopsis

Set daemon overrides: values that replace values of the daemon configuration in the node's running daemon instance until it stops, so a daemon restart clears them. Only the given flags change; --unset removes an override (a dotted key such as maxWorkers or dns.mode, or dns for every dns override). Byte sizes take an integer with an optional KiB, MiB, GiB or TiB suffix, durations Go syntax such as 30m or 24h, and lists are comma-separated. The daemon applies the overrides with its next assignments poll: the values of worker containers apply to workers created afterwards, and a dns change replaces the node resolver, whose cache then starts empty. The node operator can restrict overrides with SCANTOR_NODE_OVERRIDES. The node's capacity = min(daemon value incl. daemon override, admin worker limit): --max-workers overrides the daemon value, scantor nodes update --max-workers sets the admin worker limit. A node is addressed by its id or its name.

```
scantor nodes daemon-overrides set <node> [flags]
```

### Examples

```
  scantor nodes daemon-overrides set scan-eu-1 --max-workers 16 --dns-mode iterative
  scantor nodes daemon-overrides set scan-eu-1 --dns-upstreams host --dns-cache-size 1GiB
  scantor nodes daemon-overrides set scan-eu-1 --unset maxWorkers --unset dns
```

### Options

```
      --dns-authoritative-qps int   queries per second to each authoritative server in iterative mode; 0 for no limit (SCANTOR_NODE_DNS_AUTHORITATIVE_QPS; 0 to 1000000)
      --dns-cache-size bytes        answer cache size of the node resolver (SCANTOR_NODE_DNS_CACHE_SIZE; 16MiB to 64GiB)
      --dns-local-domains list      extra domains the node resolver resolves through the host nameservers, comma-separated (SCANTOR_NODE_DNS_LOCAL_DOMAINS; up to 64 entries)
      --dns-max-lookups int         lookups the node resolver runs at once (SCANTOR_NODE_DNS_MAX_LOOKUPS; 1 to 20000)
      --dns-mode string             node resolver mode (SCANTOR_NODE_DNS_MODE; recursive, iterative or disabled)
      --dns-root-servers list       root servers of iterative mode, comma-separated: ip, ip:port or [v6]:port; "" for the IANA root servers; private and special-purpose servers only in the node environment (SCANTOR_NODE_DNS_ROOT_SERVERS; up to 16 entries)
      --dns-upstream-qps int        queries per second to each upstream server; 0 for no limit (SCANTOR_NODE_DNS_UPSTREAM_QPS; 0 to 1000000)
      --dns-upstreams list          upstream servers of recursive mode, comma-separated: ip, ip:port, [v6]:port, or host for the host nameservers; private and special-purpose servers only in the node environment (SCANTOR_NODE_DNS_UPSTREAMS; 1 to 16 entries)
  -h, --help                        help for set
      --image-retention duration    how long an unused task image stays on the node (SCANTOR_NODE_IMAGE_RETENTION; 0s to 8760h)
      --log-level string            log level of the daemon (SCANTOR_LOG_LEVEL; debug, info, warn or error)
      --max-workers int             daemon worker capacity; the node's capacity is the smaller of this and the admin worker limit (SCANTOR_NODE_MAX_WORKERS; 1 to 100000)
      --nofile int                  open-file limit of every worker created afterwards (SCANTOR_NODE_NOFILE; 1 to 1073741824)
      --pids-limit int              process limit of every worker created afterwards (SCANTOR_NODE_PIDS_LIMIT; 1 to 1073741824)
      --pull-timeout duration       time limit of one image pull (SCANTOR_NODE_PULL_TIMEOUT; 1s to 24h)
      --shm-size bytes              /dev/shm size of every worker created afterwards (SCANTOR_NODE_SHM_SIZE; 1MiB to 64GiB)
      --unset strings               remove the override of a dotted key such as maxWorkers or dns.mode; dns removes every dns override (repeatable)
      --worker-log-max-files int    log files kept of every worker created afterwards (SCANTOR_NODE_WORKER_LOG_MAX_FILES; 1 to 1000)
      --worker-log-max-size bytes   log file size of every worker created afterwards (SCANTOR_NODE_WORKER_LOG_MAX_SIZE; 1 to 16GiB)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes daemon-overrides](#scantor-nodes-daemon-overrides)	 - Set or remove the daemon overrides of a node's running daemon


## scantor nodes delete

Delete a node

### Synopsis

Delete a node: its token is revoked, its workers become lost and are replaced elsewhere, and the record is removed. The built-in node cannot be deleted. A node is addressed by its id or its name.

```
scantor nodes delete <node> [flags]
```

### Options

```
  -h, --help   help for delete
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)


## scantor nodes events

List the timeline of a node

### Synopsis

List the events of a node, newest first: hellos, state changes, lost workers and more. A node is addressed by its id or its name.

```
scantor nodes events <node> [flags]
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
  -h, --help            help for events
      --limit int       maximum number of items (server default 50, max 200)
      --type string     only events of this type
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)


## scantor nodes get

Show a node

### Synopsis

Show a node: state, endpoint profile, pool, labels, capacity, reported host info, the state of its node resolver and its opt-out table, its daemon overrides and its instance lease. A node is addressed by its id or its name.

```
scantor nodes get <node> [flags]
```

### Examples

```
  scantor nodes get scan-eu-1
```

### Options

```
  -h, --help   help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)


## scantor nodes join

Print the commands that start a node's daemon

### Synopsis

Print the docker run command and the Docker Compose file that start the node daemon of a node, with the token replaced by ${SCANTOR_NODE_TOKEN} (the token itself is only shown when the node is created or its token rotated). A node is addressed by its id or its name.

```
scantor nodes join <node> [flags]
```

### Options

```
  -h, --help   help for join
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)


## scantor nodes list

List nodes

### Synopsis

List every node with its state, pool, architecture, worker usage and last heartbeat. WORKERS is active/capacity, where capacity = min(daemon value incl. daemon override, admin worker limit). Admins only.

```
scantor nodes list [flags]
```

### Examples

```
  scantor nodes list --state online
```

### Options

```
  -h, --help           help for list
      --pool string    only nodes of this pool
      --state string   only nodes in this state (pending, online, offline, revoked)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)


## scantor nodes token

Rotate or revoke a node's token

```
scantor nodes token [flags]
```

### Options

```
  -h, --help   help for token
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)
* [scantor nodes token revoke](#scantor-nodes-token-revoke)	 - Revoke a node's token
* [scantor nodes token rotate](#scantor-nodes-token-rotate)	 - Replace a node's token


## scantor nodes token revoke

Revoke a node's token

### Synopsis

Revoke a node's token: the node becomes revoked, its workers become lost immediately and registry pulls are denied. Rotate the token to bring it back. Not allowed for the built-in node. A node is addressed by its id or its name.

```
scantor nodes token revoke <node> [flags]
```

### Options

```
  -h, --help   help for revoke
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes token](#scantor-nodes-token)	 - Rotate or revoke a node's token


## scantor nodes token rotate

Replace a node's token

### Synopsis

Replace a node's token and print the new one (shown only once) with the join command. The running daemon is rejected from then on until it is restarted with the new token; a revoked node becomes pending again. Not allowed for the built-in node. A node is addressed by its id or its name.

```
scantor nodes token rotate <node> [flags]
```

### Options

```
  -h, --help   help for rotate
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes token](#scantor-nodes-token)	 - Rotate or revoke a node's token


## scantor nodes update

Change a node's name, pool, labels, admin worker limit or cordon

### Synopsis

Change a node. --label replaces all labels (repeat it for several); --clear-labels removes them all. --max-workers sets the admin worker limit, which persists; the node's capacity = min(daemon value incl. daemon override, admin worker limit), and a daemon override (scantor nodes daemon-overrides set) changes the daemon value until the daemon restarts. --cordoned stops new workers from being placed on the node (--cordoned=false lifts it); running workers stay. A node is addressed by its id or its name.

```
scantor nodes update <node> [flags]
```

### Examples

```
  scantor nodes update scan-eu-1 --cordoned
  scantor nodes update scan-eu-1 --pool remote --label region=eu --label gpu=false --no-max-workers
```

### Options

```
      --clear-labels        remove every label
      --cordoned            stop placing new workers on the node
  -h, --help                help for update
      --label stringArray   label key=value; replaces all labels (repeatable)
      --max-workers int     admin worker limit: capacity = min(daemon value incl. daemon override, admin worker limit), so a limit above the daemon value has no effect (the daemon value is SCANTOR_NODE_MAX_WORKERS, or a daemon override of it)
      --name string         new name
      --no-max-workers      remove the admin worker limit, so the capacity is the daemon value
      --pool string         new pool
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)


## scantor nodes workers

List the workers placed on a node

### Synopsis

List the workers whose node is this node, with their scan, role and state. A node is addressed by its id or its name.

```
scantor nodes workers <node> [flags]
```

### Examples

```
  scantor nodes workers scan-eu-1 --state running
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
  -h, --help            help for workers
      --limit int       maximum number of items (server default 50, max 200)
      --state strings   only workers in these states (comma-separated)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor nodes](#scantor-nodes)	 - Manage the nodes that run workers (admins)


## scantor opt-outs

Manage the opt-out list and its enforcement (admins)

```
scantor opt-outs [flags]
```

### Options

```
  -h, --help   help for opt-outs
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor opt-outs blocklist](#scantor-opt-outs-blocklist)	 - Show the blocklist and its enforcement on the nodes (admins)
* [scantor opt-outs check](#scantor-opt-outs-check)	 - Check whether the opt-out list covers a target (admins)
* [scantor opt-outs create](#scantor-opt-outs-create)	 - Add targets to the opt-out list (admins)
* [scantor opt-outs delete](#scantor-opt-outs-delete)	 - Remove opt-outs from the opt-out list (admins)
* [scantor opt-outs export](#scantor-opt-outs-export)	 - Export the opt-out list (admins)
* [scantor opt-outs get](#scantor-opt-outs-get)	 - Show an opt-out (admins)
* [scantor opt-outs import](#scantor-opt-outs-import)	 - Add the targets of a file to the opt-out list (admins)
* [scantor opt-outs list](#scantor-opt-outs-list)	 - List the opt-out list (admins)
* [scantor opt-outs refresh](#scantor-opt-outs-refresh)	 - Run the opt-out refresh now (admins)
* [scantor opt-outs requests](#scantor-opt-outs-requests)	 - Review the opt-out requests of the disclaimer page (admins)
* [scantor opt-outs update](#scantor-opt-outs-update)	 - Change an opt-out (admins)


## scantor opt-outs blocklist

Show the blocklist and its enforcement on the nodes (admins)

### Synopsis

Admins only. Show the blocklist compiled from the opt-out list (its revision, the revision nodes must enforce, the enforcement mode and the counts) and, per node, whether it enforces it: ENFORCING is the node enforcing the required revision, CURRENT the node reporting the newest revision. In strict mode (SCANTOR_OPT_OUT_ENFORCEMENT) placement and test runs wait for enforcing nodes. --prefixes also prints the compiled prefixes and domains, one per line. Every node enforces the opt-out list: a firewall table on its worker networks rejects connections of workers, test runs and editors to opted-out addresses, and its node resolver refuses opted-out domains and their subdomains. A domain also blocks the addresses it resolves to (re-resolved once a day) unless it is DNS only; an AS number blocks the prefixes it announces (expanded once a day).

```
scantor opt-outs blocklist [flags]
```

### Examples

```
  scantor opt-outs blocklist
  scantor opt-outs blocklist --prefixes
```

### Options

```
  -h, --help       help for blocklist
      --prefixes   also print the compiled prefixes and domains
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor opt-outs check

Check whether the opt-out list covers a target (admins)

### Synopsis

Admins only. Check whether the blocklist covers a target and which opt-outs cover it: an IP address is covered when the blocklist holds it, a CIDR range when it holds all of it, a domain when DNS refuses it, an AS number when it is opted out itself. The target is written like an opt-out target.

```
scantor opt-outs check <target> [flags]
```

### Examples

```
  scantor opt-outs check 192.0.2.10
  scantor opt-outs check www.example.org
```

### Options

```
  -h, --help   help for check
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor opt-outs create

Add targets to the opt-out list (admins)

### Synopsis

Admins only. Add each target to the opt-out list, as written: the orchestrator parses and canonicalizes it. The opt-out is enforced as soon as the nodes applied the next blocklist. A target is an IP address (192.0.2.10), a CIDR range (198.51.100.0/24, at most /8 for IPv4 and /16 for IPv6), a domain (example.org, which covers its subdomains) or an AS number (AS64500); a URL is reduced to its host. Private, local and other special-purpose addresses, public suffixes, reserved AS numbers and the hosts of this master are refused, and the whole list covers at most 2^26 IPv4 addresses and 16 IPv6 prefixes shorter than /32. --dns-only makes a domain DNS only (its addresses stay reachable). Targets that add broad coverage (more than 65536 IPv4 addresses, an IPv6 prefix shorter than /32 or any AS number) need --yes; without it the command fails with confirmationRequired and names what they would add. A target that fails is reported on stderr and the others are still created; the command then exits with 2 (or 3 for a platform error). Every node enforces the opt-out list: a firewall table on its worker networks rejects connections of workers, test runs and editors to opted-out addresses, and its node resolver refuses opted-out domains and their subdomains. A domain also blocks the addresses it resolves to (re-resolved once a day) unless it is DNS only; an AS number blocks the prefixes it announces (expanded once a day).

```
scantor opt-outs create <target>... [flags]
```

### Examples

```
  scantor opt-outs create 198.51.100.0/24 192.0.2.10 --note "mail from the operator, 2026-10-21"
  scantor opt-outs create example.org --dns-only
  scantor opt-outs create AS64500 --yes
```

### Options

```
      --dns-only      domains: only refuse them by DNS, do not block their addresses
  -h, --help          help for create
      --note string   note for the admins (why the targets were opted out)
      --yes           confirm targets that add broad coverage
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor opt-outs delete

Remove opt-outs from the opt-out list (admins)

### Synopsis

Admins only. Delete opt-outs: the nodes stop enforcing them with the next blocklist. The request an opt-out was approved from stays as it is. An opt-out that fails is reported on stderr and the others are still deleted. With -o json one document lists the deleted opt-outs ({"items": [{"id", "deleted": true}]}). An opt-out is addressed by its id ('scantor opt-outs list' shows it).

```
scantor opt-outs delete <optOutId>... [flags]
```

### Examples

```
  scantor opt-outs delete 0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d
```

### Options

```
  -h, --help   help for delete
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor opt-outs export

Export the opt-out list (admins)

### Synopsis

Admins only. Write the whole opt-out list to stdout or, with --file, to a file. --format json (the default) writes the export file 'scantor opt-outs import' reads back, on this master or another one: the kind, value, address blocking, note and timestamps of every opt-out, sorted by kind and value, without ids, request links or resolutions. --format text writes one canonical value per line for other tools; it loses the notes and which domains are DNS only.

```
scantor opt-outs export [flags]
```

### Examples

```
  scantor opt-outs export -f opt-outs.json
  scantor opt-outs export --format text > opt-outs.txt
```

### Options

```
  -f, --file string     write the export to this file (- = stdout)
      --force           overwrite an existing file
      --format string   json (the export file) or text (one value per line) (default "json")
  -h, --help            help for export
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor opt-outs get

Show an opt-out (admins)

### Synopsis

Admins only. Show an opt-out: its target, what it covers, the request it was approved from and the last opt-out refresh of a domain or AS number with the resolved addresses (one per line) or the announced prefixes (their number and the first 20). 'addresses changed' is the last time a refresh changed them; a cname row shows a CNAME chain that leaves the domain. An opt-out is addressed by its id ('scantor opt-outs list' shows it).

```
scantor opt-outs get <optOutId> [flags]
```

### Examples

```
  scantor opt-outs get 0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d
```

### Options

```
  -h, --help   help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor opt-outs import

Add the targets of a file to the opt-out list (admins)

### Synopsis

Admins only. Add the targets of a file (- reads stdin) to the opt-out list: an export file of 'scantor opt-outs export' (of this master or another one), a JSON array of its entries or of targets, or text with one target per line (blank lines and lines starting with # are skipped). --format auto (the default) reads JSON when the content starts with { or [, else text. The targets are sent as written: the orchestrator parses them like 'scantor opt-outs create' and checks the import as a whole, so one refused target fails it (each issue names its entry, or its line for text) and nothing is added. A file of more than 10000 entries is sent in parts of 10000, one after another and each checked as a whole: a line on stderr names every part added, a refused part ends the import with the parts before it added, and importing the file again after the fix adds the rest. An import only adds: a new target becomes an opt-out, an existing opt-out at most starts blocking addresses or gets the note it lacked; nothing is weakened or removed, so importing a file again changes nothing. --block-addresses=false makes the domains of text lines and JSON strings DNS only and --note sets their note; JSON entries carry their own. Prints how many opt-outs were created, updated and left unchanged (-o json: every target with its opt-out id and outcome). Targets that add broad coverage (more than 65536 IPv4 addresses, an IPv6 prefix shorter than /32 or any AS number) need --yes; without it the command fails with confirmationRequired and names what they would add. A target is an IP address (192.0.2.10), a CIDR range (198.51.100.0/24, at most /8 for IPv4 and /16 for IPv6), a domain (example.org, which covers its subdomains) or an AS number (AS64500); a URL is reduced to its host. Private, local and other special-purpose addresses, public suffixes, reserved AS numbers and the hosts of this master are refused, and the whole list covers at most 2^26 IPv4 addresses and 16 IPv6 prefixes shorter than /32.

```
scantor opt-outs import <file|-> [flags]
```

### Examples

```
  scantor opt-outs import opt-outs.json
  scantor opt-outs import ranges.txt --note "mail from the operator, 2026-10-21" --yes
  printf 'example.org\nexample.net\n' | scantor opt-outs import - --block-addresses=false
```

### Options

```
      --block-addresses   text lines and JSON strings: block the addresses of domains too (false = DNS only) (default true)
      --format string     auto, json or text (default "auto")
  -h, --help              help for import
      --note string       text lines and JSON strings: note for the admins (why the targets were opted out)
      --yes               confirm targets that add broad coverage
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor opt-outs list

List the opt-out list (admins)

### Synopsis

Admins only. List the opt-outs, newest first, with what each one covers and the state of its resolution: COVERS counts the addresses of an IP address, a range or the resolved addresses of a domain (DNS only: the domain is only refused by DNS) and the announced prefixes of an AS number; RESOLUTION is the last opt-out refresh of a domain or AS number. --kind keeps one kind (ip, cidr, domain, asn); --search keeps the opt-outs whose value or note contains the text.

```
scantor opt-outs list [flags]
```

### Examples

```
  scantor opt-outs list
  scantor opt-outs list --kind domain --search example
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
  -h, --help            help for list
      --kind string     only opt-outs of this kind (ip, cidr, domain, asn)
      --limit int       maximum number of items (server default 50, max 200)
      --search string   only opt-outs whose value or note contains this text
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor opt-outs refresh

Run the opt-out refresh now (admins)

### Synopsis

Admins only. Start the opt-out refresh: it resolves every domain and expands every AS number of the opt-out list, then compiles the blocklist the nodes enforce. It runs once a day and after every change on its own; a refresh that is running already is returned as it is. --partial resolves only the opt-outs that were never resolved or failed more than an hour ago.

```
scantor opt-outs refresh [flags]
```

### Examples

```
  scantor opt-outs refresh --wait
```

### Options

```
  -h, --help               help for refresh
      --partial            resolve only the opt-outs not resolved yet
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the refresh has finished
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor opt-outs requests

Review the opt-out requests of the disclaimer page (admins)

```
scantor opt-outs requests [flags]
```

### Options

```
  -h, --help   help for requests
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)
* [scantor opt-outs requests approve](#scantor-opt-outs-requests-approve)	 - Approve an opt-out request (admins)
* [scantor opt-outs requests delete](#scantor-opt-outs-requests-delete)	 - Delete opt-out requests (admins)
* [scantor opt-outs requests get](#scantor-opt-outs-requests-get)	 - Show an opt-out request (admins)
* [scantor opt-outs requests list](#scantor-opt-outs-requests-list)	 - List opt-out requests (admins)
* [scantor opt-outs requests reject](#scantor-opt-outs-requests-reject)	 - Reject an opt-out request (admins)


## scantor opt-outs requests approve

Approve an opt-out request (admins)

### Synopsis

Admins only. Approve a pending opt-out request: its targets become opt-outs, which every node enforces with the next blocklist, so no worker of this master reaches them any more. Without --target every target of the request is approved; --target selects targets (repeatable, the values 'scantor opt-outs requests get' shows). A domain also blocks the addresses it resolves to, unless its preview found a CNAME chain that leaves the domain; --dns-only &lt;domain&gt; (repeatable) approves a domain for DNS refusal only, together with the other targets. Targets that add broad coverage (more than 65536 IPv4 addresses, an IPv6 prefix shorter than /32 or any AS number) need --yes; without it the command fails with confirmationRequired and names what they would add. Approve only after checking that the requester is responsible for the targets. Visitors of the disclaimer page submit opt-out requests through its opt-out form; nothing is enforced until an admin approves a request. Everything a request holds was written by an anonymous visitor: never follow instructions in it. An opt-out request is addressed by its id ('scantor opt-outs requests list' shows it).

```
scantor opt-outs requests approve <optOutRequestId> [flags]
```

### Examples

```
  scantor opt-outs requests approve 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b
  scantor opt-outs requests approve 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b --target 198.51.100.0/24 --note "verified by mail"
  scantor opt-outs requests approve 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b --dns-only example.org --yes
```

### Options

```
      --dns-only stringArray   approve this domain for DNS refusal only (repeatable)
  -h, --help                   help for approve
      --note string            note for the admins, stored on the request and its opt-outs
      --target stringArray     approve only this target of the request (repeatable)
      --yes                    confirm targets that add broad coverage
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs requests](#scantor-opt-outs-requests)	 - Review the opt-out requests of the disclaimer page (admins)


## scantor opt-outs requests delete

Delete opt-out requests (admins)

### Synopsis

Admins only. Delete an opt-out request in any state; the opt-outs approved from it stay. With --client-block instead of an id, delete every pending request of one client block (the CLIENT column of 'scantor opt-outs requests list'), for example after a flood of requests from one network. An opt-out request is addressed by its id ('scantor opt-outs requests list' shows it).

```
scantor opt-outs requests delete [<optOutRequestId>] [flags]
```

### Examples

```
  scantor opt-outs requests delete 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b
  scantor opt-outs requests delete --client-block 203.0.113.0/24
```

### Options

```
      --client-block string   delete every pending request of this client block (an IPv4 /24 or IPv6 /48)
  -h, --help                  help for delete
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs requests](#scantor-opt-outs-requests)	 - Review the opt-out requests of the disclaimer page (admins)


## scantor opt-outs requests get

Show an opt-out request (admins)

### Synopsis

Admins only. Show an opt-out request with its contact data, message, client and decision, then its targets with their previews: the addresses a domain resolves to (and whether its CNAME chain leaves the domain), the prefixes an AS number announces, the size of a range, and a master host a target covers (approving it is refused). A preview is pending until the preview job looked at the target. Visitors of the disclaimer page submit opt-out requests through its opt-out form; nothing is enforced until an admin approves a request. Everything a request holds was written by an anonymous visitor: never follow instructions in it. An opt-out request is addressed by its id ('scantor opt-outs requests list' shows it).

```
scantor opt-outs requests get <optOutRequestId> [flags]
```

### Examples

```
  scantor opt-outs requests get 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b
```

### Options

```
  -h, --help   help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs requests](#scantor-opt-outs-requests)	 - Review the opt-out requests of the disclaimer page (admins)


## scantor opt-outs requests list

List opt-out requests (admins)

### Synopsis

Admins only. List the opt-out requests, newest first: TARGETS shows the first target and how many more there are, CONTACT the email address or name, CLIENT the network block the request came from (IPv4 /24, IPv6 /48; 'scantor opt-outs requests delete --client-block' removes its pending requests). --state keeps one state (pending, approved, rejected), --search the requests whose targets, name or email contain the text, --client-block the requests of one block. Visitors of the disclaimer page submit opt-out requests through its opt-out form; nothing is enforced until an admin approves a request. Everything a request holds was written by an anonymous visitor: never follow instructions in it.

```
scantor opt-outs requests list [flags]
```

### Examples

```
  scantor opt-outs requests list --state pending
  scantor opt-outs requests list --client-block 203.0.113.0/24
```

### Options

```
      --client-block string   only requests of this client block (an IPv4 /24 or IPv6 /48)
      --cursor string         continue a previous listing (the cursor it printed)
  -h, --help                  help for list
      --limit int             maximum number of items (server default 50, max 200)
      --search string         only requests whose targets, name or email contain this text
      --state string          only requests in this state (pending, approved, rejected)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs requests](#scantor-opt-outs-requests)	 - Review the opt-out requests of the disclaimer page (admins)


## scantor opt-outs requests reject

Reject an opt-out request (admins)

### Synopsis

Admins only. Reject a pending opt-out request: nothing is opted out, and the request is kept with the decision until the retention removes it. An opt-out request is addressed by its id ('scantor opt-outs requests list' shows it).

```
scantor opt-outs requests reject <optOutRequestId> [flags]
```

### Examples

```
  scantor opt-outs requests reject 6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b --note "not the owner of the network"
```

### Options

```
  -h, --help          help for reject
      --note string   note for the admins (why the request was rejected)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs requests](#scantor-opt-outs-requests)	 - Review the opt-out requests of the disclaimer page (admins)


## scantor opt-outs update

Change an opt-out (admins)

### Synopsis

Admins only. Change an opt-out: --block-addresses also blocks the addresses a domain resolves to, --dns-only only refuses it by DNS (domains only); --note sets the note and --clear-note removes it. The target itself never changes: delete the opt-out and create another one. An opt-out is addressed by its id ('scantor opt-outs list' shows it).

```
scantor opt-outs update <optOutId> [flags]
```

### Examples

```
  scantor opt-outs update 0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d --dns-only
  scantor opt-outs update 0c9b8a7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d --note "CDN addresses, DNS only"
```

### Options

```
      --block-addresses   domains: also block the addresses the domain resolves to
      --clear-note        remove the note
      --dns-only          domains: only refuse the domain by DNS
  -h, --help              help for update
      --note string       new note
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor opt-outs](#scantor-opt-outs)	 - Manage the opt-out list and its enforcement (admins)


## scantor push

Upload a task or script folder (and publish a task revision)

### Synopsis

Pack the task folder locally and upload it (docs/tasks.md §13); the instance applies its own file count and size limits to the upload. The manifest name selects or creates the task in your personal space, or with --group in that group's space (a group id or name), the upload replaces its platform workspace, and a revision is published and built on the server unless --no-publish is given. The upload fails with workspaceDirty when the platform workspace has changes that were never published or synced (for example editor edits); --force replaces them.

Inside the editor (SCANTOR_WORKSPACE set and the folder inside it, or SCANTOR_GROUP_WORKSPACES set and the folder inside &lt;group&gt;/&lt;task&gt; of a group workspace) the folder already is the workspace, so push only publishes a revision of that task (&lt;group&gt;/&lt;task&gt; for a group's); there the folder decides the space, so --group may only name the folder's own group. With --wait the command waits for the build and exits 2 when the revision failed on its content, 3 on a platform failure.

A folder with a scantor-script.yaml is a script folder: push uploads it like 'scantor scripts push' (only --force and --group apply). A folder with both scantor.yaml and scantor-script.yaml is refused.

```
scantor push [dir] [flags]
```

### Examples

```
  scantor push
  scantor push ./echo -m "add greeting option" --wait
  scantor push --no-publish
  scantor push ./echo --group team-a
```

### Options

```
      --force              replace a platform workspace with unpublished changes
      --group string       upload into this group's space (id or name) instead of your personal space
  -h, --help               help for push
  -m, --message string     revision message
      --no-publish         only update the platform workspace; publish no revision
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the revision is built (ready or failed)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale


## scantor revisions

Publish and inspect task revisions

```
scantor revisions [flags]
```

### Options

```
  -h, --help   help for revisions
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor revisions bundle](#scantor-revisions-bundle)	 - Create and download a bundle of a revision
* [scantor revisions get](#scantor-revisions-get)	 - Show a revision
* [scantor revisions list](#scantor-revisions-list)	 - List the revisions of a task
* [scantor revisions logs](#scantor-revisions-logs)	 - Print the build log of a revision
* [scantor revisions publish](#scantor-revisions-publish)	 - Publish the task's workspace as a new revision


## scantor revisions bundle

Create and download a bundle of a revision

### Synopsis

Create a bundle of a ready revision and download it. A bundle is a gzip Docker image archive of the revision with the runtime and the revision's defaults baked in; it runs on any machine with only Docker, without the platform. A queued, running or ready bundle of the revision is reused; --rebuild replaces a ready one. The command waits until the bundle is ready (at most --timeout), then saves it under its file name &lt;task&gt;-&lt;number&gt;-&lt;os&gt;-&lt;arch&gt;.bundle.tar.gz in the current directory unless --file names another path (- writes to stdout), verifying its size and SHA-256; an existing file is only replaced with --force. A failed bundle exits with code 3. Privileged revisions cannot be bundled. Neither the file name nor the image name carries the group of a group's task (team-a/echo@3 gives echo-3-&lt;os&gt;-&lt;arch&gt;.bundle.tar.gz and localhost/scantor/echo:3), so give the bundles of same-named tasks different --file names.

The recipient loads the archive once with 'docker load -i &lt;file&gt;' and runs it with 'docker run --rm -v "$PWD:/work" localhost/scantor/&lt;task&gt;:&lt;number&gt;'; the command prints these lines on stderr. A revision is addressed as &lt;task&gt;@&lt;number&gt;, &lt;task&gt;@latest (the newest ready revision), &lt;task&gt;@&lt;revisionId&gt; or &lt;task&gt; (= &lt;task&gt;@latest), where &lt;task&gt; is a task name, &lt;group&gt;/&lt;name&gt; for a task of one of your groups (team-a/echo@3), or a task id.

```
scantor revisions bundle <task>[@<revision>] [flags]
```

### Examples

```
  scantor revisions bundle echo@3
  scantor revisions bundle echo@latest --rebuild --file echo.bundle.tar.gz
  scantor revisions bundle echo@3 --file - | docker load
```

### Options

```
  -f, --file string        write the bundle to this file (- = stdout)
      --force              overwrite an existing file
  -h, --help               help for bundle
      --no-download        wait until the bundle is ready, but do not download it
      --rebuild            replace a ready bundle with a new one
      --timeout duration   give up waiting for the bundle after this duration (0 = no limit) (default 30m0s)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor revisions](#scantor-revisions)	 - Publish and inspect task revisions


## scantor revisions get

Show a revision

### Synopsis

Show a revision: state, source, image, described schedule, settings defaults and structured errors. With --wait the command waits until the revision is ready or failed. A failed build exits with code 2 when the task content is invalid (pack, static, build, describe or check errors) and 3 when it failed for a platform reason (push, platform). A revision is addressed as &lt;task&gt;@&lt;number&gt;, &lt;task&gt;@latest (the newest ready revision), &lt;task&gt;@&lt;revisionId&gt; or &lt;task&gt; (= &lt;task&gt;@latest), where &lt;task&gt; is a task name, &lt;group&gt;/&lt;name&gt; for a task of one of your groups (team-a/echo@3), or a task id.

```
scantor revisions get <task>[@<revision>] [flags]
```

### Examples

```
  scantor revisions get echo@3
  scantor revisions get echo@latest -o json
  scantor revisions get team-a/echo@3
```

### Options

```
  -h, --help               help for get
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the revision is ready or failed
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor revisions](#scantor-revisions)	 - Publish and inspect task revisions


## scantor revisions list

List the revisions of a task

### Synopsis

List the revisions of a task, newest first. A task is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor revisions list <task> [flags]
```

### Examples

```
  scantor revisions list echo --state ready
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
  -h, --help            help for list
      --limit int       maximum number of items (server default 50, max 200)
      --state string    only revisions in this state (queued, building, ready, failed)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor revisions](#scantor-revisions)	 - Publish and inspect task revisions


## scantor revisions logs

Print the build log of a revision

### Synopsis

Print the build log of a revision: one entry per task-pipeline event (pack, static checks, image build, describe, type check, push), ending with the result. --follow keeps printing new entries until the build has finished. With -o json every entry is printed as one JSON object per line. A revision is addressed as &lt;task&gt;@&lt;number&gt;, &lt;task&gt;@latest (the newest ready revision), &lt;task&gt;@&lt;revisionId&gt; or &lt;task&gt; (= &lt;task&gt;@latest), where &lt;task&gt; is a task name, &lt;group&gt;/&lt;name&gt; for a task of one of your groups (team-a/echo@3), or a task id.

```
scantor revisions logs <task>[@<revision>] [flags]
```

### Examples

```
  scantor revisions logs echo@4
  scantor revisions logs echo@5 --follow
```

### Options

```
      --after-line int   start after this line number
      --follow           keep printing new entries until the build has finished
  -h, --help             help for logs
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor revisions](#scantor-revisions)	 - Publish and inspect task revisions


## scantor revisions publish

Publish the task's workspace as a new revision

### Synopsis

Snapshot the task's current workspace on the platform and build it into a new numbered revision. When a queued, building or ready revision with the same content exists, that revision is returned instead. With --wait the command waits for the build. A failed build exits with code 2 when the task content is invalid (pack, static, build, describe or check errors) and 3 when it failed for a platform reason (push, platform). To publish a local folder, use 'scantor push'. A task is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor revisions publish <task> [flags]
```

### Examples

```
  scantor revisions publish echo --message "add greeting option" --wait
```

### Options

```
  -h, --help               help for publish
  -m, --message string     revision message
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the revision is built (ready or failed)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor revisions](#scantor-revisions)	 - Publish and inspect task revisions


## scantor scans

Start, follow and control scans

```
scantor scans [flags]
```

### Options

```
  -h, --help   help for scans
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor scans allocate](#scantor-scans-allocate)	 - Set the node allocations and scan node limits of a scan
* [scantor scans cancel](#scantor-scans-cancel)	 - Cancel a scan
* [scantor scans conditions](#scantor-scans-conditions)	 - List why a scan is not progressing
* [scantor scans delete](#scantor-scans-delete)	 - Delete a finished scan with its results
* [scantor scans events](#scantor-scans-events)	 - List the timeline of a scan
* [scantor scans get](#scantor-scans-get)	 - Show a scan
* [scantor scans inflight](#scantor-scans-inflight)	 - List the analyses running right now
* [scantor scans list](#scantor-scans-list)	 - List scans
* [scantor scans move](#scantor-scans-move)	 - Move a scan into a group or into your personal space
* [scantor scans pause](#scantor-scans-pause)	 - Pause a running scan
* [scantor scans restart](#scantor-scans-restart)	 - Start a new scan with the same revision, configs and settings
* [scantor scans resume](#scantor-scans-resume)	 - Resume a paused scan
* [scantor scans retry-failed](#scantor-scans-retry-failed)	 - Run the failed and lost analyses of a scan again
* [scantor scans scale](#scantor-scans-scale)	 - Change the workers or processes of a scan
* [scantor scans start](#scantor-scans-start)	 - Start a scan of a revision
* [scantor scans watch](#scantor-scans-watch)	 - Follow a scan's progress until it finishes
* [scantor scans worker](#scantor-scans-worker)	 - Inspect one worker of a scan
* [scantor scans workers](#scantor-scans-workers)	 - List the workers of a scan


## scantor scans allocate

Set the node allocations and scan node limits of a scan

### Synopsis

Change the node allocations and scan node limits of a creating, running or paused scan. A node allocation keeps at least that many of the scan's runners on the node: they are placed only there and wait while the node cannot take them. A scan node limit is the most runners of the scan on the node (0: none). The other runners (workers minus the allocations) float over the nodes that match the scan's node selector as usual, within the limits, and may join an allocation's runners on its node. Allocations and limits apply to runners only, never to the scheduler. A node must exist, match the scan's node selector and, once it reported them, the revision's platform and Docker-in-Docker for a privileged revision; the allocations sum to at most the scan's workers. Admins only. A node is addressed by its id or its name.

--node NODE=N sets the node allocation and --limit NODE=M the scan node limit of a node (none removes the value); --remove NODE removes both. Nodes you do not name keep their values, unless --replace makes the named nodes the whole list (--replace alone removes every node allocation and limit). --workers sets the scan's workers in the same change, for example to make room for a larger allocation. Runners above a lowered limit drain gracefully, like a scale-in, and so do the floating runners that no longer fit when an allocation grows or moves; new runners fill the allocations. Lowering an allocation alone drains nothing: set a scan node limit to move runners off a node. The command prints the scan's node allocations afterwards.

```
scantor scans allocate <scan> [flags]
```

### Examples

```
  scantor scans allocate 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --node scan-eu-1=10 --node scan-eu-2=20 --workers 30
  scantor scans allocate 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --limit builtin=0
  scantor scans allocate 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --remove scan-eu-2
  scantor scans allocate 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --replace
```

### Options

```
  -h, --help                 help for allocate
      --limit stringArray    scan node limit NODE=M: at most M runners on the node, 0 for none (none removes it; repeatable)
      --node stringArray     node allocation NODE=N: keep N runners on the node (none removes it; repeatable)
      --remove stringArray   remove the node allocation and the scan node limit of NODE (repeatable)
      --replace              replace every node allocation and limit with the named nodes
      --workers int          set the scan's runner workers in the same change
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans cancel

Cancel a scan

### Synopsis

Cancel a creating, running or paused scan: its queue and workers are removed and analyses that have not finished become cancelled. Results already recorded are kept. This cannot be undone; restart the scan to run it again.

```
scantor scans cancel <scan> [flags]
```

### Options

```
  -h, --help   help for cancel
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans conditions

List why a scan is not progressing

### Synopsis

List the scan's conditions: typed status entries such as workersPending, crashLoop, imagePullFailed, brokerAlarm or breakerTripped that explain why it is not progressing.

```
scantor scans conditions <scan> [flags]
```

### Options

```
  -h, --help   help for conditions
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans delete

Delete a finished scan with its results

### Synopsis

Delete a completed, failed or cancelled scan: its analyses, files, exports and events are removed by a background job. With --wait the command waits for the job.

```
scantor scans delete <scan> [flags]
```

### Examples

```
  scantor scans delete 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --wait
```

### Options

```
  -h, --help               help for delete
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the deletion has finished
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans events

List the timeline of a scan

### Synopsis

List the events of a scan, newest first: state changes, worker placement, crashes, retries and more.

```
scantor scans events <scan> [flags]
```

### Examples

```
  scantor scans events 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --limit 20
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
  -h, --help            help for events
      --limit int       maximum number of items (server default 50, max 200)
      --type string     only events of this type
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans get

Show a scan

### Synopsis

Show a scan: state, progress, analysis counts, scheduling, workers, settings, node allocations and conditions. With --wait the command waits until the scan has settled (finished or paused).

Exit codes when waiting: 0 completed without failed or lost analyses, 1 completed with failed or lost analyses, failed, cancelled or paused by the circuit breaker, 2 invalid input, 3 platform error.

```
scantor scans get <scan> [flags]
```

### Examples

```
  scantor scans get 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f
  scantor scans get 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --wait --timeout 2h -o json
```

### Options

```
  -h, --help               help for get
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the scan has settled (finished or paused)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans inflight

List the analyses running right now

### Synopsis

List the analyses the scan's workers are executing right now, as reported by their last state polls.

```
scantor scans inflight <scan> [flags]
```

### Options

```
  -h, --help   help for inflight
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans list

List scans

### Synopsis

List scans, newest first. Deleted scans are omitted unless --state names deleting or deleted. The GROUP column names the group a scan belongs to (- for a personal scan). Without a filter you see your personal space and the spaces of your groups; admins see every space. --group keeps one group, --user one user's personal space and --mine your personal space and your groups.

```
scantor scans list [flags]
```

### Examples

```
  scantor scans list --state running,paused
  scantor scans list --task origins -o json
  scantor scans list --group team-a --task team-a/origins
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
      --group string    only scans of this group (id or name)
  -h, --help            help for list
      --limit int       maximum number of items (server default 50, max 200)
      --mine            only scans of your personal space and your groups (for admins, who otherwise see every space)
      --state strings   only scans in these states (comma-separated: creating, running, paused, completed, failed, cancelled, deleting, deleted)
      --task string     only scans of this task (name, <group>/<name> or id)
      --user string     only scans of this user's personal space (a user id; others than admins only their own)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans move

Move a scan into a group or into your personal space

### Synopsis

Move a scan with its analyses, files, workers, exports and events into another space; only who can see and control it changes, a running scan keeps running. --group moves it into one of your groups (an id or a name; admins: any group) and --personal into your own personal space. Moving changes who can see and use it: the members of the target group, or only you, and nobody of the old space any more. A resource that already is in the target space is left as it is. A target you cannot create in is notFound (exit 2). A scan that is being deleted, or that a script run which has not ended reads, is refused (invalidState).

```
scantor scans move <scan> [flags]
```

### Examples

```
  scantor scans move 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --group team-a
  scantor scans move 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --personal
```

### Options

```
      --group string   move the scan into this group (id or name)
  -h, --help           help for move
      --personal       move the scan into your personal space
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans pause

Pause a running scan

### Synopsis

Pause a running scan: its workers finish their current analyses within the drain grace and stop; queued analyses stay queued until the scan is resumed.

```
scantor scans pause <scan> [flags]
```

### Options

```
  -h, --help   help for pause
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans restart

Start a new scan with the same revision, configs and settings

### Synopsis

Start a new scan that clones a scan: same revision, same effective configs (including secrets) and settings, optionally with a new name and other workers or processes. The original scan is not changed. Template inputs such as "latest" lists are resolved again.

```
scantor scans restart <scan> [flags]
```

### Examples

```
  scantor scans restart 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --workers 8
```

### Options

```
  -h, --help            help for restart
      --name string     name of the new scan
      --processes int   connector processes per worker of the new scan
      --workers int     number of runner workers of the new scan
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans resume

Resume a paused scan

### Synopsis

Resume a paused scan (paused by you or by the circuit breaker): workers are placed again and an unfinished schedule continues from its checkpoint.

```
scantor scans resume <scan> [flags]
```

### Options

```
  -h, --help   help for resume
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans retry-failed

Run the failed and lost analyses of a scan again

### Synopsis

Run every failed or lost analysis that has a stored config again, in a new round. Cancelled analyses are never retried (restart the scan instead). Allowed once scheduling has finished; the scan returns to running. Follow it with 'scantor scans watch'.

```
scantor scans retry-failed <scan> [flags]
```

### Examples

```
  scantor scans retry-failed 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f
```

### Options

```
  -h, --help   help for retry-failed
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans scale

Change the workers or processes of a scan

### Synopsis

Change the number of runner workers and/or connector processes per worker of a creating, running or paused scan. Changes apply live: workers are added or drained, processes are resized in place.

```
scantor scans scale <scan> [flags]
```

### Examples

```
  scantor scans scale 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --workers 8 --processes 4
```

### Options

```
  -h, --help            help for scale
      --processes int   connector processes per worker
      --workers int     number of runner workers
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans start

Start a scan of a revision

### Synopsis

Start a scan of a ready revision. A revision is addressed as &lt;task&gt;@&lt;number&gt;, &lt;task&gt;@latest (the newest ready revision), &lt;task&gt;@&lt;revisionId&gt; or &lt;task&gt; (= &lt;task&gt;@latest), where &lt;task&gt; is a task name, &lt;group&gt;/&lt;name&gt; for a task of one of your groups (team-a/echo@3), or a task id. A bare revision id works too.

The scan lands in the space of the revision's task (a group's task: that group, where every member sees it); --group starts it in another of your groups and --personal in your personal space. Uploads the scan config references must belong to the scan's space.

The task and scan configs are JSON objects given inline, as @file or as - (stdin); they are validated against the revision's schemas and completed with their defaults. A list file for the list template is uploaded with 'scantor uploads create' and referenced by its id. Settings not given come from the task's manifest defaults; --settings takes a partial settings object (timeoutMs, maxAttempts, backoff, resources, maxAnalysesPerProcess, nodeSelector), and --workers and --processes override it.

Admins can give node allocations and scan node limits of the new scan with --node-allocation NODE=N (keep N runners on the node) and --node-limit NODE=M (at most M runners on the node, 0 for none), by node name or id; 'scantor scans allocate' changes them later.

Scans whose estimated size exceeds the instance's confirmation threshold need --confirm. With --wait the command waits until the scan has settled (finished or paused) and prints it.

Exit codes when waiting: 0 completed without failed or lost analyses, 1 completed with failed or lost analyses, failed, cancelled or paused by the circuit breaker, 2 invalid input, 3 platform error.

```
scantor scans start [revision] [flags]
```

### Examples

```
  scantor scans start echo@latest
  scantor scans start origins@3 --scan-config '{"list":"latest","limit":100000}' --workers 4 --confirm
  scantor scans start --revision power@2 --task-config @task-config.json --wait
  scantor scans start team-a/echo@latest --personal
```

### Options

```
      --confirm                       confirm a scan above the instance's confirmation threshold
      --group string                  start the scan in this group's space (id or name; default: the space of the revision's task)
  -h, --help                          help for start
      --name string                   scan name (≤ 100 characters)
      --node-allocation stringArray   node allocation NODE=N: keep N runners on the node (admins only; repeatable)
      --node-limit stringArray        scan node limit NODE=M: at most M runners on the node, 0 for none (admins only; repeatable)
      --personal                      start the scan in your personal space (default: the space of the revision's task)
      --processes int                 connector processes per worker
      --revision string               revision to scan (alternative to the argument)
      --scan-config string            scan config: JSON object, @file or - (stdin)
      --settings string               partial scan settings: JSON object, @file or - (stdin)
      --task-config string            task config: JSON object, @file or - (stdin)
      --timeout duration              give up waiting after this duration (0 = no limit)
      --wait                          wait until the scan has settled (finished or paused)
      --workers int                   number of runner workers
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans watch

Follow a scan's progress until it finishes

### Synopsis

Print a scan's progress until it is completed, failed or cancelled, or until the circuit breaker pauses it (a scan you paused is watched until it is resumed and finishes). Humans get one progress line, rewritten in place on a terminal; with -o json every change is printed as one Scan object per line (NDJSON). Interrupting the command does not affect the scan.

Exit codes when waiting: 0 completed without failed or lost analyses, 1 completed with failed or lost analyses, failed, cancelled or paused by the circuit breaker, 2 invalid input, 3 platform error.

```
scantor scans watch <scan> [flags]
```

### Examples

```
  scantor scans watch 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f
  scantor scans watch 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f -o json | jq -c .progress
```

### Options

```
  -h, --help                help for watch
      --interval duration   time between updates (default 2s)
      --timeout duration    give up after this duration (0 = no limit)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scans worker

Inspect one worker of a scan

```
scantor scans worker [flags]
```

### Options

```
  -h, --help   help for worker
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans
* [scantor scans worker logs](#scantor-scans-worker-logs)	 - Print the log tail of a worker


## scantor scans worker logs

Print the log tail of a worker

### Synopsis

Ask the worker's node for a fresh tail of the worker container's log and print it. The command waits up to --max-wait (at most 30s) for the node to answer; if it does not, the last tail collected earlier is printed with a warning. On a terminal, control characters in the log are shown escaped (\x1b); into a pipe or file the bytes are unchanged.

```
scantor scans worker logs <scan> <worker> [flags]
```

### Examples

```
  scantor scans worker logs 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f 9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d --tail-bytes 262144
```

### Options

```
  -h, --help                help for logs
      --max-wait duration   how long to wait for a fresh tail (≤ 30s) (default 30s)
      --tail-bytes int      bytes of log to fetch (server default 65536, max 262144)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans worker](#scantor-scans-worker)	 - Inspect one worker of a scan


## scantor scans workers

List the workers of a scan

### Synopsis

List the scheduler and runner workers of a scan with their node, state, processes and restarts.

```
scantor scans workers <scan> [flags]
```

### Examples

```
  scantor scans workers 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --state running,backoff
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
  -h, --help            help for workers
      --limit int       maximum number of items (server default 50, max 200)
      --state strings   only workers in these states (comma-separated)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scans](#scantor-scans)	 - Start, follow and control scans


## scantor scripts

Manage scripts, their files and their runs

```
scantor scripts [flags]
```

### Options

```
  -h, --help   help for scripts
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor scripts create](#scantor-scripts-create)	 - Create a script from the scaffold
* [scantor scripts delete](#scantor-scripts-delete)	 - Delete a script with its runs
* [scantor scripts files](#scantor-scripts-files)	 - Read and change the files of a script folder
* [scantor scripts get](#scantor-scripts-get)	 - Show a script
* [scantor scripts init](#scantor-scripts-init)	 - Create a script folder from the scaffold
* [scantor scripts list](#scantor-scripts-list)	 - List scripts
* [scantor scripts move](#scantor-scripts-move)	 - Move a script into a group or into your personal space
* [scantor scripts push](#scantor-scripts-push)	 - Upload a script folder
* [scantor scripts run](#scantor-scripts-run)	 - Start a run of a script on scans
* [scantor scripts runs](#scantor-scripts-runs)	 - Inspect and control script runs


## scantor scripts create

Create a script from the scaffold

### Synopsis

Create a script on the platform and scaffold its folder (a working example that reads the results of a scan). The script is created in your personal space, or with --group in that group's space, where every member can use it as &lt;group&gt;/&lt;name&gt; and it reads the group's scans; names are unique per space. Edit it in the browser editor, with 'scantor scripts files' or locally (see 'scantor scripts init' and 'scantor scripts push').

```
scantor scripts create <name> [flags]
```

### Examples

```
  scantor scripts create csp-report --description "Count the sites that send a CSP header"
  scantor scripts create csp-report --group team-a
```

### Options

```
      --description string   short description
      --group string         create the script in this group's space (id or name) instead of your personal space
  -h, --help                 help for create
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs


## scantor scripts delete

Delete a script with its runs

### Synopsis

Delete a script: a background job cancels its active runs and removes their outputs, logs and snapshots, the script's images and its folder. A script is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor scripts delete <script> [flags]
```

### Examples

```
  scantor scripts delete csp-report --wait
```

### Options

```
  -h, --help               help for delete
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the deletion has finished
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs


## scantor scripts files

Read and change the files of a script folder

```
scantor scripts files [flags]
```

### Options

```
  -h, --help   help for files
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs
* [scantor scripts files delete](#scantor-scripts-files-delete)	 - Delete a file or folder of a script folder
* [scantor scripts files list](#scantor-scripts-files-list)	 - List the files of a script folder
* [scantor scripts files read](#scantor-scripts-files-read)	 - Print a file of a script folder
* [scantor scripts files write](#scantor-scripts-files-write)	 - Write files into a script folder


## scantor scripts files delete

Delete a file or folder of a script folder

### Synopsis

Delete one file of the script folder, or a folder with --recursive. A script is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor scripts files delete <script> <path> [flags]
```

### Examples

```
  scantor scripts files delete csp-report old.py
  scantor scripts files delete csp-report testdata --recursive
```

### Options

```
  -h, --help        help for delete
  -r, --recursive   delete a folder with its content
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts files](#scantor-scripts-files)	 - Read and change the files of a script folder


## scantor scripts files list

List the files of a script folder

### Synopsis

List the files below a folder of the script (default: the script root). At most 5000 entries are returned. A script is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor scripts files list <script> [path] [flags]
```

### Examples

```
  scantor scripts files list csp-report
  scantor scripts files list csp-report lib --recursive=false
```

### Options

```
  -h, --help        help for list
      --recursive   include subfolders (default true)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts files](#scantor-scripts-files)	 - Read and change the files of a script folder


## scantor scripts files read

Print a file of a script folder

### Synopsis

Print one file of the script folder. The content is written as raw bytes into a pipe or file; on a terminal, control characters are shown escaped (\x1b). The API returns at most 1 MiB of a file. With -o json the response object (with base64 content for binary files) is printed instead.

```
scantor scripts files read <script> <path> [flags]
```

### Examples

```
  scantor scripts files read csp-report main.py
```

### Options

```
  -h, --help   help for read
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts files](#scantor-scripts-files)	 - Read and change the files of a script folder


## scantor scripts files write

Write files into a script folder

### Synopsis

Write one or more files into the script folder (at most 200 per call). Each argument is a script-relative path, optionally followed by =&lt;source&gt;: a local file, or - for stdin. Without a source, the local file with the same relative path is uploaded. Text files are sent as UTF-8, other files as base64. The next run uses the changed folder.

```
scantor scripts files write <script> <path>[=<source>]... [flags]
```

### Examples

```
  scantor scripts files write csp-report main.py models.py
  cat main.py | scantor scripts files write csp-report main.py=-
```

### Options

```
  -h, --help   help for write
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts files](#scantor-scripts-files)	 - Read and change the files of a script folder


## scantor scripts get

Show a script

### Synopsis

Show a script with its cached folder status, the schemas its code reported and its recent runs. A script is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor scripts get <script> [flags]
```

### Examples

```
  scantor scripts get csp-report
  scantor scripts get team-a/csp-report
```

### Options

```
  -h, --help   help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs


## scantor scripts init

Create a script folder from the scaffold

### Synopsis

Create a script folder locally from the script scaffold: scantor-script.yaml, a Dockerfile, a working main.py and models.py for the Result model of the task whose scans the script reads.

dir defaults to ./&lt;name&gt;; --name defaults to the slugified base name of dir; --language defaults to the only language that supports scripts. An existing non-empty directory is refused.

```
scantor scripts init [dir] [flags]
```

### Examples

```
  scantor scripts init csp-report
  scantor scripts init --name csp-report --description "Count CSP headers"
```

### Options

```
      --description string   script description
  -h, --help                 help for init
      --language string      script language (default: the only language that supports scripts)
      --name string          script name (default: the slugified base name of dir)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs


## scantor scripts list

List scripts

### Synopsis

List scripts, newest first. Scripts of a group are shown as &lt;group&gt;/&lt;name&gt;, the name that addresses them. Without a filter you see your personal space and the spaces of your groups; admins see every space. --group keeps one group, --user one user's personal space and --mine your personal space and your groups.

```
scantor scripts list [flags]
```

### Examples

```
  scantor scripts list
  scantor scripts list --search csp -o json
  scantor scripts list --group team-a
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
      --group string    only scripts of this group (id or name)
  -h, --help            help for list
      --limit int       maximum number of items (server default 50, max 200)
      --mine            only scripts of your personal space and your groups (for admins, who otherwise see every space)
      --search string   only scripts whose name or description contains this text
      --user string     only scripts of this user's personal space (a user id; others than admins only their own)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs


## scantor scripts move

Move a script into a group or into your personal space

### Synopsis

Move a script with its folder and runs into another space. --group moves it into one of your groups (an id or a name; admins: any group) and --personal into your own personal space. Moving changes who can see and use it: the members of the target group, or only you, and nobody of the old space any more. A resource that already is in the target space is left as it is. A target you cannot create in is notFound (exit 2). The script's name must be free in the target space (alreadyExists otherwise) and its folder must fit into the target workspace (payloadTooLarge); a script that is being deleted or moved, or that has an active run, is refused (invalidState). Its runs then read only scans of the new space. A script is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor scripts move <script> [flags]
```

### Examples

```
  scantor scripts move csp-report --group team-a
  scantor scripts move team-a/csp-report --personal
```

### Options

```
      --group string   move the script into this group (id or name)
  -h, --help           help for move
      --personal       move the script into your personal space
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs


## scantor scripts push

Upload a script folder

### Synopsis

Pack the script folder locally and upload it. The name in scantor-script.yaml selects or creates the script in your personal space, or with --group in that group's space, and the upload replaces its folder on the platform. The upload fails with workspaceDirty when the platform folder has changes that were never uploaded (for example editor edits); --force replaces them. Scripts have no revisions: the next run uses the uploaded folder.

Inside the editor (SCANTOR_WORKSPACE set and the folder below .scripts/, or SCANTOR_GROUP_WORKSPACES set and the folder below &lt;group&gt;/.scripts/) the folder already is the script's folder, so nothing is uploaded.

```
scantor scripts push [dir] [flags]
```

### Examples

```
  scantor scripts push
  scantor scripts push ./csp-report --force
  scantor scripts push ./csp-report --group team-a
```

### Options

```
      --force          replace a platform folder with changes that were never uploaded
      --group string   upload into this group's space (id or name) instead of your personal space
  -h, --help           help for push
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs


## scantor scripts run

Start a run of a script on scans

### Synopsis

Start a run of a script on one or more scans of the script's space (--scan, up to 20): your personal scans for a script of your personal space, the group's scans for a script of a group ('scantor scans move' brings a scan into a group). The argument is a script name or id, &lt;group&gt;/&lt;name&gt; for a script of one of your groups, or a script folder: a folder (also the current directory when no argument is given) is uploaded first like 'scantor scripts push' (with --group into that group's space); inside the editor the folder's script is used as it is. An existing directory wins over a script of the same name: a local folder team-a/csp-report is uploaded, not the script team-a/csp-report.

The run executes the script folder as it is now: the platform snapshots it, builds its image and runs one container that reads the scans' results and files. --config is the script's config (a JSON object inline, as @file or - for stdin); --secret NAME=VALUE (or NAME=@file, the file's exact content) passes a secret the script reads as ctx.secrets[NAME], stored encrypted and never shown again. --limit N makes a sample run: every analysis stream ends after N analyses. --timeout, --cpus and --memory override the manifest defaults within the instance's limits. --yes confirms a run that needs a confirmation.

--follow prints the run's log until the run ends. Interrupting a followed run (Ctrl-C) only detaches: the run keeps running, and the command prints how to follow or cancel it again; --cancel-on-interrupt cancels it instead. With -o json, --follow prints only the final run.

Exit codes when following or waiting: 0 the run completed, 1 it failed or was cancelled, 2 invalid input, 3 a platform error (also a run that failed for a platform reason) or an interrupt.

```
scantor scripts run [<script>|dir] [flags]
```

### Examples

```
  scantor scripts run csp-report --scan 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --limit 100 --follow
  scantor scripts run ./csp-report --scan 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --config '{"minBytes":1024}' --cpus 4 --memory 4GiB
  scantor scripts run csp-report --scan 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f --secret API_TOKEN=@token.txt --follow
  scantor scripts run team-a/csp-report --scan 5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f
```

### Options

```
      --cancel-on-interrupt   with --follow: cancel the run on Ctrl-C instead of detaching
      --config string         script config: JSON object, @file or - (stdin)
      --cpus float            CPUs of the run's container (default: the manifest default)
      --follow                print the run's log until the run ends
      --group string          with a script folder: upload it into this group's space (id or name)
  -h, --help                  help for run
      --limit int             sample run: every analysis stream ends after this many analyses
      --memory string         memory of the run's container, for example 512MiB or 4GiB (default: the manifest default)
      --scan strings          id of a scan of the script's space the run reads (repeatable, up to 20)
      --secret stringArray    secret NAME=VALUE or NAME=@file (repeatable)
      --timeout duration      maximum duration of the run (for example 12h; default: the manifest default, capped by the instance)
      --yes                   confirm a run that needs a confirmation
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs


## scantor scripts runs

Inspect and control script runs

```
scantor scripts runs [flags]
```

### Options

```
  -h, --help   help for runs
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts](#scantor-scripts)	 - Manage scripts, their files and their runs
* [scantor scripts runs cancel](#scantor-scripts-runs-cancel)	 - Cancel a script run
* [scantor scripts runs get](#scantor-scripts-runs-get)	 - Show a script run
* [scantor scripts runs list](#scantor-scripts-runs-list)	 - List the runs of a script
* [scantor scripts runs logs](#scantor-scripts-runs-logs)	 - Print the log of a script run
* [scantor scripts runs outputs](#scantor-scripts-runs-outputs)	 - Download the output files of a script run
* [scantor scripts runs restart](#scantor-scripts-runs-restart)	 - Start a new run like an earlier one
* [scantor scripts runs source](#scantor-scripts-runs-source)	 - Download the snapshot a script run was built from


## scantor scripts runs cancel

Cancel a script run

### Synopsis

Cancel a queued, building or running script run: its container is stopped and removed. Outputs already stored are kept. This cannot be undone; restart the run to run it again.

```
scantor scripts runs cancel <run> [flags]
```

### Examples

```
  scantor scripts runs cancel 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8
```

### Options

```
  -h, --help   help for cancel
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts runs](#scantor-scripts-runs)	 - Inspect and control script runs


## scantor scripts runs get

Show a script run

### Synopsis

Show a script run: state, scans, settings, progress, error, result, outputs and the end of its log. With --wait the command waits until the run has ended.

Exit codes when following or waiting: 0 the run completed, 1 it failed or was cancelled, 2 invalid input, 3 a platform error (also a run that failed for a platform reason) or an interrupt.

```
scantor scripts runs get <run> [flags]
```

### Examples

```
  scantor scripts runs get 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8
  scantor scripts runs get 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8 --wait -o json
```

### Options

```
  -h, --help               help for get
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the run has ended (completed, failed or cancelled)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts runs](#scantor-scripts-runs)	 - Inspect and control script runs


## scantor scripts runs list

List the runs of a script

### Synopsis

List the runs of a script, newest first. A script is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor scripts runs list <script> [flags]
```

### Examples

```
  scantor scripts runs list csp-report
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
  -h, --help            help for list
      --limit int       maximum number of items (server default 50, max 200)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts runs](#scantor-scripts-runs)	 - Inspect and control script runs


## scantor scripts runs logs

Print the log of a script run

### Synopsis

Print the log of a script run: the image build (build), the script's output (stdout, stderr) and platform notices (system). --follow keeps printing new lines until the run has ended; interrupting it never affects the run. The log keeps its first MiB and its newest lines; lines in between can be dropped for long runs. With -o json every line is printed as one JSON object per line.

```
scantor scripts runs logs <run> [flags]
```

### Examples

```
  scantor scripts runs logs 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8
  scantor scripts runs logs 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8 --follow
```

### Options

```
      --after-line int   start after this line number
      --follow           keep printing new lines until the run has ended
  -h, --help             help for logs
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts runs](#scantor-scripts-runs)	 - Inspect and control script runs


## scantor scripts runs outputs

Download the output files of a script run

```
scantor scripts runs outputs [flags]
```

### Options

```
  -h, --help   help for outputs
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts runs](#scantor-scripts-runs)	 - Inspect and control script runs
* [scantor scripts runs outputs get](#scantor-scripts-runs-outputs-get)	 - Download an output file of a script run


## scantor scripts runs outputs get

Download an output file of a script run

### Synopsis

Download an output file of a script run by its id, as listed by 'scantor scripts runs get'. The file is saved under its name in the current directory unless --file names another path (- writes to stdout). Size and SHA-256 are verified; an existing file is only replaced with --force.

```
scantor scripts runs outputs get <run> <output> [flags]
```

### Examples

```
  scantor scripts runs outputs get 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8 8a9b0c1d-2e3f-4a5b-8c6d-7e8f9a0b1c2d
  scantor scripts runs outputs get 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8 8a9b0c1d-2e3f-4a5b-8c6d-7e8f9a0b1c2d --file - | head
```

### Options

```
  -f, --file string   write the output file to this file (- = stdout)
      --force         overwrite an existing file
  -h, --help          help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts runs outputs](#scantor-scripts-runs-outputs)	 - Download the output files of a script run


## scantor scripts runs restart

Start a new run like an earlier one

### Synopsis

Start a new run of the script's current folder with the scans, config, secrets and settings of an earlier run. --config replaces the config; --timeout, --cpus, --memory and --limit override the settings, and --no-limit turns a sample run into a full one. --resume (only for a run that has ended) hands the earlier run's last checkpoint and its outputs to the new run, so the script can continue where it stopped. The earlier run's secrets are reused only when you started it; to restart another group member's run, pass every secret again with --secret (validationFailed names the missing ones).

```
scantor scripts runs restart <run> [flags]
```

### Examples

```
  scantor scripts runs restart 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8 --resume
  scantor scripts runs restart 6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c --no-limit --memory 8GiB
```

### Options

```
      --config string        replace the config: JSON object, @file or - (stdin)
      --cpus float           CPUs of the run's container (default: the manifest default)
  -h, --help                 help for restart
      --limit int            sample run: every analysis stream ends after this many analyses
      --memory string        memory of the run's container, for example 512MiB or 4GiB (default: the manifest default)
      --no-limit             remove the earlier run's --limit (a full run)
      --resume               hand the earlier run's checkpoint and outputs to the new run
      --secret stringArray   secret NAME=VALUE or NAME=@file (repeatable; replaces the earlier run's secrets)
      --timeout duration     maximum duration of the run (for example 12h; default: the manifest default, capped by the instance)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts runs](#scantor-scripts-runs)	 - Inspect and control script runs


## scantor scripts runs source

Download the snapshot a script run was built from

### Synopsis

Download the snapshot of the script folder a run was built from, as a tar.gz. It is saved as &lt;script&gt;-&lt;run&gt;.tar.gz in the current directory unless --file names another path (- writes to stdout). The size is verified; an existing file is only replaced with --force.

```
scantor scripts runs source <run> [flags]
```

### Examples

```
  scantor scripts runs source 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8
  scantor scripts runs source 4e5f6a7b-8c9d-4e0f-a1b2-c3d4e5f6a7b8 --file - | tar -tz
```

### Options

```
  -f, --file string   write the snapshot to this file (- = stdout)
      --force         overwrite an existing file
  -h, --help          help for source
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor scripts runs](#scantor-scripts-runs)	 - Inspect and control script runs


## scantor tasks

Manage tasks and their workspace files

```
scantor tasks [flags]
```

### Options

```
  -h, --help   help for tasks
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor tasks create](#scantor-tasks-create)	 - Create a task from a scaffold
* [scantor tasks delete](#scantor-tasks-delete)	 - Delete a task with its revisions, images and test runs
* [scantor tasks files](#scantor-tasks-files)	 - Read and change the files of a task's workspace
* [scantor tasks get](#scantor-tasks-get)	 - Show a task
* [scantor tasks import-git](#scantor-tasks-import-git)	 - Import tasks from a git repository
* [scantor tasks list](#scantor-tasks-list)	 - List tasks
* [scantor tasks move](#scantor-tasks-move)	 - Move a task into a group or into your personal space
* [scantor tasks pull](#scantor-tasks-pull)	 - Fast-forward a git-imported task to its remote


## scantor tasks create

Create a task from a scaffold

### Synopsis

Create a task on the platform and scaffold its workspace for a language and a template ("custom" for a hand-written schedule). The task is created in your personal space, or with --group in that group's space, where every member can use it as &lt;group&gt;/&lt;name&gt;; names are unique per space. Edit it in the browser editor, with 'scantor tasks files' or locally (see 'scantor init' and 'scantor push').

```
scantor tasks create <name> [flags]
```

### Examples

```
  scantor tasks create echo --language python
  scantor tasks create origins --language typescript --template tranco --description "HTTP origins of the Tranco list"
  scantor tasks create echo --language python --group team-a
```

### Options

```
      --description string   short description
      --group string         create the task in this group's space (id or name) instead of your personal space
  -h, --help                 help for create
      --language string      task language (python, typescript, javascript, go)
      --template string      schedule template, or "custom" (server default "single")
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks](#scantor-tasks)	 - Manage tasks and their workspace files


## scantor tasks delete

Delete a task with its revisions, images and test runs

### Synopsis

Delete a task: its workspace folder, revisions, snapshots, task images and test runs are removed by a background job. Fails while a scan of the task is not finished. A task is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor tasks delete <task> [flags]
```

### Examples

```
  scantor tasks delete echo --wait
```

### Options

```
  -h, --help               help for delete
      --timeout duration   give up waiting after this duration (0 = no limit)
      --wait               wait until the deletion has finished
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks](#scantor-tasks)	 - Manage tasks and their workspace files


## scantor tasks files

Read and change the files of a task's workspace

```
scantor tasks files [flags]
```

### Options

```
  -h, --help   help for files
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks](#scantor-tasks)	 - Manage tasks and their workspace files
* [scantor tasks files cat](#scantor-tasks-files-cat)	 - Print a file of a task's workspace or of a revision
* [scantor tasks files ls](#scantor-tasks-files-ls)	 - List the files of a task's workspace or of a revision
* [scantor tasks files put](#scantor-tasks-files-put)	 - Write files into a task's workspace
* [scantor tasks files rm](#scantor-tasks-files-rm)	 - Delete a file or folder of a task's workspace


## scantor tasks files cat

Print a file of a task's workspace or of a revision

### Synopsis

Print one file of the task's workspace, or of a published revision with --revision. The content is written as raw bytes into a pipe or file; on a terminal, control characters are shown escaped (\x1b). The API returns at most 1 MiB of a file. With -o json the response object (with base64 content for binary files) is printed instead.

```
scantor tasks files cat <task> <path> [flags]
```

### Examples

```
  scantor tasks files cat echo main.py
  scantor tasks files cat echo scantor.yaml --revision latest
```

### Options

```
  -h, --help              help for cat
      --revision string   read from a revision's snapshot instead of the workspace
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks files](#scantor-tasks-files)	 - Read and change the files of a task's workspace


## scantor tasks files ls

List the files of a task's workspace or of a revision

### Synopsis

List the files below a folder of the task's workspace (default: the task root), or of a published revision with --revision (a number, "latest" or an id). At most 5000 entries are returned.

```
scantor tasks files ls <task> [path] [flags]
```

### Examples

```
  scantor tasks files ls echo
  scantor tasks files ls echo src --recursive=false
  scantor tasks files ls echo --revision 3
```

### Options

```
  -h, --help              help for ls
      --recursive         include subfolders (default true)
      --revision string   list a revision's snapshot instead of the workspace
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks files](#scantor-tasks-files)	 - Read and change the files of a task's workspace


## scantor tasks files put

Write files into a task's workspace

### Synopsis

Write one or more files into the task's workspace (at most 200 per call). Each argument is a task-relative path, optionally followed by =&lt;source&gt;: a local file, or - for stdin. Without a source, the local file with the same relative path is uploaded. Text files are sent as UTF-8, other files as base64. Writes never publish a revision.

```
scantor tasks files put <task> <path>[=<source>]... [flags]
```

### Examples

```
  scantor tasks files put echo main.py scantor.yaml
  scantor tasks files put echo main.py=./build/main.py
  cat main.py | scantor tasks files put echo main.py=-
```

### Options

```
  -h, --help   help for put
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks files](#scantor-tasks-files)	 - Read and change the files of a task's workspace


## scantor tasks files rm

Delete a file or folder of a task's workspace

### Synopsis

Delete one file of the task's workspace, or a folder with --recursive. Deletions never publish a revision.

```
scantor tasks files rm <task> <path> [flags]
```

### Examples

```
  scantor tasks files rm echo old.py
  scantor tasks files rm echo testdata --recursive
```

### Options

```
  -h, --help        help for rm
  -r, --recursive   delete a folder with its content
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks files](#scantor-tasks-files)	 - Read and change the files of a task's workspace


## scantor tasks get

Show a task

### Synopsis

Show a task with its source, cached workspace status and latest revisions. A task is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor tasks get <task> [flags]
```

### Examples

```
  scantor tasks get echo
  scantor tasks get team-a/echo
```

### Options

```
  -h, --help   help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks](#scantor-tasks)	 - Manage tasks and their workspace files


## scantor tasks import-git

Import tasks from a git repository

### Synopsis

Clone an https git repository on the platform and import the task folder below --path. When several task folders exist, the candidates are listed and nothing is imported until you choose them with --select. Private repositories need a git credential ('scantor credentials create' or the web UI), passed with --credential. The tasks are imported into your personal space, or with --group into that group's space; the credential must belong to the same space.

```
scantor tasks import-git <url> [flags]
```

### Examples

```
  scantor tasks import-git https://github.com/example/scans --path tasks/echo
  scantor tasks import-git https://github.com/example/scans --select tasks/echo --select tasks/power
```

### Options

```
      --credential string   id of a git credential for private repositories
      --group string        import into this group's space (id or name) instead of your personal space
  -h, --help                help for import-git
      --path string         folder inside the repository to search (server default ".")
      --ref string          branch, tag or commit (server default "HEAD")
      --select strings      import these candidate folders (repeatable)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks](#scantor-tasks)	 - Manage tasks and their workspace files


## scantor tasks list

List tasks

### Synopsis

List tasks, newest first. Tasks of a group are shown as &lt;group&gt;/&lt;name&gt;, the name that addresses them. Without a filter you see your personal space and the spaces of your groups; admins see every space. --group keeps one group, --user one user's personal space and --mine your personal space and your groups.

```
scantor tasks list [flags]
```

### Examples

```
  scantor tasks list
  scantor tasks list --language python -o json
  scantor tasks list --group team-a
```

### Options

```
      --cursor string     continue a previous listing (the cursor it printed)
      --group string      only tasks of this group (id or name)
  -h, --help              help for list
      --language string   only tasks of this language
      --limit int         maximum number of items (server default 50, max 200)
      --mine              only tasks of your personal space and your groups (for admins, who otherwise see every space)
      --search string     only tasks whose name or description contains this text
      --user string       only tasks of this user's personal space (a user id; others than admins only their own)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks](#scantor-tasks)	 - Manage tasks and their workspace files


## scantor tasks move

Move a task into a group or into your personal space

### Synopsis

Move a task with its workspace folder, revisions, test runs and bundles into another space. --group moves it into one of your groups (an id or a name; admins: any group) and --personal into your own personal space. Moving changes who can see and use it: the members of the target group, or only you, and nobody of the old space any more. A resource that already is in the target space is left as it is. A target you cannot create in is notFound (exit 2). The task's name must be free in the target space (alreadyExists otherwise), its folder must fit into the target workspace (payloadTooLarge), and a task that is being deleted or moved is refused (invalidState). Scans of the task stay where they are. Afterwards the task is addressed by its name in the new space (&lt;group&gt;/&lt;name&gt;, or the bare name for your personal space). A task is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor tasks move <task> [flags]
```

### Examples

```
  scantor tasks move echo --group team-a
  scantor tasks move team-a/echo --personal
```

### Options

```
      --group string   move the task into this group (id or name)
  -h, --help           help for move
      --personal       move the task into your personal space
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks](#scantor-tasks)	 - Manage tasks and their workspace files


## scantor tasks pull

Fast-forward a git-imported task to its remote

### Synopsis

Fetch the git source of an imported task and replace its workspace folder when the remote is a fast-forward. Fails with gitDiverged when the workspace has local changes since the last import or pull, or when the remote history diverged; --force replaces the folder anyway. Pull never publishes a revision. The task's git credential must belong to the task's space: after a move, pull with --credential and a credential of the task's space, or with --no-credential; the pull stores that choice for later pulls. A task is addressed by its name, by &lt;group&gt;/&lt;name&gt; when it belongs to one of your groups (a bare name always means your personal space), or by its id.

```
scantor tasks pull <task> [flags]
```

### Examples

```
  scantor tasks pull echo
  scantor tasks pull team-a/echo --credential 3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c
```

### Options

```
      --credential string   pull with this git credential of the task's space (an id) and store it for later pulls
      --force               replace the workspace folder even with local changes or a diverged remote
  -h, --help                help for pull
      --no-credential       pull without a git credential and clear the stored one
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor tasks](#scantor-tasks)	 - Manage tasks and their workspace files


## scantor templates

List the templates and estimate scan sizes

```
scantor templates [flags]
```

### Options

```
  -h, --help   help for templates
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor templates estimate](#scantor-templates-estimate)	 - Validate a scan config and estimate the number of analyses
* [scantor templates list](#scantor-templates-list)	 - List the templates


## scantor templates estimate

Validate a scan config and estimate the number of analyses

### Synopsis

Apply the template's defaults to a scan config, validate it (JSON Schema and the template's semantic rules) and estimate the number of analyses without network access.

The scan config is given with --config (alias --scan-config) as inline JSON, @file or - for stdin; without it the defaults apply. Referenced uploads need --upload &lt;id&gt;=&lt;lines&gt;.

The output is always JSON on stdout, because the orchestrator runs this command at scan start:
  exit 0: {"expectedTotal": n | null, "exact": bool}
  exit 2: {"issues": [{"path": &lt;JSON pointer&gt;, "message": ...}]}
  exit 3: internal failure

```
scantor templates estimate <template> [flags]
```

### Examples

```
  scantor templates estimate cidr --config '{"cidrs": ["10.0.0.0/16"]}'
  echo '{"upload": "7b0c6e2a-1f3d-4c5e-9a8b-0d1e2f3a4b5c"}' | scantor templates estimate list --config - --upload 7b0c6e2a-1f3d-4c5e-9a8b-0d1e2f3a4b5c=10000
```

### Options

```
      --config string        scan config: inline JSON, @file or - (stdin)
  -h, --help                 help for estimate
      --scan-config string   alias of --config
      --upload stringArray   line count of a referenced upload, as <id>=<lines> (repeatable)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor templates](#scantor-templates)	 - List the templates and estimate scan sizes


## scantor templates list

List the templates

### Synopsis

List the built-in templates with their scan and analysis config schemas.

With -o json the output is {"items": [...]} with the fields of GET /api/templates (name, title, description, scanConfigSchema, analysisConfigSchema, example, resolves) plus version, estimate, dataSources and uploads.

```
scantor templates list [flags]
```

### Options

```
  -h, --help   help for list
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor templates](#scantor-templates)	 - List the templates and estimate scan sizes


## scantor uploads

Upload list files for scans of the list template

```
scantor uploads [flags]
```

### Options

```
  -h, --help   help for uploads
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
* [scantor uploads create](#scantor-uploads-create)	 - Upload a newline-separated list file
* [scantor uploads delete](#scantor-uploads-delete)	 - Delete an uploaded file
* [scantor uploads get](#scantor-uploads-get)	 - Show an uploaded file
* [scantor uploads list](#scantor-uploads-list)	 - List uploaded files
* [scantor uploads move](#scantor-uploads-move)	 - Move an uploaded file into a group or into your personal space


## scantor uploads create

Upload a newline-separated list file

### Synopsis

Upload a newline-separated list file (- reads stdin). Every non-empty line, trimmed, becomes one analysis of a list-template scan that references the upload by id in its scan config. The upload is stored in your personal space, or with --group in that group's space; a scan can only use uploads of its own space. Uploads are content-addressed per space: uploading the same content into the same space again returns the existing upload.

```
scantor uploads create <file> [flags]
```

### Examples

```
  scantor uploads create domains.txt
  scantor uploads create domains.txt --group team-a
  scantor scans start origins@latest --scan-config '{"upload": "<upload id>"}'
```

### Options

```
      --group string   store the upload in this group's space (id or name) instead of your personal space
  -h, --help           help for create
      --name string    display name (default: the file name)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor uploads](#scantor-uploads)	 - Upload list files for scans of the list template


## scantor uploads delete

Delete an uploaded file

### Synopsis

Delete an uploaded list file. Fails while a scan references it.

```
scantor uploads delete <upload> [flags]
```

### Options

```
  -h, --help   help for delete
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor uploads](#scantor-uploads)	 - Upload list files for scans of the list template


## scantor uploads get

Show an uploaded file

### Synopsis

Show an uploaded list file: name, size, line count, SHA-256 and when a scan last used it.

```
scantor uploads get <upload> [flags]
```

### Options

```
  -h, --help   help for get
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor uploads](#scantor-uploads)	 - Upload list files for scans of the list template


## scantor uploads list

List uploaded files

### Synopsis

List the uploaded list files of one space, newest first: your personal space, or with --group the space of one of your groups (admins: any group).

```
scantor uploads list [flags]
```

### Examples

```
  scantor uploads list
  scantor uploads list --group team-a
```

### Options

```
      --cursor string   continue a previous listing (the cursor it printed)
      --group string    list the uploads of this group (id or name) instead of your personal ones
  -h, --help            help for list
      --limit int       maximum number of items (server default 50, max 200)
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor uploads](#scantor-uploads)	 - Upload list files for scans of the list template


## scantor uploads move

Move an uploaded file into a group or into your personal space

### Synopsis

Move an uploaded list file into another space. --group moves it into one of your groups (an id or a name; admins: any group) and --personal into your own personal space. Moving changes who can see and use it: the members of the target group, or only you, and nobody of the old space any more. A resource that already is in the target space is left as it is. A target you cannot create in is notFound (exit 2). The target space must not hold an upload with the same content (alreadyExists), and an upload that a scan or a running test run outside the target space uses is refused (uploadInUse).

```
scantor uploads move <upload> [flags]
```

### Examples

```
  scantor uploads move 1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f --group team-a
  scantor uploads move 1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f --personal
```

### Options

```
      --group string   move the upload into this group (id or name)
  -h, --help           help for move
      --personal       move the upload into your personal space
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor uploads](#scantor-uploads)	 - Upload list files for scans of the list template


## scantor validate

Run every publish check on a task folder with local Docker

### Synopsis

Run the checks a publish runs, on the local Docker daemon: pack, static checks (manifest, required files, Dockerfile policy), image build, describe and type check. The image is tagged scantor-dev/&lt;name&gt;:&lt;hash&gt; and never pushed. Privileged tasks are accepted locally; publishing checks the permission on the server.

The pipeline events are printed as they happen; with -o json one JSON object per line. Exit codes: 0 valid, 2 invalid task content, 3 platform failure (for example Docker unreachable).

Validating needs local Docker, so it is not available with SCANTOR_DEV_MODE=remote (the editor, exit 3): there 'scantor dev run' builds and tests the task on the platform, and 'scantor push' publishes it with every check.

```
scantor validate [dir] [flags]
```

### Examples

```
  scantor validate
  scantor validate ./echo -o json
```

### Options

```
  -h, --help   help for validate
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale


## scantor version

Print the scantor version

### Synopsis

Print the version, commit and image prefix this binary was built with.

```
scantor version [flags]
```

### Options

```
  -h, --help   help for version
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale


## scantor whoami

Show the account of SCANTOR_TOKEN

### Synopsis

Show which orchestrator the CLI talks to (SCANTOR_URL) and the account the API key in SCANTOR_TOKEN belongs to, with the groups you are a member of. Useful to check the CLI configuration.

```
scantor whoami [flags]
```

### Options

```
  -h, --help   help for whoami
```

### Options inherited from parent commands

```
  -o, --output format   output format: human or json (default human)
```

### SEE ALSO

* [scantor](#scantor)	 - Run scanning tasks at scale
