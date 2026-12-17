package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/exporttables"
)

func init() {
	// The download tests retry without waiting.
	apiExportRetry = api.RetryPolicy{Initial: time.Millisecond, Max: 2 * time.Millisecond, Factor: 2, Jitter: api.JitterNone, MaxAttempts: 4}
}

const (
	dlExportID = "0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"
	dlToken1   = "sdl_C29vDjwOSm6fDl0fiwp8EQAAAACcQdKge-P1Fo4tSwpsGfhz"
	dlToken2   = "sdl_C29vDjwOSm6fDl0fiwp8EQAAAAGcQdKge-P1Fo4tSwpsGfhA"
)

// apiParquetExportFixture is a parquet export of two parts in the representation of getExport.
func apiParquetExportFixture(id, state string) map[string]any {
	return map[string]any{
		"id": id, "userId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11", "groupId": nil, "group": nil, "ownerId": "0b6f6f0e-3c0e-4a6e-9f0e-5d1f8b0a7c11",
		"scanId": apiScanID, "format": "parquet", "filter": map[string]any{}, "fields": nil, "afterSeq": nil, "state": state,
		"bytes": 20480, "rows": 3, "error": nil, "jobId": "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
		"parquet": map[string]any{
			"parts": 2, "untilSeq": 2, "progress": map[string]any{"done": 3, "total": 3},
			"tables": map[string]any{"analyses": map[string]any{"rows": 3, "bytes": 9000}, "files": map[string]any{"rows": 4, "bytes": 8000}},
			"files":  map[string]any{"count": 4, "bytes": 4202, "listed": 3, "listedBytes": 4217, "unlisted": 1}, "lists": map[string]any{"bytes": 900},
			"schemaSource": "none", "columns": map[string]any{"config": "json", "result": "json"}, "complete": true,
			"manifest": map[string]any{"bytes": 512, "sha256": strings.Repeat("4f", 32),
				"download": map[string]any{"url": "https://s3.example.org/manifest.json?X-Amz-Signature=x", "expiresAt": "2026-12-17T10:52:00.000Z"}},
		},
		"createdAt": "2026-12-17T10:00:00.000Z", "finishedAt": "2026-12-17T10:01:00.000Z", "updatedAt": "2026-12-17T10:01:00.000Z", "expiresAt": "2026-12-24T10:00:00.000Z",
	}
}

// dlFile is one file of the fixture scan.
type dlFile struct {
	seq     int64
	id      string
	name    string
	content []byte
	// recorded is the recorded SHA-256 when it is not the content's (an unverifiable file).
	recorded string
	listed   bool
}

func (f dlFile) path() string { return fmt.Sprintf("files/%d/%s/%s", f.seq, f.id, f.name) }

// part is the part of the file's analysis: seqs 0 and 1 are part 0, seq 2 is part 1.
func (f dlFile) part() int { return dlPartOf(f.seq) }

func dlPartOf(seq int64) int {
	if seq < 2 {
		return 0
	}
	return 1
}

func (f dlFile) sha() string {
	if f.recorded != "" {
		return f.recorded
	}
	sum := sha256.Sum256(f.content)
	return hex.EncodeToString(sum[:])
}

// dlFixture is a ready parquet export of two parts behind a fake orchestrator: getExport, getExportLinks (one token
// per call, the last repeating), the /dl links of every token and a file storage under /s3/ that serves ranges.
type dlFixture struct {
	t       *testing.T
	f       *apiFake
	tokens  []string
	files   []dlFile
	objects map[string][]byte
	seals   map[string]string
	// storage is what /s3/<path> serves.
	storage map[string][]byte

	mu   sync.Mutex
	gone map[string]bool
	// link overrides the /dl answer for one path when it returns true.
	link func(w http.ResponseWriter, token, path string) bool
	// s3 overrides the file storage's answer for one path when it returns true.
	s3 func(w http.ResponseWriter, r *http.Request, path string) bool
}

