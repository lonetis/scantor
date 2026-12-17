# Exports

An **export** renders the analyses of one scan into files you download: one JSON Lines or CSV file, or a
**parquet export** of typed tables that you query with DuckDB, Polars or pandas, together with lists that download
every file the analyses stored. Exports are masked like every other view of a scan: secret config and result values
are `***`.

| Format | What you get | Best for |
|---|---|---|
| JSON Lines (`jsonl`) | one file, one masked analysis document per line, or only the fields you choose | scripts and `jq`, agents, small and medium scans |
| CSV (`csv`) | one file, one row per analysis with the columns you choose; nested values are JSON text | spreadsheets |
| Parquet (`parquet`) | typed tables of the analyses and of their files in parts, an export manifest, checksums and download lists for wget, aria2c and the CLI; the scan's files are linked, not copied | large scans, dashboards, analysis in DuckDB, Polars or pandas, downloading every file of a scan |

A JSON Lines or CSV export can stream straight to you (inline, up to a number of analyses the operator sets) or run
in the background; a parquet export always runs in the background. Background exports are kept for a number of days
the operator sets, counted from their creation, and then deleted.

## Create an export

Every export selects analyses the same way: by status (`succeeded`, `failed`, …), by a MongoDB filter over the
analyses (the rules of queries apply), and by `afterSeq`, which skips the analyses up to a seq. Without a selection
it holds every analysis of the scan. You can export a scan in any state except a deleted one or one being deleted.
A parquet export of a scan that is still running holds the analyses up to the highest seq when it started, and its
export manifest says that it is not complete. A parquet export that fails keeps no tables: they are deleted when it
fails, so start a new one.

### In the web UI

