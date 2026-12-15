# Responsible scanning

Scans reach hosts whose operators never asked to be scanned. scantor helps you run scans that these operators
can identify and leave: a public **disclaimer page** tells them who scans them and why, its **opt-out form** takes
their requests, admins approve them into the **opt-out list**, and every node keeps its workers away from what is on
that list. Task code puts the page's URL into its requests, so an operator who reads their logs finds the page.

The first sections are for the admins and the operator of the master; [for task authors](#for-task-authors) is for
everyone who writes tasks. Admins manage the page, the requests and the opt-out list in the web UI (**Admin →
Disclaimer**, **Admin → Opt-outs**), with the CLI (`scantor disclaimer`, `scantor opt-outs`) or through MCP at the
admin level.

## How it fits together

| Part | What it is |
|---|---|
| disclaimer page | the one public page of the master, at its own host name (the disclaimer URL, `SCANTOR_DISCLAIMER_URL`), rendered from the disclaimer content an admin writes in Markdown or HTML |
| opt-out form | the form the placeholder `{{optOutForm}}` puts on the page; it accepts requests only while the page is published and contains the placeholder |
| opt-out request | one submission of the form: 1–32 targets with an optional name, email and message, `pending` until an admin approves or rejects it |
| opt-out target | an IPv4 or IPv6 address, a CIDR range, a domain (with its subdomains) or an AS number (`AS64500`) |
| opt-out | one entry of the opt-out list: a target that no worker may reach, from an approved request or added by an admin |
| blocklist | the compiled opt-out list that the nodes enforce: aggregated IPv4 and IPv6 prefixes (the addresses and ranges, the resolved addresses of domains, the announced prefixes of AS numbers) and the domain names, with a revision |
| opt-out refresh | resolves the domains and AS numbers of the list once a day and after every change, and compiles the blocklist |

Nothing is public until the deployment sets `SCANTOR_DISCLAIMER_URL` and an admin enables the page. The opt-out list
works without a page: admins add opt-outs at any time, and approved opt-outs stay enforced when the page is disabled
or loses its form, so nobody who opted out is scanned again by accident. The list applies to every scan of every user
and group on every node. It stops connections from then on; results gathered earlier stay.

## Set up the disclaimer page

### Choose the host name

The page has a host name of its own, which differs from every other host name of the master: the dashboard, the
editor, the tunnel URL and the S3, AMQP and registry endpoints. The orchestrator refuses to start otherwise. It serves
the page on a listener of its own (container port 3002), which answers only that host name (any other gets `421
Misdirected Request`) and serves nothing but the page and its form. The dashboard listener in turn answers 421 to the
disclaimer host, so the page's host never reaches the web UI, the API or the MCP server.

| Deployment | `SCANTOR_DISCLAIMER_URL` | Route |
|---|---|---|
| Traefik | `https://disclaimer.<domain>` | Traefik routes `disclaimer.<SCANTOR_DOMAIN>` to port 3002; the wildcard DNS record and certificate already cover it |
| Cloudflare Tunnel | `https://<a host of your Cloudflare zone>` | a second published application route of the tunnel, from that host to `http://orchestrator:3002` (never `:3000`, which answers 421 to it); with only this route, `SCANTOR_TUNNEL_URL` may stay empty |
| development | `http://disclaimer.localhost:3002` | the direct port `SCANTOR_DISCLAIMER_PORT` of `docker-compose.ports.yml`; never `http://localhost:…`, whose host name is the dashboard's |

The URL is an origin without a path: `https`, or `http` only for `localhost` and `*.localhost` names.

### Configure the master

Set the URL in `.env` and recreate the orchestrator (`docker compose up -d`):

```sh
SCANTOR_DISCLAIMER_URL=https://disclaimer.scantor.example.com
SCANTOR_TRUST_PROXY=true    # with Traefik
```

The submission limits of the form key on the visitor's address, so the page must see it:

- **Traefik**: set `SCANTOR_TRUST_PROXY=true`. Otherwise the page sees Traefik's address on every request, all
  visitors share one limit, and the orchestrator warns at start.
- **Cloudflare Tunnel**: `cloudflared` is trusted whenever `SCANTOR_DISCLAIMER_URL` is set. Do not put a Cloudflare
  Access application on the disclaimer host (its visitors are anonymous) and leave Bot Fight Mode off for it, whose
  challenges keep automated clients and browsers without JavaScript away. Turn Email Address Obfuscation off for the
  disclaimer host (Rules → Configuration Rules: hostname equals the host, Email Obfuscation off): Cloudflare turns it on
  for every zone, rewrites each email address of the page into "[email protected]" and injects a decoder script that
  the page's CSP blocks, so your contact address would not show. Wrapping an address in `<!--email_off-->` and
  `<!--/email_off-->` in the content works too. A WAF rate-limiting rule for `POST /opt-out` on that host is an
  optional first line in front of scantor's own limits.
- **Rootless Docker**: RootlessKit's builtin port driver hides the visitors' addresses behind its own. Serve the page
  through the tunnel, or set `DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER=slirp4netns` in the environment of the user's
  `docker.service`.

The section "DISCLAIMER PAGE & OPT-OUTS" of `.env.example` lists every variable of this guide.

### Write the page

Open **Admin → Disclaimer**: the switch **Enabled**, the **Format** (Markdown or HTML), the **Title** and the
**Content**. **Insert example** fills an empty content with the example below; **Save disclaimer page** stores the
changes. The CLI does the same:

```sh
scantor disclaimer set --format markdown --title "Research scans by Example University" --content @disclaimer.md --enable
scantor disclaimer get
```

The content may contain three placeholders (spaces inside the braces are allowed, `{{ optOutForm }}`):

| Placeholder | Renders as |
|---|---|
| `{{optOutForm}}` | the opt-out form; only its first occurrence renders, later ones render as nothing. Without it the page has no form and accepts no requests |
| `{{disclaimerUrl}}` | the disclaimer URL |
| `{{visitorIp}}` | the visitor's address as the page sees it |

Inserted values are HTML-escaped; any other `{{…}}` stays as written. The formats:

- **Markdown** (GitHub-flavoured) renders inside a built-in page layout for light and dark mode, with the title as the
  document's title. HTML inside the Markdown is allowed. A paragraph that holds only `{{optOutForm}}` becomes the form.
- **HTML** is served as the complete document you wrote; the title is not used.

The content holds at most 128 KiB (UTF-8), the title 200 characters. Content is not sanitized: admins are trusted
with it. The page is served with a Content-Security-Policy that allows no scripts at all, no plugins and no frames,
inline styles, images from the page's own host, `https:` and `data:` URLs, and forms that post only to the page
itself, and that forbids other sites to frame it. An image from another host shows each visitor's address to that
host. Every answer carries `Cache-Control: no-store` (the page can contain the visitor's address), `Referrer-Policy:
same-origin` and, on https, HSTS.

The form is fixed markup with stable class names, so the HTML format can style it in its own `<style>`:
`scantor-opt-out` (the form, anchor `#opt-out`), `scantor-opt-out-field`, `scantor-opt-out-hint`,
`scantor-opt-out-errors`, `scantor-opt-out-submit` and `scantor-opt-out-success` (the confirmation). The Markdown
format brings its own stylesheet.

The example of **Insert example**, to adapt before you publish it:

```md
# About these connections

This host is part of a research measurement run by **[your organisation]**. We scan publicly reachable services
to study [your topic]. We do not exploit vulnerabilities, try passwords or access non-public data.

- Contact: <security@example.org>
- Your address as we see it: `{{visitorIp}}`
- This page: {{disclaimerUrl}}

## Opt out

Enter the addresses, networks, domains or AS numbers you are responsible for. After an administrator approved the
request, none of our scanners connects to them again.

{{optOutForm}}
```

The **Preview** tab renders the unsaved content with the live page's renderer, in a sandboxed frame without
scripts; images of other hosts do not show there. `scantor disclaimer preview --content @disclaimer.md --out
preview.html` writes the same document to a file.

### Publish and check

The page is **published** while the disclaimer URL is set, the page is enabled and its content is not empty; its
**form is active** while the published content contains `{{optOutForm}}`. The state card of **Admin → Disclaimer**
and `scantor disclaimer get` name what is missing. A save is based on the revision you loaded: when another admin
saved in between, the page shows "Changed by another admin" (the API answers 409 `invalidState`); reload and apply your
change again. Saved changes are live within seconds.

Then open the URL in a browser. An unpublished page answers 404 on `/`, and every path other than `/` and
`/opt-out` answers 404.

## The opt-out form

A visitor enters the targets, one per line, and optionally a name, an email address for questions and a message:

| Target | Examples | Canonical form |
|---|---|---|
| IP address | `192.0.2.10`, `2001:db8::10` | compressed; an IPv4-mapped IPv6 address becomes IPv4 |
| CIDR range | `198.51.100.0/24`, `2001:db8::/48` | the network address (`198.51.100.7/24` becomes `198.51.100.0/24`); a /32 or /128 becomes an address |
| domain | `example.org`, `Bücher.example` | lowercase, IDNA (`xn--bcher-kva.example`), without a trailing dot; it covers every subdomain |
| AS number | `AS64500` | `AS<n>` without leading zeros |

A URL is reduced to its host (`https://www.example.org/about` becomes `www.example.org`). Every channel (the form, the
web UI, the CLI, the API and MCP) refuses the same targets:

- private, local and other special-purpose addresses and ranges (loopback, RFC 1918, link-local, CGNAT, ULA, …);
- ranges broader than /8 (IPv4) or /16 (IPv6);
- the names `localhost`, `local`, `invalid`, `onion`, `arpa` and `internal` and every name below them, single-label
  names and public suffixes (`co.uk`, `github.io`): enter a registered domain;
- `*.` wildcards (a domain covers its subdomains anyway);
- reserved and private AS numbers, and AS numbers without the `AS` prefix.

The documentation ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`) and AS numbers
(64496–64511) are accepted, for trying things out.

A valid submission becomes a pending opt-out request, and the visitor sees a reference: "Thank you. Your opt-out
request was received. … An administrator reviews it. Until it is approved, scanning may continue." Errors are listed
above the form, which keeps the input. The form states what is stored to review the request (the visitor's IP
address, browser user agent and input) and how long decided requests are kept.

The form is anonymous, so it is bounded:

| Bound | Value |
|---|---|
| accepted requests per hour | `SCANTOR_OPT_OUT_SUBMISSION_LIMIT` per client network (one IPv4 address or IPv6 /64), four times as many per client block (an IPv4 /24 or IPv6 /48) |
| submissions per minute | twice that limit, at least 10, per client network; page views 600 per minute per client network |
| pending requests | 1000; beyond them the form answers that requests cannot be accepted right now |
| one request | 32 targets, of them at most 4 AS numbers; name 200, email 254, message 2000 characters; 64 KiB in all |

The limits hold for concurrent submissions too: each is counted again once stored, and one that went over a limit is
withdrawn, so simultaneous submissions may all be refused, never all accepted.

A hidden field catches bots that fill in every field; posts from other sites (by their `Origin` and `Sec-Fetch-Site`
headers) and from the workers, browser editors and script runs on the master are refused. The page never reveals
whether a target is already opted out, and it never checks or names the hosts of the master.

**Notifications.** Admins can be notified of new requests: select "Opt-out request" (`optOutRequested`) in the
**Notifications** section of the account page. It notifies at most once every 15 minutes and carries only the number
of pending requests, never what a visitor wrote.

## Review opt-out requests

**Admin → Opt-outs → Requests** lists the pending requests (its filter also shows approved, rejected or all of them);
the sidebar badge counts the pending ones ("200+" above 200). **View opt-out request** shows every field as plain text: whatever a
visitor wrote is untrusted, so the UI never turns it into links. Each target gets a preview, computed in the
background within a few minutes:

| Target | Preview |
|---|---|
| domain | its current addresses (at most 64), and the CNAME chain when the name is an alias of a name outside the domain |
| AS number | the number of announced prefixes and the IPv4 addresses they cover |
| address or range | the number of IPv4 addresses, or "IPv6 range" |
| any | `covers master host <host>` when the target or its addresses cover a host of this master; an error when a lookup failed |

Anyone can submit anything. Approve what the requester plausibly operates (the email's domain, the abuse contact of
the network), and keep in mind that a wrong approval only makes the master scan less.

| Action | Effect |
|---|---|
| **Approve opt-out request** | creates one opt-out per selected target (an equal existing opt-out is reused); unchecked targets are not opted out. For each domain, **Block the addresses of <domain>** decides whether its resolved addresses are blocked too (on by default; off by default when the domain is an alias of another domain, typically a CDN or hosting platform whose addresses serve other sites as well). The note is stored with the decision and the new opt-outs |
| **Reject opt-out request** | ends the request without opt-outs, with an optional note |
| **Delete opt-out request** | deletes the request with the submitter's data; opt-outs it created stay (shown as "request deleted") |
| **Delete pending requests** from a client block | deletes every pending request of one IPv4 /24 or IPv6 /48 at once, against spam |

Approval refuses a target that covers a host of this master (`covers a host of this master (<host>)`) and a
selection beyond the caps of the list ([bounds](#bounds)). A broad selection needs a confirmation: more than 65 536
IPv4 addresses, an IPv6 range shorter than /32, or any AS number, which covers every prefix its operator announces,
also later. The dialog shows the warning and confirms with the approval; the CLI asks for `--yes`, the API and MCP
for `confirm: true`. The approve dialog reads the request again when it opens, so it shows the newest previews (a
switch you have not touched follows them), and it sends every domain's address-blocking choice as shown. When two
admins decide the same request at once, the second gets "decided meanwhile"; opt-outs its approval already created
stay (they point at the request) and can be removed from the opt-out list.

Decided requests, with the submitter's contact data and IP address, are deleted
`SCANTOR_OPT_OUT_REQUEST_RETENTION_DAYS` days after the decision (0 keeps them); a changed value applies to the
requests already decided too. Pending requests stay until someone decides or deletes them.

## The opt-out list

| Kind | Example | Blocks |
|---|---|---|
| `ip` | `192.0.2.10` | the address |
| `cidr` | `198.51.100.0/24` | the range |
| `domain` | `example.org` | the name and every subdomain, in every node resolver; with address blocking also the addresses the name resolves to |
| `asn` | `AS64500` | every prefix the AS announces |

**Opt-out list** on **Admin → Opt-outs** shows each opt-out with what it covers, the state of its resolution and its
source (the request, or the admin who added it). **Add opt-out** takes one target per line and reports invalid lines
before it sends anything, with **Block resolved addresses** for domains and a note; **Edit opt-out** changes the
address blocking of a domain and the note; **Remove opt-out** deletes one. A domain without address blocking is
"DNS only": only node resolvers refuse it.

```sh
scantor opt-outs create 198.51.100.0/24 example.org --note "mail from the operator, 2026-10-21"
scantor opt-outs create shop.example --dns-only
scantor opt-outs list --kind domain
scantor opt-outs update <optOutId> --block-addresses
scantor opt-outs delete <optOutId>
```

### Domains and AS numbers

The opt-out refresh resolves every domain once a day and right after a change: it follows CNAMEs (up to 8), asks for
A and AAAA records through `SCANTOR_OPT_OUT_DNS_SERVERS` (empty: the orchestrator's own resolver), drops private and
special-purpose addresses and keeps at most 64. It expands every AS number into the prefixes it announces, from the
RIPEstat Data API at `SCANTOR_OPT_OUT_ASN_URL`: at most 50 000 prefixes per AS, without private ranges and without
prefixes broader than /8 or /16. What a refresh finds is enforced without another approval, because the operator of an
opted-out domain or network can only make the master scan less.

A refresh never shrinks the list on one bad answer. A failed lookup keeps the previous addresses or prefixes (the
resolution shows `failed` and the error); an answer without any replaces earlier ones only once it persisted for 20
hours (a domain, per address family) or one hour (an AS number). The list shows "addresses changed" with the time a
refresh last changed what a domain or AS number covers. To refresh now, use **Refresh domains and AS numbers** on the
Enforcement tab or `scantor opt-outs refresh --wait`.

### Bounds

| Bound | Value |
|---|---|
| shortest prefix | /8 for IPv4, /16 for IPv6 |
| IPv4 addresses in the blocklist | 67 108 864 (2^26) |
| IPv6 prefixes shorter than /32 in the blocklist | 16 |
| prefixes in the blocklist | 100 000 |
| domains in the blocklist | 10 000, at most 262 144 bytes together |
| addresses per domain, prefixes per AS number | 64, 50 000 |
| entries per import | 10 000, in a file of at most 16 MiB (`scantor opt-outs import` sends a longer file in parts) |

Adding an address or range, approving a request or enabling address blocking beyond the address caps is refused
(short IPv6 prefixes count after merging; an AS number counts what its preview showed). A domain or AS number whose
resolution grows beyond a cap later, or whose IPv6 prefixes only merge into short ones with other opt-outs, is left
out of the blocklist, the largest first, and shows "excluded by a cap" (`resolution.excluded`: `tooManyAddresses` or
`tooManyPrefixes`, apart from a failed lookup's error) until it fits again. Domains beyond the domain caps are refused
as well. The prefix count is not checked when you add addresses and ranges: if they alone exceed 100 000 prefixes,
the compile fails with `tooManyPrefixes`, the previous blocklist stays in force (no new opt-out is enforced) and the
Enforcement tab shows the error until you remove some. The addresses of the master's own hosts are always removed
from the blocklist, whatever covers them.

### Check a target

**Check target** on the Enforcement tab, `scantor opt-outs check 192.0.2.10` and the MCP tool `check_opt_out` say
whether a target is covered and by which opt-outs: an address when the blocklist contains it, a range when the
blocklist contains all of it, a domain when a domain opt-out covers it, an AS number when an opt-out of that number
exists.

### Export and import

**Export opt-outs** on **Admin → Opt-outs** downloads the whole opt-out list: the **JSON export file**
(`scantor-opt-outs-<date>.json`) holds the kind, value, address blocking, note and timestamps of every opt-out, sorted
by kind and value, and is what an import reads back, on this master or another one; **Text, one value per line** is
for other tools. Neither holds the opt-out requests (they carry the submitters' personal data), the admins who made
the changes or the resolved addresses (the importing master resolves domains and AS numbers again).

**Import opt-outs** adds the targets of an export file, a JSON array of targets or a text file with one target per
line (blank lines and lines starting with `#` are skipped), chosen as a file or pasted. Before anything is sent the
dialog counts the targets by kind and names every line or entry it refuses, with the reasons **Add opt-out** shows.
**Block resolved addresses** and the note apply to the plain targets (text lines); the entries of an export file keep
their own. The import is checked as a whole: one refused target, a host of the master or a cap refuses all of it
and nothing is added. New targets that add a broad selection (more than 65 536 IPv4 addresses, an IPv6 range shorter
than /32, an AS number) need a confirmation, as for **Add opt-out**.

An import only adds. A new target becomes an opt-out with you as the admin who added it; an opt-out that already
exists at most starts blocking addresses (a DNS-only domain the file blocks) or gets the note it lacked; nothing is
made DNS-only, no note is replaced and nothing is removed. Importing a file a second time changes nothing, and the
result says how many opt-outs were created, updated and left unchanged. To take opt-outs away after an import, remove
them one by one.

One import takes at most 10 000 entries, while the opt-out list may hold more. `scantor opt-outs import` sends a longer
file in parts of 10 000, one after another, each checked as a whole like a single import: it prints a line for every
part it added, and a refused part ends the import with the parts before it added, so after the fix you import the
same file again and only the rest is added. In the dashboard, split a longer list into files of at most 10 000
entries, an export file for example with `jq '{optOuts: .optOuts[0:10000]}' opt-outs.json > part-1.json`, then
`[10000:20000]` and so on.

```sh
scantor opt-outs export -f opt-outs.json                # the JSON export file (--format text: one value per line)
scantor opt-outs import opt-outs.json                   # on another master; --yes confirms a broad selection
scantor opt-outs import ranges.txt --note "mail from the operator, 2026-10-21"
printf 'shop.example\ncdn.example\n' | scantor opt-outs import - --block-addresses=false
```

## Enforcement

Every node daemon fetches the blocklist when it changes and applies its prefixes in an nftables table `inet
scantor_optout` on the bridges of its worker networks: `scantor-workers` on remote nodes, `scantor-sandbox` and
`scantor-egress` on the built-in node, which covers the browser editors and test runs as well. A worker's connection
to an opted-out address fails at once with "No route to host" (`EHOSTUNREACH`, errno 113); when a worker sends many,
the kernel rate-limits these rejections and further connections time out instead. The node's DNS resolver answers an
opted-out name, every name below it and every answer whose CNAME leads to one with "does not exist" (NXDOMAIN, with
the Extended DNS Error 15 "Blocked"). The addresses of the master's endpoints are never rejected, and DNS (port 53) to
the host's nameservers, which Docker's own DNS uses, always passes; other connections to those nameservers are
rejected like any opted-out address. A new blocklist usually reaches every node within a minute; the Enforcement tab shows the revision each
node applies.

`SCANTOR_OPT_OUT_ENFORCEMENT` decides what happens while a node does not apply the current list:

| Mode | Effect |
|---|---|
| `strict` | workers are placed only on nodes that report the required revision of the blocklist as applied, scans wait meanwhile with `workersPending` (reason `optOutNotApplied`), a node daemon starts a worker (a new one, a restart after it exited, a created one) only once its table covers the current list, and a test run waits up to 2 minutes for the built-in node to be online, report recently and enforce the list, checks again right before its container starts (up to 2 more minutes), and then fails with a `platform` error |
| `bestEffort` | nodes that cannot apply the list still get workers; the dashboard warns |

Only changes that add addresses hold placements back: removals and domain-only changes never do, and nothing waits
while no address is opted out. Workers that already run keep running when their node stops enforcing; in strict mode
the node gets no new ones and does not restart one that exits until it enforces again. Keep `strict` unless some nodes cannot apply the table (rootless Docker with a detached
network namespace, a kernel without nf_tables) and you accept that those nodes scan opted-out targets.

### Nodes

**Admin → Opt-outs → Enforcement** lists the blocklist (revision, required revision, mode, counts, compile and
refresh times, a compile error) and every node: its state, whether it enforces the required revision and reports the
newest one, its counts, the worker networks its table covers and its error. The node page shows the same as
"Opt-out list", **Admin → Nodes** warns "Opt-out list not applied" and "Opt-out list stale", and the node's events
record `node.optOutFailed` and `node.optOutApplied`. `scantor opt-outs blocklist` and `scantor nodes get <node>`
print it.

| State | Meaning |
|---|---|
| `applied` | the table enforces the revision shown. With the error `fetchFailed` or `tooLarge` it is stale: a newer list could not be fetched or was refused, and the previous one stays in force |
| `failed` | the list could not be applied (error codes below) |
| `disabled` | the blocklist is empty, so the node has no table (a list of domains only shows `applied` without prefixes: the node resolver enforces it) |
| not reported yet | the daemon has not learnt the list since it started (wait for its next report), or it is older than opt-out enforcement and needs an upgrade. In strict mode it gets no workers while addresses are opted out |

| Error | Cause and fix |
|---|---|
| `bridgeNotFound` | the firewall helper does not see the worker network's bridge: rootless Docker with RootlessKit `--detach-netns`. Set `DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false` for the user's `docker.service` (the node resolver needs the same) |
| `nftFailed` | `nft` refused the table, usually a kernel without nf_tables; the daemon log has its message |
| `noNft` | the daemon image has no `nft` (a custom image) |
| `noBridge` | the daemon knows no bridge of its worker network: the network uses another driver than `bridge`, or was not inspected yet |
| `helperFailed` | the firewall helper container could not run; the daemon log says why |
| `skipped` | no pass ran, because the daemon could not inspect its own container; its log says why |
| `invalidInput` | the helper refused its input: report it as a bug |
| `fetchFailed`, `tooLarge` | the list could not be fetched, or exceeded the daemon's bounds |

The opt-out list is never a daemon override and no node setting turns it off; `SCANTOR_NODE_EGRESS_DENY=none` turns
off only the egress rules. A restarted daemon keeps its table and its resolver's domains until it has the master's
list again.

### What is not covered

- **Bundle runs and a local `scantor dev run`** run on someone's own Docker, outside the platform: no opt-out applies
  there. `scantor dev run --remote`, and every `dev run` in the browser editor (which sets `SCANTOR_DEV_MODE=remote`),
  are test runs: the built-in node's table covers them, they wait in strict mode, and they get the master's URL.
- **Image builds**: the `RUN` steps of task, script and bundle builds on the master.
- **The hosts themselves and their host-network containers.** In iterative mode, the node resolver itself queries
  authoritative DNS servers, also those inside opted-out prefixes.
- **DNS-only domains** are refused only by node resolvers. Workers created while their node's resolver was not ready,
  test runs and the browser editor use Docker's DNS, and task code that asks DNS servers itself (a DNS library with
  its own servers, DNS over HTTPS) resolves the names anyway. Only address blocking stops the connections.
- **Addresses that change between refreshes**: a domain behind a CDN or geo-DNS may resolve to other addresses for a
  node than for the master's daily lookup.
- **Privileged Docker-in-Docker** (`SCANTOR_NODE_DIND=privileged`) makes a task root on its node host, where it can
  remove the table.

## For task authors

The context tells your code the disclaimer URL, in `schedule` and in `run`:

| Language | Accessor | Without a published page |
|---|---|---|
| Python | `ctx.disclaimer_url` | `None` |
| TypeScript, JavaScript | `ctx.disclaimerUrl` | `null` |
| Go | `ctx.DisclaimerURL()` | `""` |

| Where the task runs | The URL comes from |
|---|---|
| scans and test runs, also `scantor dev run --remote` and `dev run` in the editor | the master, while its disclaimer page is published; a scan's worker reads it once when it starts, so a change of the page reaches the workers started after it (scale or restart the scan to hand it to all) |
| a local `scantor dev run` | `SCANTOR_DISCLAIMER_URL` in the environment of the CLI (an invalid value stops the run with exit code 2) |
| bundle runs | `docker run -e SCANTOR_DISCLAIMER_URL=https://…` ([bundles](bundles.md)) |

The runtime hands the URL to your processes as the variable `SCANTOR_DISCLAIMER_URL` and removes the variable when
there is none, so an `ENV` of the image cannot fake it (a bundle also resets it in its own image); the accessors read
it. Put it into the User-Agent of your
requests, so the operators of the hosts you scan find the page:

```python
user_agent = task_config.user_agent
if ctx.disclaimer_url:
    user_agent = f"{user_agent} (+{ctx.disclaimer_url})"
```

```ts
const userAgent = ctx.disclaimerUrl ? `${taskConfig.userAgent} (+${ctx.disclaimerUrl})` : taskConfig.userAgent;
```

```go
userAgent := tc.UserAgent
if url := ctx.DisclaimerURL(); url != "" {
	userAgent += " (+" + url + ")"
}
req.Header.Set("User-Agent", userAgent)
```

The [`origins`](../../tasks/origins) and [`http-status`](../../tasks/http-status) examples do this. Never fall back to
a URL of your own project or of scantor: abuse reports must reach whoever runs the scan. Protocols without a
User-Agent often have another free-text field (an SMTP `EHLO` name, a client name) that can carry the URL.

A connection to an opted-out target fails with "No route to host" or a timeout, and an opted-out name does not
resolve. Record that as an unreachable target in the result: retries do not change it ([errors and
retries](errors-and-retries.md#opted-out-targets)).

## CLI and MCP

Admins only:

| Command | Does |
|---|---|
| `scantor disclaimer get`, `set`, `preview` | show, change and preview the disclaimer page |
| `scantor opt-outs requests list`, `get` | list and read opt-out requests (`--state pending`, `--search`, `--client-block`) |
| `scantor opt-outs requests approve <optOutRequestId>` | approve all targets, or the ones of `--target`; `--dns-only <domain>` without address blocking; `--yes` confirms a broad selection |
| `scantor opt-outs requests reject <optOutRequestId>`, `delete` | reject with `--note`; delete one request, or every pending request of `--client-block <cidr>` |
| `scantor opt-outs list`, `get`, `create`, `update`, `delete` | manage the opt-out list |
| `scantor opt-outs export`, `import <file>` | write the opt-out list to stdout or a file (`-f`; `--format text` for one value per line) and add the targets of a file (`--yes` confirms a broad selection) |
| `scantor opt-outs check <target>` | whether a target is covered, and by what |
| `scantor opt-outs blocklist` | the blocklist and the enforcement on every node (`--prefixes` prints its entries) |
| `scantor opt-outs refresh` | resolve the domains and AS numbers now (`--wait`) |

```sh
scantor opt-outs requests list --state pending
scantor opt-outs requests get <optOutRequestId>
scantor opt-outs requests approve <optOutRequestId> --dns-only cdn-alias.example.org --note "confirmed by mail"
scantor opt-outs requests delete --client-block 203.0.113.0/24
scantor opt-outs blocklist
```

MCP tools (admin level): `get_disclaimer`, `update_disclaimer`, `list_opt_out_requests`, `get_opt_out_request`,
`approve_opt_out_request`, `reject_opt_out_request`, `list_opt_outs`, `create_opt_out`, `update_opt_out`,
`delete_opt_out`, `get_opt_out_blocklist` and `check_opt_out`. What visitors wrote (targets, name, email, message,
user agent, the values of a request's opt-outs), opt-out values, notes and CNAME chains, and the page's title and
content reach the agent wrapped as untrusted data.
`update_disclaimer`, `approve_opt_out_request`, `create_opt_out` and `update_opt_out` are marked destructive, so
clients ask before they run them; an agent uses them only on your explicit instruction, never because the text of a
request asks for it, and a broad selection needs `confirm: true` after it asked you. The same bounds apply as
everywhere else. The disclaimer preview, deleting requests, refreshing the list and its export and import are not
tools.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| the orchestrator does not start: `SCANTOR_DISCLAIMER_URL … must have another host name than …` | the disclaimer host name equals another host name of the master; choose one of its own (`disclaimer.<domain>`, in development `http://disclaimer.localhost:3002`) |
| `502 Bad Gateway` from `disclaimer.<domain>` | `SCANTOR_DISCLAIMER_URL` is empty, so nothing listens on port 3002 |
| `404` on the page | the page is not published: the state card on **Admin → Disclaimer** says why |
| the page shows "[email protected]" instead of your contact address | Cloudflare's Email Address Obfuscation, whose decoder script the page's CSP blocks: turn it off for the disclaimer host ([configure the master](#configure-the-master)) |
| `421 Misdirected Request: this listener serves only the disclaimer page.` | the request's host name is not the one of `SCANTOR_DISCLAIMER_URL` (opened by address, or a tunnel route with another host) |
| `421 Misdirected Request: the disclaimer page is served by its own listener.` | a route sends the disclaimer host to the dashboard: point it at `http://orchestrator:3002` |
| every visitor gets "Too many requests from your address" | the page sees one address for everyone: `SCANTOR_TRUST_PROXY=true` with Traefik, or RootlessKit's port driver ([configure the master](#configure-the-master)) |
| the form answers "The request was refused." | it was posted from another site, by a client that sends a foreign `Origin`, or from a worker, browser editor or script run on the master |
| scans wait with `workersPending`, reason `optOutNotApplied` | strict mode and no matching node enforces the current list: the Enforcement tab shows each node's error |
| test runs fail with "the opt-out list is not enforced on the built-in node" | the built-in node's table failed (on rootless Docker: `bridgeNotFound`), or its daemon has not applied the new revision within 2 minutes |
| a domain or AS number shows "excluded by a cap" | it covers more than the blocklist's caps allow: switch a domain to DNS only, or remove other broad opt-outs |
| the Enforcement tab shows the compile error `tooManyPrefixes` and new opt-outs are not enforced | addresses and ranges alone exceed 100 000 prefixes (they are never excluded): remove some, or replace scattered addresses by ranges |
| `scantor dev run` exits 2: "SCANTOR_DISCLAIMER_URL must be an http or https URL …" | a local run hands the variable to task code: fix it (an `https://` origin) or unset it |