func newDLFixture(t *testing.T, tokens ...string) *dlFixture {
	t.Helper()
	if len(tokens) == 0 {
		tokens = []string{dlToken1}
	}
	fx := &dlFixture{t: t, f: newAPIFake(t), tokens: tokens, objects: map[string][]byte{}, seals: map[string]string{}, storage: map[string][]byte{}, gone: map[string]bool{}}
	fx.files = []dlFile{
		{seq: 0, id: "aaaaaaaa-0000-4000-8000-000000000001", name: "page.html", content: bytes.Repeat([]byte("<p>scantor</p>\n"), 280), listed: true},
		{seq: 0, id: "aaaaaaaa-0000-4000-8000-000000000002", name: "forged.txt", content: []byte("not listed"), listed: false},
		{seq: 1, id: "aaaaaaaa-0000-4000-8000-000000000003", name: "shot.png", content: []byte("PNG\x00bytes"), recorded: "unknown", listed: true},
		{seq: 2, id: "aaaaaaaa-0000-4000-8000-000000000004", name: "c.txt", content: []byte("charlie\n"), listed: true},
	}
	for i, file := range fx.files {
		if file.listed {
			fx.seals[file.path()] = fmt.Sprintf("%s%c", strings.Repeat("S", 43), 'a'+i)
			fx.storage[file.path()] = file.content
		}
	}
	type manifestObject struct {
		Part   int    `json:"part"`
		Kind   string `json:"kind,omitempty"`
		Path   string `json:"path"`
		Bytes  int    `json:"bytes"`
		Listed int    `json:"listed,omitempty"`
	}
	var analysesParts, filesParts, lists []manifestObject
	for part, writeID := range []string{"3f2a9c1e", "7b0d4e21"} {
		name, err := exporttables.PartName(part, writeID)
		if err != nil {
			t.Fatal(err)
		}
		analyses, table := fx.writePart(part, writeID)
		fx.objects["tables/analyses/"+name+".parquet"] = analyses
		fx.objects["tables/files/"+name+".parquet"] = table
		analysesParts = append(analysesParts, manifestObject{Part: part, Path: "tables/analyses/" + name + ".parquet", Bytes: len(analyses)})
		listed := 0
		for _, file := range fx.files {
			if file.listed && file.part() == part {
				listed++
			}
		}
		filesParts = append(filesParts, manifestObject{Part: part, Path: "tables/files/" + name + ".parquet", Bytes: len(table), Listed: listed})
		var txt, aria2, sums strings.Builder
		for _, file := range fx.files {
			if !file.listed || file.part() != part {
				continue
			}
			fmt.Fprintf(&txt, "%s/%s\n", fx.seals[file.path()], file.path())
			fmt.Fprintf(&aria2, "%s/%s\n  out=%s\n", fx.seals[file.path()], file.path(), file.path())
			if file.recorded == "" {
				fmt.Fprintf(&sums, "%s  %s\n", file.sha(), file.path())
			}
		}
		for kind, content := range map[string]string{"txt": txt.String(), "aria2": aria2.String(), "sha256": sums.String()} {
			p := "lists/files-" + strings.TrimPrefix(name, "part-") + "." + kind
			fx.objects[p] = []byte(content)
			lists = append(lists, manifestObject{Part: part, Kind: kind, Path: p, Bytes: len(content)})
		}
	}
	slices.SortFunc(lists, func(a, b manifestObject) int { return strings.Compare(a.Path, b.Path) })
	manifest, err := json.Marshal(map[string]any{
		"formatVersion": 1, "kind": "scantor-parquet-export", "export": map[string]any{"id": dlExportID},
		"tables": map[string]any{"analyses": map[string]any{"parts": analysesParts}, "files": map[string]any{"parts": filesParts}},
		"lists":  lists,
	})
	if err != nil {
		t.Fatal(err)
	}
	fx.objects["manifest.json"] = manifest
	fx.objects["SHA256SUMS"] = fx.sums()
	for p, content := range fx.objects {
		fx.storage[p] = content
	}

	fx.f.reply("GET", "/api/exports/"+dlExportID, 200, apiParquetExportFixture(dlExportID, "ready"))
	for _, token := range tokens {
		for p := range fx.objects {
			fx.route(token, exporttables.ObjectSeal, p)
		}
		for p, seal := range fx.seals {
			fx.route(token, seal, p)
		}
	}
	fx.replyLinks()
	for p := range fx.storage {
		fx.f.on("GET", "/s3/"+p, func(w http.ResponseWriter, r *http.Request) {
			fx.mu.Lock()
			override, content := fx.s3, fx.storage[p]
			fx.mu.Unlock()
			if override != nil && override(w, r, p) {
				return
			}
			http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(content))
		})
	}
	return fx
}

// sums renders SHA256SUMS of the export's other objects.
func (fx *dlFixture) sums() []byte {
	var sums strings.Builder
	for _, p := range slices.Sorted(maps.Keys(fx.objects)) {
		if p != "SHA256SUMS" {
			fmt.Fprintf(&sums, "%s  %s\n", dlSHA(fx.objects[p]), p)
		}
	}
	return []byte(sums.String())
}

// replyLinks answers getExportLinks with one token per call, the last repeating.
func (fx *dlFixture) replyLinks() {
	bodies := make([]any, 0, len(fx.tokens))
	for _, token := range fx.tokens {
		bodies = append(bodies, fx.linksDoc(token))
	}
	fx.f.sequence("GET", "/api/exports/"+dlExportID+"/links", bodies...)
}

// replace changes the content of an own object of the same size and seals it again: SHA256SUMS and the hash the API
// gives for it follow, so the export stays self-consistent.
func (fx *dlFixture) replace(p string, content []byte) {
	fx.t.Helper()
	if len(content) != len(fx.objects[p]) {
		fx.t.Fatalf("%s: the export manifest records %d bytes", p, len(fx.objects[p]))
	}
	fx.edit(func(fx *dlFixture) {
		fx.objects[p] = content
		fx.objects["SHA256SUMS"] = fx.sums()
		fx.storage[p], fx.storage["SHA256SUMS"] = content, fx.objects["SHA256SUMS"]
	})
	fx.replyLinks()
}

// edit changes the fixture's answers while its server may run.
func (fx *dlFixture) edit(fn func(fx *dlFixture)) {
	fx.mu.Lock()
	defer fx.mu.Unlock()
	fn(fx)
}

// listedBytes is the size of the listed files of the given parts.
func (fx *dlFixture) listedBytes(parts ...int) int64 {
	var n int64
	for _, file := range fx.files {
		if file.listed && slices.Contains(parts, file.part()) {
			n += int64(len(file.content))
		}
	}
	return n
}

// dlFiles returns the files counts of a result; Listed -1 when the result has none.
func dlFiles(r apiExportDownloadResult) apiExportDownloadFiles {
	if r.Files == nil {
		return apiExportDownloadFiles{Listed: -1}
	}
	return *r.Files
}