On the scan page choose **Export results** in the scan controls, **New export** on the **Exports** tab, or
**Export these results** in the query console (which takes over the console's filter). The dialog offers
**JSON Lines (.jsonl)**, **CSV (.csv)** and **Parquet (tables and download lists)**, a status selection or a JSON
filter, and for JSON Lines and CSV the fields (at most 64 dot paths). **Start export** creates a background export;
the **Exports** tab shows it with its state, rows, size and, for a parquet export, the number and size of its files
and its progress while it runs. A toast says when it is ready: with **Download** for JSON Lines and CSV, with
**Show download links** for a parquet export.

### With the CLI

```sh
scantor export <scan> > results.jsonl                                    # inline JSON Lines to stdout
scantor export <scan> --format csv --fields seq,config,result --file results.csv
scantor export <scan> --background --file results.jsonl                  # large scans: wait, then download
scantor export <scan> --format parquet --status succeeded --wait         # parquet: always in the background
scantor exports list --scan <scan>
scantor exports get <export> --wait
scantor exports delete <export>
```

`--format parquet` implies `--background`. `--fields` and `--file` apply only to JSON Lines and CSV: with parquet
they exit with code 2 before anything is created, because a parquet export always holds every field and many
files. With `--wait`, the command prints the commands that download the ready export on stderr:
`scantor exports download <export> --files` and `scantor exports links <export>`. The [CLI reference](cli.md) lists
every flag.

### Through MCP

Agents export with `export_scan {"scanId": "…", "format": "jsonl", "wait": 50}` and follow it with `get_export`,
whose `download.url` is a link valid for 10 minutes. `format: "parquet"` works too: a ready parquet export carries a
`parquet` summary with a 10-minute link of its export manifest and its SHA-256, but **no tool returns export links**,
so an agent cannot download the tables or the files. Agents read JSON Lines; parquet exports are for you, from the
web UI or the CLI.

## Parquet exports

### What a parquet export holds

A downloaded parquet export is one directory, `scantor-export-<first 8 characters of the export id>` by default:

```
scantor-export-0f6c1a2b/
├── manifest.json                                    the export manifest
├── SHA256SUMS                                       checksums of the export manifest, every table part and list
├── index.txt                                        the download list of the export's own objects (wget saves it)
├── tables/
│   ├── analyses/part-00000-3f2a9c1e.parquet         one row per analysis
│   └── files/part-00000-3f2a9c1e.parquet            one row per file of those analyses
├── lists/
│   ├── files-00000-3f2a9c1e.txt                     download list of the part's files for wget
│   ├── files-00000-3f2a9c1e.aria2                   the same for aria2c, with each file's SHA-256
│   └── files-00000-3f2a9c1e.sha256                  checksums of the part's files for sha256sum -c
└── files/<seq>/<fileId>/<safeName>                  the files, when you download them too
```

The scan's files stay where the scan stored them: the export only lists them, so it is small even for a scan with
terabytes of files, and you choose whether to download the tables alone or the files too.

**Parts.** Both tables are split into parts by `seq`: part *n* of the analyses table and part *n* of the files
table cover the same analyses, sorted by `seq`. A part ends after a number of analyses or of files that the operator
sets, or after about 1 GiB of analysis data, whichever comes first; a part with files has its own three download
lists. Part names carry a random write id (`part-00000-3f2a9c1e`), so read the tables with a glob such as
`tables/analyses/*.parquet` instead of naming parts. An export without analyses has one empty part 0, so globs
always match. Every part of an export has exactly the same columns.

**Files.** A file is saved as `files/<seq>/<fileId>/<safeName>`: `safeName` is the stored name with every character
other than letters, digits, `.`, `_` and `-` replaced by `_`, cut to 128 characters. The original name, which the
scanned target or the task chose and which may be anything, is only in the `name` columns. Each file has a
directory of its own, so files of the same name never collide.

### The analyses table

One row per analysis, sorted by `seq`. Column names are scantor's JSON keys, so `error.type` or
`timings.durationMs` are the same paths as in queries, CSV fields and JSON Lines.

| Column | Type | Content |
|---|---|---|
| `id` | VARCHAR | `<scanId>-<seq>` |
| `seq` | BIGINT | the analysis number |
| `scanId` | VARCHAR | the scan |
| `status` | VARCHAR | `succeeded`, `failed`, `lost`, … |
| `round`, `attempt` | INTEGER | the round and the attempt of the final result |
| `config` | typed (below) | the analysis config, masked |
| `configJson` | JSON | the whole config when it does not fit `config` (below), otherwise NULL |
| `result` | typed (below) | the result, masked |
| `resultJson` | JSON | the whole result when it does not fit `result`, otherwise NULL |
| `error` | STRUCT(type, message, retryable, phase, attempt, stack, details JSON, at) | the error of a failed analysis |
| `attempts` | LIST of STRUCT(attempt, round, executionId, workerId, nodeId, startedAt, finishedAt, durationMs, error, logTail) | the earlier attempts |
| `files` | LIST of STRUCT(id, name, size, sha256, contentType, path) | the files the analysis stored; `path` is the local path of a listed file, NULL otherwise |
| `logTail` | VARCHAR | the end of the analysis log |
| `timings` | STRUCT(scheduledAt, startedAt, finishedAt, durationMs) | |
| `workerId`, `nodeId`, `executionId` | VARCHAR | where the final attempt ran |
| `createdAt`, `updatedAt` | TIMESTAMP WITH TIME ZONE | |

Every time is a UTC timestamp in milliseconds. The creator's user id is left out (it is the same for every row).
`configJson` and `resultJson` exist only while their column is typed; when the whole column is JSON, they are absent.

### The files table

One row per file entry of the part's analyses, in `seq` order and then in the order of the analysis's `files`.

| Column | Type | Content |
|---|---|---|
| `seq` | BIGINT | the analysis |
| `analysisId` | VARCHAR | `<scanId>-<seq>` |
| `fileId` | VARCHAR | the file's id, also the `id` of every FileRef in the result that points at it |
| `name` | VARCHAR | the original name: untrusted text, never use it as a path |
| `size` | BIGINT | bytes |
| `sha256` | VARCHAR | hex SHA-256 the worker reported |
| `contentType` | VARCHAR | |
| `path` | VARCHAR | `files/<seq>/<fileId>/<safeName>` for a listed file, NULL for an unlisted one |

A file is **listed** (it has a `path`, a line in the download lists and can be downloaded) when it is a file the
analysis really stored. A file entry that names no stored object of its analysis, or repeats a file id of the same
analysis, stays in the tables with a NULL `path` and is never downloadable. A listed file whose `sha256` is no hex
SHA-256 (unverifiable) has no line in the `.sha256` list and no checksum in the `.aria2` list; the CLI checks only its
size.

### How config and result columns are typed

The `config` and `result` columns get their types from the schemas the revision's task declared (its analysis
config and result types, the same schemas `describe` shows). The export takes a copy of the schemas when it starts,
so every part has the same columns even if the task or the revision is deleted meanwhile.

