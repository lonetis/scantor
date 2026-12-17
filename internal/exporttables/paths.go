package exporttables

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// The path grammar of parquet exports and their export links (docs/data-model.md §4.14.3, docs/api.md §9), the Go
// twin of orchestrator/shared/utils/export-paths.ts; tests/corpora/export-paths.json pins both. An export link is
//
//	<SCANTOR_PUBLIC_URL>/dl/<exportId>/<linkToken>/<seal>/<path>
//
// with the seal `o` for an object of the export itself (ObjectPath) or a 44-character file seal for one file of a
// scan (FilePath). Download lists and index lists hold `<seal>/<path>` lines relative to the link, so every byte of
// such a line comes from a fixed alphabet and no line can carry a URL, an option or a dot segment.

// LinkCutDirs is the number of directories wget's --cut-dirs strips from a link (`dl/<exportId>/<linkToken>/<seal>`):
// the public URL has no path.
const LinkCutDirs = 4

// ObjectSeal is the seal of the export's own objects.
const ObjectSeal = "o"

// MaxParts is the most parts of one parquet export (five-digit part numbers; the export document lists every part).
const MaxParts = 10_000

// maxSafeInteger is the largest seq a file path may carry (JavaScript's Number.MAX_SAFE_INTEGER).
const maxSafeInteger = 1<<53 - 1

var (
	// LinkTokenPattern matches `sdl_` + base64url of user id (16 bytes), link epoch (4 bytes) and MAC (16 bytes).
	LinkTokenPattern = regexp.MustCompile(`^sdl_[A-Za-z0-9_-]{48}$`)
	// FileSealPattern matches base64url of the execution id (16 bytes) and the file MAC (16 bytes).
	FileSealPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{44}$`)
	// ObjectPath matches the objects of a parquet export a link serves (`source.json` is internal and never served).
	ObjectPath = regexp.MustCompile(`^(manifest\.json|SHA256SUMS|index\.(txt|aria2)|tables/(analyses|files)/part-[0-9]{5}-[0-9a-f]{8}\.parquet|lists/files-[0-9]{5}-[0-9a-f]{8}\.(txt|aria2|sha256))$`)
	// FilePathPattern matches `files/<seq>/<fileId>/<safeName>`, the local path of a listed file (and the tail of its
	// link). ParseFilePath also rejects the leaves `.` and `..` and seqs above 2^53 − 1.
	FilePathPattern = regexp.MustCompile(`^files/(0|[1-9][0-9]{0,15})/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/([A-Za-z0-9._-]{1,128})$`)

	fileIDPattern  = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	writeIDPattern = regexp.MustCompile(`^[0-9a-f]{8}$`)
)

// FilePath is the parsed path of a listed file.
type FilePath struct {
	Seq      int64
	FileID   string
	SafeName string
}

// String renders `files/<seq>/<fileId>/<safeName>`.
func (p FilePath) String() string {
	return "files/" + strconv.FormatInt(p.Seq, 10) + "/" + p.FileID + "/" + p.SafeName
}

// IsFileID reports whether id is a lowercase uuid v4, the only file id a download list carries.
func IsFileID(id string) bool { return fileIDPattern.MatchString(id) }

// ParseFilePath parses `files/<seq>/<fileId>/<safeName>`; ok is false when path breaks the grammar.
func ParseFilePath(path string) (FilePath, bool) {
	m := FilePathPattern.FindStringSubmatch(path)
	if m == nil || m[3] == "." || m[3] == ".." {
		return FilePath{}, false
	}
	seq, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil || seq > maxSafeInteger {
		return FilePath{}, false
	}
	return FilePath{Seq: seq, FileID: m[2], SafeName: m[3]}, true
}

// IsFilePath reports whether path is the path of a listed file.
func IsFilePath(path string) bool {
	_, ok := ParseFilePath(path)
	return ok
}

// PartName returns `part-00000-3f2a9c1e`: the name of part n written by the write writeID, shared by both tables and
// the part's download lists.
func PartName(n int, writeID string) (string, error) {
	if n < 0 || n > 99_999 {
		return "", fmt.Errorf("invalid export part number %d", n)
	}
	if !writeIDPattern.MatchString(writeID) {
		return "", fmt.Errorf("invalid export write id %q", writeID)
	}
	return fmt.Sprintf("part-%05d-%s", n, writeID), nil
}

// ListLine is one line of a download list or an index list, relative to an export link.
type ListLine struct {
	// Seal is ObjectSeal or a file seal (not verified here).
	Seal string
	// Path is an object path (seal `o`) or a file path.
	Path string
}

// ParseListLine parses `o/<object path>` or `<fileSeal>/files/<seq>/<fileId>/<safeName>`; ok is false when the line
// breaks the grammar.
func ParseListLine(line string) (ListLine, bool) {
	seal, path, found := strings.Cut(line, "/")
	if !found {
		return ListLine{}, false
	}
	var ok bool
	if seal == ObjectSeal {
		ok = ObjectPath.MatchString(path)
	} else {
		ok = FileSealPattern.MatchString(seal) && IsFilePath(path)
	}
	if !ok {
		return ListLine{}, false
	}
	return ListLine{Seal: seal, Path: path}, true
}