func dlSHA(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// writePart writes the analyses and files table of one part with the export writer.
func (fx *dlFixture) writePart(part int, writeID string) ([]byte, []byte) {
	fx.t.Helper()
	header := fmt.Sprintf(`{"v":1,"exportId":%q,"scanId":%q,"part":%d,"writeId":%q,"schemas":{"analysisConfig":null,"result":null},`+
		`"secretPaths":{"analysisConfig":[],"result":[]},"limits":{"rowGroupRows":4096,"rowGroupInputBytes":33554432,"filesRowGroupRows":262144,`+
		`"maxLeafColumns":1024,"maxDepth":16,"maxLineBytes":8388608},"metadata":{"formatVersion":1}}`, dlExportID, apiScanID, part, writeID)
	h, err := exporttables.ParseHeader([]byte(header))
	if err != nil {
		fx.t.Fatal(err)
	}
	var rows strings.Builder
	for seq := int64(0); seq < 3; seq++ {
		if dlPartOf(seq) != part {
			continue
		}
		var entries []string
		for _, file := range fx.files {
			if file.seq != seq {
				continue
			}
			p := "null"
			if file.listed {
				p = `"` + file.path() + `"`
			}
			entries = append(entries, fmt.Sprintf(`{"id":%q,"name":%q,"size":%d,"sha256":%q,"contentType":"text/plain","path":%s}`, file.id, file.name, len(file.content), file.sha(), p))
		}
		fmt.Fprintf(&rows, `{"id":"%s-%d","seq":%d,"scanId":%q,"status":"succeeded","round":1,"attempt":1,"result":{"ok":true},"attempts":[],"files":[%s],`+
			`"createdAt":"2026-12-17T10:00:00.000Z","updatedAt":"2026-12-17T10:00:01.000Z"}`+"\n", apiScanID, seq, seq, apiScanID, strings.Join(entries, ","))
	}
	var analyses, table bytes.Buffer
	if _, err := exporttables.WritePart(context.Background(), h, strings.NewReader(rows.String()), &analyses, &table, func(exporttables.Event) {}); err != nil {
		fx.t.Fatal(err)
	}
	return analyses.Bytes(), table.Bytes()
}

func (fx *dlFixture) base(token string) string {
	return fx.f.srv.URL + "/dl/" + dlExportID + "/" + token + "/"
}

func (fx *dlFixture) linksDoc(token string) map[string]any {
	b := fx.base(token)
	return map[string]any{
		"exportId": dlExportID, "base": b, "index": b + "o/index.txt", "indexAria2": b + "o/index.aria2",
		"manifest":  map[string]any{"path": "manifest.json", "bytes": len(fx.objects["manifest.json"]), "sha256": dlSHA(fx.objects["manifest.json"])},
		"sums":      map[string]any{"path": "SHA256SUMS", "bytes": len(fx.objects["SHA256SUMS"]), "sha256": dlSHA(fx.objects["SHA256SUMS"])},
		"expiresAt": "2026-12-24T10:00:00.000Z", "cutDirs": 4, "directory": "scantor-export-0f6c1a2b", "filesOrigin": fx.f.srv.URL,
		"parts": 2, "files": map[string]any{"listed": 3, "bytes": 4219},
		"commands": map[string]any{"wgetTables": "wget " + b, "wget": "wget " + b, "aria2c": "aria2c " + b, "cli": "scantor exports download " + dlExportID + " --files",
			"verify": "sha256sum -c SHA256SUMS", "verifyTables": "sha256sum -c SHA256SUMS", "duckdb": "duckdb"},
	}
}

// route answers the export link of one object or file: 410 for a gone token, else a redirect to the file storage.
func (fx *dlFixture) route(token, seal, p string) {
	fx.f.on("GET", "/dl/"+dlExportID+"/"+token+"/"+seal+"/"+p, func(w http.ResponseWriter, _ *http.Request) {
		fx.mu.Lock()
		gone, override := fx.gone[token], fx.link
		fx.mu.Unlock()
		if override != nil && override(w, token, p) {
			return
		}
		if gone {
			apiFakeError(w, http.StatusGone, "exportGone", "This download link no longer works.", nil)
			return
		}
		w.Header().Set("Location", fx.f.srv.URL+"/s3/"+p+"?X-Amz-Signature=sig")
		w.Header().Set("Content-Length", "0")
		w.WriteHeader(http.StatusFound)
	})
}

func (fx *dlFixture) linkCalls(token, seal, p string) int {
	return len(fx.f.calls("GET", "/dl/"+dlExportID+"/"+token+"/"+seal+"/"+p))
}

func (fx *dlFixture) download(args ...string) (int, apiExportDownloadResult, string, string) {
	fx.t.Helper()
	code, out, errOut := fx.f.exec(append([]string{"exports", "download", dlExportID, "-o", "json"}, args...)...)
	var res apiExportDownloadResult
	if out != "" {
		res = apiDecode[apiExportDownloadResult](fx.t, []byte(out))
	}
	for _, text := range []string{out, errOut} {
		if strings.Contains(text, "sdl_") {
			fx.t.Fatalf("the export link was printed: %q", text)
		}
	}
	return code, res, out, errOut
}

// checkTree asserts that dir holds exactly the selected objects and listed files with their content, and nothing
// partial.
func (fx *dlFixture) checkTree(dir string, parts []int, withFiles bool) {
	fx.t.Helper()
	want := map[string][]byte{"SHA256SUMS": fx.objects["SHA256SUMS"], "manifest.json": fx.objects["manifest.json"]}
	for p, content := range fx.objects {
		if m := apiExportPartObject.FindStringSubmatch(p); m != nil {
			if n, _ := strconv.Atoi(m[1]); slices.Contains(parts, n) {
				want[p] = content
			}
		}
	}
	if withFiles {
		for _, file := range fx.files {
			if file.listed && slices.Contains(parts, file.part()) {
				want[file.path()] = file.content
			}
		}
	}
	got := map[string][]byte{}
	err := filepath.WalkDir(dir, func(p string, e fs.DirEntry, err error) error {
		if err != nil || e.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		data, err := os.ReadFile(p)
		got[filepath.ToSlash(rel)] = data
		if info, _ := e.Info(); runtime.GOOS != "windows" && info.Mode().Perm() != 0o644 {
			fx.t.Errorf("%s has mode %v", rel, info.Mode().Perm())
		}
		return err
	})
	if err != nil {
		fx.t.Fatal(err)
	}
	for p, content := range want {
		if !bytes.Equal(got[p], content) {
			fx.t.Errorf("%s: got %d bytes, want %d", p, len(got[p]), len(content))
		}
	}
	for p := range got {
		if _, ok := want[p]; !ok {
			fx.t.Errorf("unexpected file %s", p)
		}
	}
}

func TestExportsDownload(t *testing.T) {
	fx := newDLFixture(t)
	dir := filepath.Join(t.TempDir(), "export")
	code, res, _, errOut := fx.download("--files", "--dir", dir)
	if code != 0 {
		t.Fatalf("exit %d, err %q", code, errOut)
	}
	fx.checkTree(dir, []int{0, 1}, true)
	if res.Export != dlExportID || res.Dir != dir || res.Tables.Downloaded != 12 || res.Tables.Skipped != 0 || res.Tables.Failed != 0 ||
		res.Files == nil || *res.Files != (apiExportDownloadFiles{Listed: 3, Downloaded: 3, Bytes: fx.listedBytes(0, 1)}) || len(res.Failures) != 0 {
		t.Fatalf("result %+v %+v", res, res.Files)
	}
	// Neither the links nor the file storage ever get the API key.
	for _, r := range fx.f.requests {
		if (strings.HasPrefix(r.Path, "/dl/") || strings.HasPrefix(r.Path, "/s3/")) && r.Header.Get("Authorization") != "" {
			t.Fatalf("%s %s sent the API key", r.Method, r.Path)
		}
	}
	// The unlisted file has no link.
	if n := fx.linkCalls(dlToken1, "", fx.files[1].path()); n != 0 {
		t.Fatalf("the unlisted file was requested %d times", n)
	}

	// A second run downloads nothing.
	before := len(fx.f.requests)
	code, res, _, errOut = fx.download("--files", "--dir", dir)
	if code != 0 || res.Tables.Downloaded != 0 || res.Tables.Skipped != 12 || dlFiles(res).Skipped != 3 || dlFiles(res).Downloaded != 0 {
		t.Fatalf("re-run: exit %d, %+v %+v, err %q", code, res, dlFiles(res), errOut)
	}
	for _, r := range fx.f.requests[before:] {
		if strings.HasPrefix(r.Path, "/dl/") || strings.HasPrefix(r.Path, "/s3/") {
			t.Fatalf("re-run requested %s", r.Path)
		}
	}

	// A corrupted file of the right size is skipped, and with --verify downloaded again.
	page := filepath.Join(dir, filepath.FromSlash(fx.files[0].path()))
	if err := os.WriteFile(page, bytes.Repeat([]byte("x"), len(fx.files[0].content)), 0o644); err != nil {
		t.Fatal(err)
	}
	if code, res, _, _ := fx.download("--files", "--dir", dir); code != 0 || dlFiles(res).Skipped != 3 {
		t.Fatalf("without --verify: exit %d, %+v", code, res.Files)
	}
	if code, res, _, _ := fx.download("--files", "--dir", dir, "--verify"); code != 0 || dlFiles(res).Downloaded != 1 || dlFiles(res).Skipped != 2 {
		t.Fatalf("--verify: exit %d, %+v", code, res.Files)
	}
	fx.checkTree(dir, []int{0, 1}, true)

	// A partial file continues with a Range request.
	half := len(fx.files[0].content) / 2
	if err := os.Remove(page); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(page+apiPartialSuffix, fx.files[0].content[:half], 0o600); err != nil {
		t.Fatal(err)
	}
	code, res, _, _ = fx.download("--files", "--dir", dir)
	ranged := fx.f.last("GET", "/s3/"+fx.files[0].path())
	if code != 0 || dlFiles(res).Downloaded != 1 || dlFiles(res).Bytes != int64(len(fx.files[0].content)-half) || ranged.Header.Get("Range") != fmt.Sprintf("bytes=%d-", half) {
		t.Fatalf("resume: exit %d, %+v, range %q", code, res.Files, ranged.Header.Get("Range"))
	}
	fx.checkTree(dir, []int{0, 1}, true)

	// A partial file that already holds every byte is verified without a request.
	if err := os.Rename(page, page+apiPartialSuffix); err != nil {
		t.Fatal(err)
	}
	calls := len(fx.f.calls("GET", "/s3/"+fx.files[0].path()))
	if code, res, _, _ := fx.download("--files", "--dir", dir); code != 0 || dlFiles(res).Downloaded != 1 || dlFiles(res).Bytes != 0 ||
		len(fx.f.calls("GET", "/s3/"+fx.files[0].path())) != calls {
		t.Fatalf("complete partial: exit %d, %+v", code, res.Files)
	}
	fx.checkTree(dir, []int{0, 1}, true)
}

func TestExportsDownloadAria2Leftovers(t *testing.T) {
	// aria2c preallocates a file at its full size and keeps <file>.aria2 next to it until it finishes: such a file is
	// downloaded again, also without --verify and also when it is unverifiable, and its control file removed.
	fx := newDLFixture(t)
	dir := filepath.Join(t.TempDir(), "export")
	if code, _, _, errOut := fx.download("--files", "--dir", dir); code != 0 {
		t.Fatalf("exit %d, err %q", code, errOut)
	}
	for _, file := range []dlFile{fx.files[0], fx.files[2]} {
		p := filepath.Join(dir, filepath.FromSlash(file.path()))
		if err := os.WriteFile(p, make([]byte, len(file.content)), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p+apiAria2ControlSuffix, []byte("aria2 control"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	code, res, _, errOut := fx.download("--files", "--dir", dir)
	if code != 0 || dlFiles(res) != (apiExportDownloadFiles{Listed: 3, Downloaded: 2, Skipped: 1, Bytes: fx.listedBytes(0)}) {
		t.Fatalf("exit %d, %+v, err %q", code, res.Files, errOut)
	}
	fx.checkTree(dir, []int{0, 1}, true)
}

func TestExportsDownloadStalledTransfer(t *testing.T) {
	// A file storage that stops sending without closing the connection fails the attempt after
	// apiExportIdleTimeout; the next attempt continues with a Range request.
	saved := apiExportIdleTimeout
	apiExportIdleTimeout = 500 * time.Millisecond
	t.Cleanup(func() { apiExportIdleTimeout = saved })
	fx := newDLFixture(t)
	page := fx.files[0]
	half := len(page.content) / 2
	var stalled atomic.Bool
	fx.edit(func(fx *dlFixture) {
		fx.s3 = func(w http.ResponseWriter, r *http.Request, p string) bool {
			if p != page.path() || !stalled.CompareAndSwap(false, true) {
				return false
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(page.content)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(page.content[:half])
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
			case <-time.After(30 * time.Second):
				t.Error("the stalled transfer was not given up")
			}
			return true
		}
	})
	dir := filepath.Join(t.TempDir(), "export")
	code, res, _, errOut := fx.download("--files", "--dir", dir)
	ranged := fx.f.last("GET", "/s3/"+page.path())
	if code != 0 || dlFiles(res).Downloaded != 3 || ranged.Header.Get("Range") != fmt.Sprintf("bytes=%d-", half) {
		t.Fatalf("exit %d, %+v, range %q, err %q", code, res.Files, ranged.Header.Get("Range"), errOut)
	}
	fx.checkTree(dir, []int{0, 1}, true)
}

func TestExportsDownloadCountsUnstartedFiles(t *testing.T) {
	// The listed files of a part whose files table or download list did not download count as failed, so listed =
	// downloaded + skipped + failed.
	for _, missing := range []string{"tables/files/part-00001-", "lists/files-00001-"} {
		fx := newDLFixture(t)
		fx.edit(func(fx *dlFixture) {
			fx.link = func(w http.ResponseWriter, _ string, p string) bool {
				if !strings.HasPrefix(p, missing) || strings.HasSuffix(p, ".aria2") || strings.HasSuffix(p, ".sha256") {
					return false
				}
				apiFakeError(w, http.StatusNotFound, "notFound", "no download at this link", nil)
				return true
			}
		})
		code, res, _, errOut := fx.download("--files", "--dir", filepath.Join(t.TempDir(), "export"))
		if code != ExitPlatform || res.Tables.Failed != 1 || dlFiles(res) != (apiExportDownloadFiles{Listed: 3, Downloaded: 2, Failed: 1, Bytes: fx.listedBytes(0)}) ||
			!strings.Contains(fmt.Sprint(res.Failures), "files of part 1") {
			t.Fatalf("%s: exit %d, %+v %+v %v, err %q", missing, code, res.Tables, res.Files, res.Failures, errOut)
		}
	}
	// A download list that does not match its files table: the files from the mismatch on count as failed.
	fx := newDLFixture(t)
	list := "lists/files-00000-3f2a9c1e.txt"
	shot := fx.files[2]
	fx.replace(list, bytes.Replace(fx.objects[list], []byte(shot.name), []byte(strings.ToUpper(shot.name)), 1))
	code, res, _, errOut := fx.download("--files", "--dir", filepath.Join(t.TempDir(), "export"))
	received := int64(len(fx.files[0].content) + len(fx.files[3].content))
	if code != ExitPlatform || res.Tables.Failed != 0 || dlFiles(res) != (apiExportDownloadFiles{Listed: 3, Downloaded: 2, Failed: 1, Bytes: received}) ||
		len(res.Failures) != 1 || res.Failures[0].Path != list || !strings.Contains(res.Failures[0].Error, "does not match") {
		t.Fatalf("mismatch: exit %d, %+v %+v %v, err %q", code, res.Tables, res.Files, res.Failures, errOut)
	}
}

func TestExportsDownloadHuman(t *testing.T) {
	fx := newDLFixture(t)
	dir := filepath.Join(t.TempDir(), "export")
	code, out, errOut := fx.f.exec("exports", "download", dlExportID, "--dir", dir)
	if code != 0 || !strings.Contains(out, "12 downloaded, 0 skipped, 0 failed") || strings.Contains(out, "\nfiles ") || strings.Contains(out+errOut, "sdl_") {
		t.Fatalf("exit %d, out %q, err %q", code, out, errOut)
	}
	fx.checkTree(dir, []int{0, 1}, false)
}

func TestExportsDownloadDefaultDirectory(t *testing.T) {
	fx := newDLFixture(t)
	t.Chdir(t.TempDir())
	if code, res, _, errOut := fx.download(); code != 0 || res.Dir != "scantor-export-0f6c1a2b" {
		t.Fatalf("exit %d, %+v, err %q", code, res, errOut)
	}
	fx.checkTree("scantor-export-0f6c1a2b", []int{0, 1}, false)
}

func TestExportsDownloadParts(t *testing.T) {
	fx := newDLFixture(t)
	dir := filepath.Join(t.TempDir(), "export")
	code, res, _, errOut := fx.download("--files", "--dir", dir, "--parts", "1")
	if code != 0 || res.Tables.Downloaded != 7 || dlFiles(res).Listed != 1 || dlFiles(res).Downloaded != 1 {
		t.Fatalf("exit %d, %+v %+v, err %q", code, res, res.Files, errOut)
	}
	fx.checkTree(dir, []int{1}, true)
	if code, res, _, _ := fx.download("--files", "--dir", dir, "--parts", "0-1"); code != 0 || res.Tables.Downloaded != 5 || res.Tables.Skipped != 7 || dlFiles(res).Downloaded != 2 {
		t.Fatalf("both parts: exit %d, %+v %+v", code, res, res.Files)
	}
	fx.checkTree(dir, []int{0, 1}, true)

	before := fx.f.count()
	for _, args := range [][]string{
		{"--parts", "x"}, {"--parts", "3-1"}, {"--parts", "0,"}, {"--parts", "-1"}, {"--parts", "10000"},
		{"--parallel", "0"}, {"--parallel", "65"}, {"--timeout", "-1s"},
	} {
		if code, _, errOut := fx.f.exec(append([]string{"exports", "download", dlExportID, "--dir", dir}, args...)...); code != ExitValidation {
			t.Errorf("%v: exit %d, err %q", args, code, errOut)
		}
	}
	if fx.f.count() != before {
		t.Fatal("invalid flags reached the API")
	}
	// A part the export does not have.
	if code, _, errOut := fx.f.exec("exports", "download", dlExportID, "--dir", dir, "--parts", "0,2"); code != ExitValidation || !strings.Contains(errOut, "2 parts") {
		t.Fatalf("missing part: exit %d, err %q", code, errOut)
	}
	if code, _, _ := fx.f.exec("exports", "download", dlExportID, "--dir", dir, "--parallel", "64", "--parts", "0-1"); code != 0 {
		t.Fatalf("--parallel 64: exit %d", code)
	}
}

func TestExportsDownloadCorruptFile(t *testing.T) {
	fx := newDLFixture(t)
	bad := fx.files[3]
	fx.edit(func(fx *dlFixture) { fx.storage[bad.path()] = bytes.ToUpper(bad.content) }) // same size, other hash
	dir := filepath.Join(t.TempDir(), "export")
	code, res, _, errOut := fx.download("--files", "--dir", dir)
	if code != ExitPlatform || dlFiles(res).Failed != 1 || dlFiles(res).Downloaded != 2 || len(res.Failures) != 1 ||
		res.Failures[0].Path != bad.path() || !strings.Contains(res.Failures[0].Error, "SHA-256") || !strings.Contains(errOut, "1 download of export") {
		t.Fatalf("exit %d, %+v %+v, err %q", code, res, res.Files, errOut)
	}
	// The mismatch is retried once with a fresh link, and leaves neither a final nor a partial file.
	if n := fx.linkCalls(dlToken1, fx.seals[bad.path()], bad.path()); n != 2 {
		t.Fatalf("link requested %d times", n)
	}
	for _, p := range []string{bad.path(), bad.path() + apiPartialSuffix} {
		if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(p))); !os.IsNotExist(err) {
			t.Fatalf("%s left behind: %v", p, err)
		}
	}
	// An unverifiable file is checked by its size only; a short one fails.
	short := fx.files[2]
	if err := os.Remove(filepath.Join(dir, filepath.FromSlash(short.path()))); err != nil {
		t.Fatal(err)
	}
	fx.edit(func(fx *dlFixture) { fx.storage[short.path()] = short.content[:3] })
	if code, res, _, _ := fx.download("--files", "--dir", dir); code != ExitPlatform || dlFiles(res).Failed != 2 ||
		!strings.Contains(fmt.Sprint(res.Failures), "got 3 bytes, expected 9") {
		t.Fatalf("short file: exit %d, %+v", code, res.Failures)
	}
}

func TestExportsDownloadRenewsLink(t *testing.T) {
	fx := newDLFixture(t, dlToken1, dlToken2)
	fx.edit(func(fx *dlFixture) { fx.gone[dlToken1] = true })
	dir := filepath.Join(t.TempDir(), "export")
	code, res, _, errOut := fx.download("--files", "--dir", dir)
	if code != 0 || dlFiles(res).Downloaded != 3 || len(fx.f.calls("GET", "/api/exports/"+dlExportID+"/links")) != 2 {
		t.Fatalf("exit %d, %+v, err %q", code, res.Files, errOut)
	}
	fx.checkTree(dir, []int{0, 1}, true)

	// A renewed link that answers 410 too ends the download.
	fx = newDLFixture(t, dlToken1, dlToken2)
	fx.edit(func(fx *dlFixture) { fx.gone[dlToken1], fx.gone[dlToken2] = true, true })
	code, _, _, errOut = fx.download("--files", "--dir", filepath.Join(t.TempDir(), "export"))
	if code != ExitPlatform || !strings.Contains(errOut, "the export's download links no longer work") || len(fx.f.calls("GET", "/api/exports/"+dlExportID+"/links")) != 2 {
		t.Fatalf("second 410: exit %d, err %q", code, errOut)
	}
	// So does an export the API no longer serves links for.
	fx = newDLFixture(t)
	fx.edit(func(fx *dlFixture) { fx.gone[dlToken1] = true })
	var calls atomic.Int32
	fx.f.on("GET", "/api/exports/"+dlExportID+"/links", func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			apiFakeJSON(w, 200, fx.linksDoc(dlToken1))
			return
		}
		apiFakeError(w, http.StatusNotFound, "notFound", "export not found", nil)
	})
	if code, _, _, errOut := fx.download("--dir", filepath.Join(t.TempDir(), "export")); code != ExitPlatform || !strings.Contains(errOut, "no longer work: ") {
		t.Fatalf("deleted export: exit %d, err %q", code, errOut)
	}
}

