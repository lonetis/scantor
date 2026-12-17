package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Node allocations travel three-state: a value, null (Clear…) or omitted; updateScanNodeAllocations is a
// PATCH of the scan, and replace with no nodes sends an empty list.
func TestScanNodeAllocationRequests(t *testing.T) {
	const scanID = "5e1f0c2d-8a7b-4c3d-9e1f-2a3b4c5d6e7f"
	const nodeID = "2d9e4f1a-6b7c-4d8e-9f0a-1b2c3d4e5f6a"
	type seen struct{ method, path, body string }
	var got []seen
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got = append(got, seen{r.Method, r.URL.Path, string(body)})
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"`+scanID+`","state":"running","nodeAllocations":[{"nodeId":"`+nodeID+`","nodeName":"scan-eu-1","workers":2,"maxWorkers":null}]}`)
	}))
	defer srv.Close()
	c := newTestClient(t, srv, Credential{Kind: PrincipalUser, Token: "sk_scantor_test"})
	ctx := context.Background()
	two, zero := 2, 0

	scan, err := c.UpdateScanNodeAllocations(ctx, scanID, UpdateScanNodeAllocations{
		Nodes:   []NodeAllocationPatch{{NodeID: nodeID, Workers: &two, ClearMaxWorkers: true}, {NodeID: "n2", MaxWorkers: &zero}},
		Workers: &two,
	})
	if err != nil || len(scan.NodeAllocations) != 1 || *scan.NodeAllocations[0].NodeName != "scan-eu-1" || scan.NodeAllocations[0].MaxWorkers != nil {
		t.Fatalf("update: %+v %v", scan, err)
	}
	if _, err := c.UpdateScanNodeAllocations(ctx, scanID, UpdateScanNodeAllocations{Nodes: []NodeAllocationPatch{}, Replace: true}); err != nil {
		t.Fatal(err)
	}
	want := []seen{
		{"PATCH", "/api/scans/" + scanID + "/node-allocations", `{"nodes":[{"nodeId":"` + nodeID + `","workers":2,"maxWorkers":null},{"nodeId":"n2","maxWorkers":0}],"workers":2}`},
		{"PATCH", "/api/scans/" + scanID + "/node-allocations", `{"nodes":[],"replace":true}`},
	}
	if len(got) != len(want) {
		t.Fatalf("requests = %+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("request %d = %+v, want %+v", i, got[i], want[i])
		}
	}

	b, _ := json.Marshal(StartScan{Revision: "echo@1", NodeAllocations: []NodeAllocationPatch{{NodeID: nodeID, ClearWorkers: true, MaxWorkers: &zero}}})
	if string(b) != `{"revision":"echo@1","nodeAllocations":[{"nodeId":"`+nodeID+`","workers":null,"maxWorkers":0}]}` {
		t.Fatalf("start: %s", b)
	}
	b, _ = json.Marshal(UpdateScanNodeAllocations{Workers: &two})
	if string(b) != `{"workers":2}` {
		t.Fatalf("workers only: %s", b)
	}
}

// getExportLinks and revokeExportLinks address the links of one export; exportScanInline refuses the
// parquet format before any request.
func TestExportLinksRequests(t *testing.T) {
	const exportID = "0f6c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"
	var got []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = append(got, r.Method+" "+r.URL.Path)
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"exportId":"`+exportID+`","base":"https://scantor.example.org/dl/`+exportID+`/sdl_x/","cutDirs":4,`+
			`"sums":{"path":"SHA256SUMS","bytes":12,"sha256":"ab"},"files":{"listed":3,"bytes":30},"commands":{"cli":"scantor exports download `+exportID+` --files"}}`)
	}))
	defer srv.Close()
	c := newTestClient(t, srv, Credential{Kind: PrincipalUser, Token: "sk_scantor_test"})
	ctx := context.Background()

	links, err := c.GetExportLinks(ctx, exportID)
	if err != nil || links.ExportID != exportID || links.CutDirs != 4 || links.Sums.Path != "SHA256SUMS" || links.Files.Listed != 3 ||
		links.Commands.CLI != "scantor exports download "+exportID+" --files" {
		t.Fatalf("links: %+v %v", links, err)
	}
	if err := c.RevokeExportLinks(ctx, exportID); err != nil {
		t.Fatal(err)
	}
	if _, err := c.ExportScanInline(ctx, "s", ExportInlineQuery{Format: ExportParquet}); !errors.Is(err, ErrInlineParquet) {
		t.Fatalf("inline parquet: %v", err)
	}
	want := []string{"GET /api/exports/" + exportID + "/links", "DELETE /api/exports/" + exportID + "/links"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("requests = %v", got)
	}
}