| In the schema | Column | In Python, TypeScript, Go |
|---|---|---|
| string, integer, number, boolean | VARCHAR, BIGINT, DOUBLE, BOOLEAN; a `date-time` string stays text | `str`, `int`, `float`, `bool`; `z.string()`, `z.int()`, `z.number()`, `z.boolean()`; `string`, `int64`, `float64`, `bool` |
| enum or const of one kind | that kind | `Literal[…]`, an `Enum`; `z.enum()`, `z.literal()` |
| nullable X | X (null reads as NULL) | `X \| None`; `.nullable()`, `.optional()`; a pointer |
| object with properties | STRUCT of the properties, in their declared order | a model; `z.object()`; a struct |
| map of a typed value | MAP(VARCHAR, value) | `dict[str, X]`; `z.record(z.string(), X)`; `map[string]X` |
| array of one type | LIST (`X[]`) | `list[X]`; `z.array(X)`; `[]X` |
| FileRef | STRUCT(id, name, size, sha256, contentType) | `scantor.FileRef`; `FileRef`; `scantor.FileRef` |
| union of objects | one STRUCT with the fields of every branch | `A \| B` of models; `z.union()`, `z.discriminatedUnion()` |
| union of integer and number | DOUBLE | |
| a secret field | VARCHAR holding `***` | `SecretStr`, `secret()`, `scantor.Secret` |
| anything else | JSON | below |

These become a **JSON** column instead, which keeps the raw JSON text of the value: an object without declared
properties (`dict[str, Any]`, `z.record(z.string(), z.unknown())`) or with properties and extra keys, a tuple or an
array without an item type, a union of different kinds (`str | int`), a recursive type, `Any` or `{}`, a value deeper
than 16 levels, a type with more than 1 024 leaf columns (the whole column becomes JSON), and an object whose property
names differ only in case or include an empty name. When the export has no schema at all (the revision was deleted
before the export started), `config` and `result` are JSON columns and `configJson` and `resultJson` do not exist.

The export manifest names every path that became JSON inside a typed column (`columns.result.jsonPaths`, for
example `/methods/*/details`; `*` stands for any array item or map value) and the whole column tree with its types.

### Values that do not fit: the overflow columns

The task's code is the authority on its results, but a result can still differ from its schema, for example after
a change of the code without a change of the types. A value **fits** when every leaf matches its column: a string
for VARCHAR, an integer within 64 bits for BIGINT (also written as `1.0`), any number for DOUBLE, an object with
only declared keys for a STRUCT. A value that does not fit is written into the typed column as far as it fits (the
leaves that do not fit and unknown keys left out, as NULL), **and** the whole masked value goes into `resultJson`
(or `configJson`). Nothing is lost:

```sql
SELECT seq, COALESCE(resultJson, to_json(result)) AS result FROM 'scantor-export-0f6c1a2b/tables/analyses/*.parquet';
```

returns every result as JSON (up to `null` reading like an absent key and number formatting: DuckDB prints the
DOUBLE `120` as `120.0`). The export manifest counts the analyses whose config or result did not fit
(`tables.analyses.nonconforming`).

### The export manifest

`manifest.json` describes the export. It holds no link, file seal or secret, and its only URL is
`downloads.filesOrigin`, the origin of the instance's file storage, where every download link redirects to: keep it
with the data, or publish it where that origin may be known.