func TestExportsDownloadRetriesAndFailures(t *testing.T) {
	fx := newDLFixture(t)
	page, shot, c := fx.files[0], fx.files[2], fx.files[3]
	var refused atomic.Int32
	evil := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("a redirect outside the files origin was followed") }))
	defer evil.Close()
	fx.edit(func(fx *dlFixture) {
		fx.s3 = func(w http.ResponseWriter, _ *http.Request, p string) bool {
			switch {
			case p == page.path() && refused.Add(1) == 1:
				// An expired presigned URL: the next attempt gets a fresh one.
				w.WriteHeader(http.StatusForbidden)
				return true
			case p == c.path():
				w.WriteHeader(http.StatusNotFound)
				return true
			}
			return false
		}
		fx.link = func(w http.ResponseWriter, _ string, p string) bool {
			if p != shot.path() {
				return false
			}
			w.Header().Set("Location", evil.URL+"/s3/"+p)
			w.WriteHeader(http.StatusFound)
			return true
		}
	})
	dir := filepath.Join(t.TempDir(), "export")
	code, res, _, errOut := fx.download("--files", "--dir", dir)
	failures := map[string]string{}
	for _, f := range res.Failures {
		failures[f.Path] = f.Error
	}
	if code != ExitPlatform || dlFiles(res).Downloaded != 1 || dlFiles(res).Failed != 2 ||
		!strings.Contains(failures[shot.path()], "outside the export's file storage") || !strings.Contains(failures[c.path()], "HTTP 404") {
		t.Fatalf("exit %d, %+v, failures %v, err %q", code, res.Files, failures, errOut)
	}
	if n := fx.linkCalls(dlToken1, fx.seals[page.path()], page.path()); n != 2 {
		t.Fatalf("403 retried with %d link requests", n)
	}
	if n := fx.linkCalls(dlToken1, fx.seals[c.path()], c.path()); n != 1 {
		t.Fatalf("404 requested %d times", n)
	}
	// A 404 of a link fails that object only.
	fx.edit(func(fx *dlFixture) {
		fx.link = func(w http.ResponseWriter, _ string, p string) bool {
			if !strings.HasPrefix(p, "lists/") || !strings.HasSuffix(p, ".aria2") {
				return false
			}
			apiFakeError(w, http.StatusNotFound, "notFound", "no download at this link", nil)
			return true
		}
		fx.s3 = nil
	})
	code, res, _, _ = fx.download("--files", "--dir", filepath.Join(t.TempDir(), "export"))
	if code != ExitPlatform || res.Tables.Failed != 2 || dlFiles(res).Downloaded != 3 || !strings.Contains(fmt.Sprint(res.Failures), "no download at this link") {
		t.Fatalf("link 404: exit %d, %+v %+v", code, res, res.Failures)
	}
}

