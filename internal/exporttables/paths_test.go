package exporttables

import (
	"encoding/json"
	"regexp"
	"testing"
)

// TestPathsCorpus checks the path grammar against tests/corpora/export-paths.json, which pins the TypeScript twin
// (orchestrator/shared/utils/export-paths.ts) too.
func TestPathsCorpus(t *testing.T) {
	type section struct{ Valid, Invalid []string }
	var corpus struct {
		Version                   int
		Objects, Files, ListLines section
	}
	if err := json.Unmarshal(readRepoFile(t, "tests/corpora/export-paths.json"), &corpus); err != nil {
		t.Fatal(err)
	}
	if corpus.Version != 1 || len(corpus.Objects.Valid) == 0 || len(corpus.Files.Invalid) == 0 || len(corpus.ListLines.Valid) == 0 {
		t.Fatalf("corpus %+v", corpus)
	}
	for _, p := range corpus.Objects.Valid {
		if !ObjectPath.MatchString(p) {
			t.Errorf("object %q rejected", p)
		}
	}
	for _, p := range corpus.Objects.Invalid {
		if ObjectPath.MatchString(p) {
			t.Errorf("object %q accepted", p)
		}
	}
	for _, p := range corpus.Files.Valid {
		fp, ok := ParseFilePath(p)
		if !ok || fp.String() != p || !IsFileID(fp.FileID) {
			t.Errorf("file %q: %+v %v", p, fp, ok)
		}
	}
	for _, p := range corpus.Files.Invalid {
		if IsFilePath(p) {
			t.Errorf("file %q accepted", p)
		}
	}
	alphabet := regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)
	for _, line := range corpus.ListLines.Valid {
		l, ok := ParseListLine(line)
		if !ok || l.Seal+"/"+l.Path != line || !alphabet.MatchString(line) {
			t.Errorf("line %q: %+v %v", line, l, ok)
		}
	}
	for _, line := range corpus.ListLines.Invalid {
		if l, ok := ParseListLine(line); ok || l != (ListLine{}) {
			t.Errorf("line %q accepted: %+v", line, l)
		}
	}
}

func TestPartName(t *testing.T) {
	if got, err := PartName(0, "3f2a9c1e"); err != nil || got != "part-00000-3f2a9c1e" {
		t.Fatal(got, err)
	}
	if got, err := PartName(MaxParts-1, "00000000"); err != nil || !ObjectPath.MatchString("tables/files/"+got+".parquet") {
		t.Fatal(got, err)
	}
	for _, n := range []int{-1, 100_000} {
		if _, err := PartName(n, "3f2a9c1e"); err == nil {
			t.Errorf("part %d accepted", n)
		}
	}
	for _, id := range []string{"", "3F2A9C1E", "3f2a9c1", "3f2a9c1e0"} {
		if _, err := PartName(0, id); err == nil {
			t.Errorf("write id %q accepted", id)
		}
	}
	if !IsFileID("e0c4b2a1-9f8e-4d7c-8b6a-5f4e3d2c1b0a") || IsFileID("e0c4b2a1-9f8e-1d7c-8b6a-5f4e3d2c1b0a") || IsFileID("E0C4B2A1-9F8E-4D7C-8B6A-5F4E3D2C1B0A") {
		t.Fatal("IsFileID")
	}
	if !LinkTokenPattern.MatchString("sdl_"+"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV") || LinkCutDirs != 4 {
		t.Fatal("link token")
	}
}