| Key | Content |
|---|---|
| `formatVersion`, `kind`, `scantorVersion` | `1`, `scantor-parquet-export`, the version of the instance |
| `export` | id, times, the selection (`filter`, `afterSeq`), `untilSeq` (the highest seq when the export started), `complete` and `completeness` |
| `scan` | the scan as the API shows it, masked: name, state, task, revision (`<task>@<n>`), scan config, settings, scheduling and stats |
| `schemas` | the analysis config and result schemas the columns were typed from, their FileRef and secret paths |
| `layout` | sort order, compression, the field order of structs, row-group and part bounds, the file path pattern, the left-out columns |
| `columns` | per column `mode` (`typed` or `json`) and `jsonPaths`, and the column trees of both tables |
| `tables` | rows, bytes, the analyses that did not fit, and every part with its path, size, SHA-256, seq range and counts |
| `statuses`, `files`, `lists` | counts of analyses by status, of files (listed, unlisted, unverifiable) and every download list |
| `downloads` | the origin the files are served from, `cutDirs`, and the names of the index lists |

`export.complete` is true when the export holds every analysis of a finished scan: no filter or `afterSeq`, the scan
was `completed`, `failed` or `cancelled` when the export started, and the rows run from seq 0 without gaps up to the
scan's confirmed count. An export of a running scan or a filtered one is never complete; it is still correct for its
selection.

## Download a parquet export

### Export links

A parquet export is downloaded through an **export link**, a URL on the public URL of your instance such as
`https://scantor.example.org/dl/0f6c1a2b-…/sdl_…/`. Below it, `o/<path>` serves the export's own objects and
`<file seal>/files/<seq>/<fileId>/<safeName>` serves each listed file; the file seal proves that the file belongs
to the export. Every request is answered with a redirect to a fresh 10-minute download URL of the instance's file
storage, so the bytes come straight from the storage.

- **Your link is a secret bound to you.** Anyone holding it can download the export and every file it lists, without
  signing in, until the export expires, its links are revoked or you lose access to the scan. Treat it like a
  password: it ends up in shell history, scripts and CI logs.
- **Every member has their own link.** The link works only while its user can read the scan: it stops when you are
  removed from the scan's group, when the scan is moved to a space you cannot access, when your account is banned or
  deleted, and when the export is deleted or expires. Another member's link keeps working. An admin's link reaches
  scans outside the admin's own spaces only when the admin fetched it with admin power: a link fetched inside the
  browser editor (with its API key) works only for the admin's personal space and groups.
- **Revoke links** (in the dialog, or `scantor exports revoke-links <export>`) ends every link of the export at
  once, yours and those of other members, including links you shared; downloads that were already redirected to the
  file storage can still finish within their 10 minutes. You get a new link at once.
- **The download lists contain no link.** The lists hold relative paths; the commands add your link when they run.
  A downloaded export therefore never contains a working link, and revoking or getting a new link never changes the
  lists.

The **Download links** button of a ready parquet export on the **Exports** tab opens a dialog with the export's
facts, the SHA-256 of `SHA256SUMS`, and seven commands to copy. `scantor exports links <export>` prints the same.
The dialog's **Download export manifest** downloads `manifest.json` alone. An agent never sees export links.

### With the scantor CLI

```sh
scantor exports download <export>                      # the tables and download lists, verified
scantor exports download <export> --files              # also every listed file
scantor exports download <export> --files --parts 0,3-5 --parallel 16 --dir results
```

The command fetches your export link itself and never prints it. It downloads `SHA256SUMS` and checks it against
the hash the API gives, then `manifest.json`, the tables and the lists, each checked against `SHA256SUMS`; with
`--files` it downloads every listed file (8 in parallel by default, `--parallel` 1–64) and checks its size and
SHA-256. It waits until the export is ready (`--timeout`, one day by default). It checks the directory before it
waits. The directory must be empty or hold an earlier download of the same export (`--force` uses any directory).
`-o json` prints the counts of downloaded, skipped and failed tables and files and the first failures
(`files.listed` is the number of listed files of the selected parts; a file of a part whose files table or download
list failed counts as failed). The exit code is 0 when everything is downloaded and
verified, 3 when a download failed or was corrupt, the export's links stopped working or you interrupted it, and 2
for invalid flags, a directory with other content or an export that is not a parquet export.