func TestExportsDownloadDirectoryGuard(t *testing.T) {
	fx := newDLFixture(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, _, errOut := fx.f.exec("exports", "download", dlExportID, "--dir", dir)
	if code != ExitValidation || !strings.Contains(errOut, "--force") || len(fx.f.calls("GET", "/api/exports/"+dlExportID+"/links")) != 0 {
		t.Fatalf("other content: exit %d, err %q", code, errOut)
	}
	if code, _, _, errOut := fx.download("--dir", dir, "--force"); code != 0 {
		t.Fatalf("--force: exit %d, err %q", code, errOut)
	}
	// A download of another export is not resumed.
	other := t.TempDir()
	if err := os.WriteFile(filepath.Join(other, "manifest.json"), []byte(`{"export":{"id":"8c1f6d0e-2a3b-4c5d-8e9f-0a1b2c3d4e5f"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := fx.f.exec("exports", "download", dlExportID, "--dir", other); code != ExitValidation {
		t.Fatalf("other export: exit %d", code)
	}
	// Partial files of an interrupted start do not count as content.
	partial := t.TempDir()
	if err := os.WriteFile(filepath.Join(partial, "SHA256SUMS"+apiPartialSuffix), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, _, _, errOut := fx.download("--dir", partial); code != 0 {
		t.Fatalf("partial start: exit %d, err %q", code, errOut)
	}
	fx.checkTree(partial, []int{0, 1}, false)
	// A file in place of the directory.
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := fx.f.exec("exports", "download", dlExportID, "--dir", file); code != ExitValidation {
		t.Fatalf("file: exit %d", code)
	}

	// The directory is checked before the wait for an export that is not ready yet.
	mine := t.TempDir()
	if err := os.WriteFile(filepath.Join(mine, "notes.txt"), []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{mine, other, file} {
		f := newAPIFake(t)
		f.reply("GET", "/api/exports/"+dlExportID, 200, apiParquetExportFixture(dlExportID, "running"))
		code, _, errOut = f.exec("exports", "download", dlExportID, "--dir", d)
		calls := f.calls("GET", "/api/exports/"+dlExportID)
		if code != ExitValidation || len(calls) != 1 || calls[0].Query.Get("wait") != "" {
			t.Fatalf("%s before the wait: exit %d, %d calls, err %q", d, code, len(calls), errOut)
		}
	}
}

func TestExportsDownloadExportStates(t *testing.T) {
	f := newAPIFake(t)
	jsonl := apiParquetExportFixture("e1", "ready")
	jsonl["format"], jsonl["parquet"] = "jsonl", nil
	f.reply("GET", "/api/exports/e1", 200, jsonl)
	if code, _, errOut := f.exec("exports", "download", "e1", "--dir", t.TempDir()); code != ExitValidation || !strings.Contains(errOut, "scantor exports get e1 --file") {
		t.Fatalf("jsonl: exit %d, err %q", code, errOut)
	}
	failed := apiParquetExportFixture("e2", "failed")
	failed["error"] = map[string]any{"code": "internal", "message": "the writer crashed"}
	f.sequence("GET", "/api/exports/e2", apiParquetExportFixture("e2", "running"), failed)
	// The directory is checked before the wait but created only after it.
	dir := filepath.Join(t.TempDir(), "export")
	if code, _, errOut := f.exec("exports", "download", "e2", "--dir", dir); code != ExitPlatform || !strings.Contains(errOut, "the writer crashed") {
		t.Fatalf("failed: exit %d, err %q", code, errOut)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the directory of a failed export was created: %v", err)
	}
	if q := f.last("GET", "/api/exports/e2").Query; q.Get("wait") == "" {
		t.Fatalf("the wait does not long-poll: %v", q)
	}
}

func TestExportLinkStateRefusesInvalidLinks(t *testing.T) {
	good := func() *api.ExportLinks {
		return &api.ExportLinks{ExportID: dlExportID, Base: "https://scantor.example.org/dl/" + dlExportID + "/" + dlToken1 + "/", FilesOrigin: "https://s3.example.org"}
	}
	s := &apiExportLinkState{exportID: dlExportID}
	if err := s.set(good()); err != nil {
		t.Fatal(err)
	}
	for name, edit := range map[string]func(*api.ExportLinks){
		"other export":  func(l *api.ExportLinks) { l.ExportID = "8c1f6d0e-2a3b-4c5d-8e9f-0a1b2c3d4e5f" },
		"no token":      func(l *api.ExportLinks) { l.Base = "https://scantor.example.org/dl/" + dlExportID + "/" },
		"short token":   func(l *api.ExportLinks) { l.Base = "https://scantor.example.org/dl/" + dlExportID + "/sdl_abc/" },
		"query":         func(l *api.ExportLinks) { l.Base += "?x=1" },
		"scheme":        func(l *api.ExportLinks) { l.Base = strings.Replace(l.Base, "https", "ftp", 1) },
		"origin path":   func(l *api.ExportLinks) { l.FilesOrigin = "https://s3.example.org/bucket" },
		"origin scheme": func(l *api.ExportLinks) { l.FilesOrigin = "s3.example.org" },
	} {
		l := good()
		edit(l)
		err := (&apiExportLinkState{exportID: dlExportID}).set(l)
		if err == nil || ExitCode(err) != ExitPlatform || strings.Contains(err.Error(), "sdl_") {
			t.Errorf("%s: %v", name, err)
		}
	}
	origin := s.origin
	for raw, same := range map[string]bool{
		"https://s3.example.org/x":     true,
		"https://S3.example.org:443/x": true,
		"http://s3.example.org/x":      false,
		"https://s3.example.org:8443/": false,
		"https://evil.example.org/x":   false,
	} {
		u, _ := url.Parse(raw)
		if got := apiSameOrigin(u, origin); got != same {
			t.Errorf("apiSameOrigin(%s) = %v", raw, got)
		}
	}
}

func TestExportsDownloadRequest(t *testing.T) {
	// The docker shim dials a loopback file storage through host.docker.internal with the signed Host header; the
	// request carries the Range and never the API key.
	var seen *http.Request
	app, _, _ := testApp(nil)
	app.Containerized = func() bool { return true }
	d := &apiExportDownloader{app: app, http: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		seen = r
		return &http.Response{StatusCode: http.StatusPartialContent, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{}}, nil
	})}}
	resp, err := d.request(context.Background(), "http://localhost:9000/scantor/files/x?X-Amz-Signature=s", 10)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if seen.URL.Host != "host.docker.internal:9000" || seen.Host != "localhost:9000" || seen.Header.Get("Range") != "bytes=10-" || seen.Header.Get("Authorization") != "" {
		t.Fatalf("request %s host %s headers %v", seen.URL, seen.Host, seen.Header)
	}
	// A transport error never names the URL (an export link).
	d.http = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) { return nil, io.ErrUnexpectedEOF })}
	_, err = d.request(context.Background(), "https://scantor.example.org/dl/"+dlExportID+"/"+dlToken1+"/o/SHA256SUMS", 0)
	if err == nil || strings.Contains(err.Error(), "sdl_") || strings.Contains(err.Error(), "scantor.example.org") {
		t.Fatalf("error %v", err)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestExportsDownloadHelpers(t *testing.T) {
	var p apiExportProgress
	p.objectsDone.Store(3)
	p.objectsTotal.Store(12)
	p.bytesDone.Store(1024)
	p.bytesTotal.Store(2048)
	if got := p.line(512); got != "objects 3/12 · 1.0 KiB / 2.0 KiB · 512 B/s" {
		t.Fatalf("line %q", got)
	}
	p.filesPhase.Store(true)
	p.filesDone.Store(1)
	p.filesTotal.Store(3)
	if got := p.line(3 << 20); got != "objects 3/12 · files 1/3 · 1.0 KiB / 2.0 KiB · 3.0 MiB/s" {
		t.Fatalf("line %q", got)
	}

	parts, err := apiParseExportParts("0, 3-5,9")
	if err != nil || len(parts) != 5 || !parts.has(4) || parts.has(6) || !apiExportParts(nil).has(7) {
		t.Fatalf("parts %v %v", parts, err)
	}

	sum := strings.Repeat("a", 64)
	objects, err := apiParseExportSums([]byte(sum + "  manifest.json\n" + sum + "  tables/files/part-00012-3f2a9c1e.parquet\n"))
	if err != nil || len(objects) != 2 || objects[0].part != -1 || objects[1].part != 12 {
		t.Fatalf("sums %+v %v", objects, err)
	}
	for name, bad := range map[string]string{
		"no newline":   sum + "  manifest.json",
		"no manifest":  sum + "  SHA256SUMS\n",
		"itself":       sum + "  manifest.json\n" + sum + "  SHA256SUMS\n",
		"index":        sum + "  manifest.json\n" + sum + "  index.txt\n",
		"traversal":    sum + "  manifest.json\n" + sum + "  ../etc/passwd\n",
		"source":       sum + "  manifest.json\n" + sum + "  source.json\n",
		"duplicate":    sum + "  manifest.json\n" + sum + "  manifest.json\n",
		"one space":    sum + " manifest.json\n",
		"uppercase":    strings.ToUpper(sum) + "  manifest.json\n",
		"file of scan": sum + "  manifest.json\n" + sum + "  files/0/aaaaaaaa-0000-4000-8000-000000000001/a.txt\n",
	} {
		if _, err := apiParseExportSums([]byte(bad)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if got := apiRetryAfter("7"); got != 7*time.Second {
		t.Fatalf("Retry-After %v", got)
	}
	if got := apiRetryAfter("3600"); got != apiExportRetryAfterMax {
		t.Fatalf("Retry-After %v", got)
	}
}