When a link stops working while it runs (the links were revoked), the command fetches a new one once and goes on.
It follows redirects only to the instance's file storage.

### With wget

The commands need GNU Wget (BusyBox's `wget`, the default on Alpine, lacks these options; on macOS
`brew install wget`).
In these commands `<link>` stands for your export link, which the dialog and `scantor exports links` fill in.

The tables and lists (check them with the dialog's **Verify the tables**, `SHA256SUMS` alone, [Verify](#verify)):

```sh
(mkdir -p 'scantor-export-0f6c1a2b' && cd 'scantor-export-0f6c1a2b' && wget -nv -c -x -nH --cut-dirs=4 -B '<link>' -i '<link>o/index.txt')
```

The tables, the lists and every listed file, part by part (one line):

```sh
(mkdir -p 'scantor-export-0f6c1a2b' && cd 'scantor-export-0f6c1a2b' && wget -nv -c -x -nH --cut-dirs=4 -B '<link>' -i '<link>o/index.txt' || exit 1; rc=0; for l in lists/files-*.txt; do [ -e "$l" ] || continue; wget -nv -c -x -nH --cut-dirs=4 -B '<link>' -i "$l" || rc=1; done; exit $rc)
```

`-i` reads a download list, `-B` puts your link in front of its relative lines, `--cut-dirs=4` and `-nH` drop the
host and `dl/<export>/<token>/<seal>` from the local paths, `-x` keeps the directories below, and `-c` continues
partial files. wget downloads one file at a time and saves the remote `index.txt` into the directory (harmless:
it holds only relative paths). The command exits with 1 when a file failed.

### With aria2c

aria2c downloads many files in parallel (8 for the tables, 16 for the files) and checks each one against its
SHA-256 when it has one:

```sh
(mkdir -p 'scantor-export-0f6c1a2b' && cd 'scantor-export-0f6c1a2b' && curl -fsSL '<link>o/index.aria2' | sed 's|^[^[:space:]]|<link>&|' | aria2c -i - -d . -c -j 8 --auto-file-renaming=false --allow-overwrite=true --check-integrity=true || exit 1; rc=0; for l in lists/files-*.aria2; do [ -e "$l" ] || continue; sed 's|^[^[:space:]]|<link>&|' "$l" | aria2c -i - -d . -c -j 16 --auto-file-renaming=false --allow-overwrite=true --check-integrity=true --max-tries=5 || rc=1; done; exit $rc)
```

`sed` puts your link in front of every download line of a list (the indented lines are options: the local path
`out=` and the `checksum=`). The command needs `curl`, `sed` and aria2 (`apt install aria2`, `brew install aria2`).

### Resume

Run the same command again. wget and aria2c continue partial files and skip complete ones;
`scantor exports download` keeps partial files as `<path>.scantor-partial` and continues them. It skips a file that
is present with its recorded size and downloads the missing ones. A file next to an aria2c control file
(`<file>.aria2`, which aria2c keeps while a file it may have preallocated at full size is unfinished) is downloaded
again, and the control file is removed. With `--verify` it hashes the files it would skip and downloads those that
differ: use it after wget or aria2c wrote into the directory. wget
and aria2c retry a broken transfer at the download URL they were redirected to, which expires 10 minutes after the
redirect: a transfer that breaks off later fails in this run and continues in the next. `scantor exports download`
asks the export link again instead, also for a transfer that receives no data for 2 minutes.

### Verify

`SHA256SUMS` holds the SHA-256 of `manifest.json`, of every table part and of every download list, and each part's
`.sha256` list holds those of its files. The dialog's **Verify the download** command checks a download of the tables
and the files:

```sh
(cd 'scantor-export-0f6c1a2b' && sha256sum -c --quiet SHA256SUMS && cat lists/files-*.sha256 | sha256sum -c --quiet -)
```

It checks every listed file too, so after a download of the tables alone (**Tables with wget**) it reports each file
as `FAILED open or read` and fails. Check such a download with `SHA256SUMS` alone, the dialog's **Verify the tables**:

```sh
(cd 'scantor-export-0f6c1a2b' && sha256sum -c --quiet SHA256SUMS)
```

When the export lists no file with a checksum, the dialog's command is this one. On macOS use `shasum -a 256 -c`
instead of `sha256sum -c`. To be sure `SHA256SUMS` itself is the export's, compare
`sha256sum SHA256SUMS` with the SHA-256 the dialog shows (`scantor exports links` prints it too); the API also gives
the export manifest's SHA-256 (`parquet.manifest.sha256` of the export). `scantor exports download` does all of this
itself. A file's `sha256` comes from the worker that stored it, so a mismatch can also mean the task reported a wrong
hash.

### Through the tunnel URL

Export links always use the public URL of the instance, and `/dl` is not served through the tunnel URL. Through the
tunnel URL the **Download links** dialog still opens and shows the commands, with a hint that they work only where
the public URL and its file storage are reachable; **Download export manifest** is disabled there.
`scantor exports links` and `scantor exports download` with `SCANTOR_URL` set to the tunnel URL warn the same way;
run the commands, or the CLI with `SCANTOR_URL` set to the public URL, on a machine that reaches the instance.

## Read the tables

### DuckDB

```sql
-- statuses
SELECT status, count(*) AS analyses FROM 'scantor-export-0f6c1a2b/tables/analyses/*.parquet' GROUP BY ALL ORDER BY ALL;
-- nested fields of your result type: structs with dots, lists with [1] (DuckDB counts from 1), maps with ['key']
SELECT seq, result.length, result.gallery[1].name, result.headers['server'] FROM 'scantor-export-0f6c1a2b/tables/analyses/*.parquet';
-- a JSON column
SELECT seq, json_extract_string(error.details, '$.code') FROM 'scantor-export-0f6c1a2b/tables/analyses/*.parquet' WHERE status = 'failed';
-- the local file of every FileRef `image` of the results
SELECT a.seq, f.path, f.size
FROM 'scantor-export-0f6c1a2b/tables/analyses/*.parquet' a
JOIN 'scantor-export-0f6c1a2b/tables/files/*.parquet' f ON f.fileId = a.result.image.id;
-- the results that did not fit their column
SELECT seq, resultJson FROM 'scantor-export-0f6c1a2b/tables/analyses/*.parquet' WHERE resultJson IS NOT NULL;
```

Run them with `duckdb -c "…"` or in `duckdb` interactively; the dialog's DuckDB command is the first query. DuckDB
reads only the columns and row groups a query needs, so queries over large exports stay fast.

A downloaded file is at `files.path` relative to the export directory. DuckDB's `read_text()` and `read_blob()` take a
file name or a glob, never a column, so read the files with a glob and join them on `filename`, the path as the glob
matched it, here with the export directory in front:

```sql
-- the text of every downloaded JSON file with its analysis
SELECT f.seq, f.name, t.content
FROM 'scantor-export-0f6c1a2b/tables/files/*.parquet' f
JOIN read_text('scantor-export-0f6c1a2b/files/*/*/*.json') t ON t.filename = 'scantor-export-0f6c1a2b/' || f.path;
```

`read_text()` fails on a file that is not UTF-8 text; `read_blob()` reads any file as bytes. Both read every file the glob
matches, so narrow it (`files/12/*/*` for the files of seq 12, `*.json` for one kind) or open the files in your own
code.

### Polars

```python
import polars as pl

analyses = pl.scan_parquet("scantor-export-0f6c1a2b/tables/analyses/*.parquet")
files = pl.scan_parquet("scantor-export-0f6c1a2b/tables/files/*.parquet")

analyses.group_by("status").len().collect()
analyses.select("seq", pl.col("result").struct.field("length")).collect()
(analyses.select("seq", pl.col("result").struct.field("image").struct.field("id").alias("fileId"))
    .join(files, on="fileId").select("seq", "path", "size").collect())
```

### pandas

```python
import pandas as pd

analyses = pd.read_parquet("scantor-export-0f6c1a2b/tables/analyses")    # every part of the directory, with pyarrow
files = pd.read_parquet("scantor-export-0f6c1a2b/tables/files")
analyses["status"].value_counts()
analyses["result"].str.get("length")                                     # a struct column holds dicts
```

pandas loads whole tables into memory; for large exports select columns (`columns=["seq", "status", "result"]`) or
use DuckDB or Polars.

### How the types arrive

| Parquet column | DuckDB | Polars | pyarrow / pandas |
|---|---|---|---|
| BIGINT (`seq`, `size`, …) | BIGINT | Int64 | int64 |
| STRUCT | STRUCT | Struct | struct / dict |
| LIST | `X[]` | List | list / array |
| MAP | MAP | Map | map / list of (key, value) tuples |
| JSON | JSON | Binary (the JSON text as bytes; `.cast(pl.String)` gives text) | JSON extension type / str |
| TIMESTAMP (UTC, milliseconds) | TIMESTAMP WITH TIME ZONE | Datetime with time zone UTC | timestamp with time zone UTC |

A JSON column holds the JSON text of the value; parse it (`json.loads` in Python; some readers, such as Polars,
return it as bytes: decode them as UTF-8 first). JavaScript readers, such as DuckDB's Node client or hyparquet, return BIGINT columns as
`BigInt`: convert them with `Number()` where the values fit, as `seq` and file sizes always do.

## Delete an export

Deleting a parquet export (the delete button of the **Exports** tab, `scantor exports delete <export>`) removes its
tables, export manifest and lists, and its export links stop working at once. The scan's files and everything
already downloaded stay. Deleting the scan deletes its exports too.

## Limits

- **Parquet exports per scan.** A scan holds a few queued, running or ready parquet exports at a time (the operator
  sets how many); a new one is refused with `exportLimitReached` (409, `details.limit`; the CLI exits with code 2 and
  points at `scantor exports list --scan <scan>`). Delete an older one to make room.
- **Retention.** Exports are deleted after the retention period, counted from their creation, so a parquet export
  that takes long to write has less time left once it is ready. Its links end with it.
- **Size.** An export has at most 10 000 parts; a larger one fails with `exportTooLarge`: narrow it with a filter or
  `afterSeq`. Parquet exports do not count toward the storage quota; the scan's files they list already do.
- **No fields.** `fields` does not apply to parquet (400 `validationFailed` at `fields`): the tables hold every
  field; leave out columns when you read them.
- **No inline parquet.** The inline export (`GET /api/scans/{scanId}/export`, `scantor export` without
  `--background`) is JSON Lines or CSV only.
- **Windows.** `scantor exports download` fails a file whose safe name Windows reserves (`CON`, `NUL`, `COM1`, …)
  with a clear message; the other files still download.

## Troubleshooting

| Message | Cause and fix |
|---|---|
| `ERROR 410: Gone`, "This download link no longer works" | the export was deleted or expired, its links were revoked, or you lost access to its scan: get a current link (**Download links**, `scantor exports links`) |
| `ERROR 404: Not Found` from `/dl` | the link is incomplete or changed (copy the whole command again), or the operator rotated the instance's secret, which ends every export link: get a new one |
| `ERROR 429: Too Many Requests` | too many failed requests from your network in a minute; wait a minute and run the command again |
| `ERROR 403: Forbidden` from the file storage | a download URL expired during a long transfer: run the command again to continue |
| the commands hang or fail through the tunnel URL | export links need the public URL and its file storage; run them where those are reachable |
| `exportLimitReached` | the scan already has as many parquet exports as allowed; delete one |
| `exportWriterFailed` | an analysis could not be written as Parquet (the message says why), or the writer failed on every attempt; when the message names `SCANTOR_EXPORT_PARQUET_WRITER_MEMORY`, ask the operator to raise it |
