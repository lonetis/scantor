package cli

import (
	"strings"
	"testing"

	"github.com/lonetis/scantor/internal/api"
)

const apiOtherNodeID = "8f1e2d3c-4b5a-4c6d-9e7f-0a1b2c3d4e5f"

// apiAllocatedScanFixture is a running scan of 4 workers with a node allocation on scan-eu-1 and a scan
// node limit of 0 on a node that no longer exists.
func apiAllocatedScanFixture() map[string]any {
	settings := apiScanFixture("running", 0, 0, nil)["settings"].(map[string]any)
	settings["workers"] = 4
	return apiScanFixture("running", 0, 0, map[string]any{
		"settings": settings,
		"nodeAllocations": []any{
			map[string]any{"nodeId": apiNodeID, "nodeName": "scan-eu-1", "workers": 2, "maxWorkers": nil},
			map[string]any{"nodeId": apiOtherNodeID, "nodeName": nil, "workers": nil, "maxWorkers": 0},
		},
	})
}

func TestAPIScansAllocate(t *testing.T) {
	f := newAPIFake(t)
	path := "/api/scans/" + apiScanID + "/node-allocations"
	f.reply("GET", "/api/nodes", 200, map[string]any{"items": []any{apiNodeFixture("scan-eu-1")}})
	f.reply("PATCH", path, 200, apiAllocatedScanFixture())

	code, out, errOut := f.exec("scans", "allocate", apiScanID, "--node", "scan-eu-1=2", "--limit", "scan-eu-1=3", "--limit", apiOtherNodeID+"=0", "--workers", "4")
	if code != 0 || !strings.Contains(out, "scan "+apiScanID+": 4 workers; node allocations: scan-eu-1: 2 workers; "+apiOtherNodeID+" (deleted): limit 0 (2 of 4 workers floating)") {
		t.Fatalf("exit %d, out %q, err %q", code, out, errOut)
	}
	apiJSONEqual(t, f.last("PATCH", path).Body, `{"nodes":[{"nodeId":"`+apiNodeID+`","workers":2,"maxWorkers":3},{"nodeId":"`+apiOtherNodeID+`","maxWorkers":0}],"workers":4}`)
	if n := len(f.calls("GET", "/api/nodes")); n != 1 {
		t.Fatalf("node names resolved with %d listNodes calls", n)
	}

	// Ids need no listNodes call; none and --remove send null.
	code, _, errOut = f.exec("scans", "allocate", apiScanID, "--node", apiNodeID+"=none", "--remove", strings.ToUpper(apiOtherNodeID))
	if code != 0 {
		t.Fatalf("none/remove: exit %d, err %q", code, errOut)
	}
	apiJSONEqual(t, f.last("PATCH", path).Body, `{"nodes":[{"nodeId":"`+apiNodeID+`","workers":null},{"nodeId":"`+apiOtherNodeID+`","workers":null,"maxWorkers":null}]}`)
	if n := len(f.calls("GET", "/api/nodes")); n != 1 {
		t.Fatalf("ids looked up with listNodes (%d calls)", n)
	}

	// --replace alone clears the list.
	if code, _, errOut := f.exec("scans", "allocate", apiScanID, "--replace"); code != 0 {
		t.Fatalf("replace: exit %d, err %q", code, errOut)
	}
	apiJSONEqual(t, f.last("PATCH", path).Body, `{"nodes":[],"replace":true}`)

	code, out, _ = f.exec("scans", "allocate", apiScanID, "--limit", apiNodeID+"=0", "-o", "json")
	if code != 0 || len(apiDecode[api.Scan](t, []byte(out)).NodeAllocations) != 2 {
		t.Fatalf("json: exit %d, out %q", code, out)
	}

	before := f.count()
	for name, args := range map[string][]string{
		"nothing to change": {"scans", "allocate", apiScanID},
		"no value":          {"scans", "allocate", apiScanID, "--node", "scan-eu-1"},
		"no node":           {"scans", "allocate", apiScanID, "--node", "=2"},
		"zero allocation":   {"scans", "allocate", apiScanID, "--node", "scan-eu-1=0"},
		"negative limit":    {"scans", "allocate", apiScanID, "--limit", "scan-eu-1=-1"},
		"not a number":      {"scans", "allocate", apiScanID, "--limit", "scan-eu-1=many"},
		"node twice":        {"scans", "allocate", apiScanID, "--node", "scan-eu-1=1", "--node", "scan-eu-1=2"},
		"remove and set":    {"scans", "allocate", apiScanID, "--node", "scan-eu-1=1", "--remove", "scan-eu-1"},
		"zero workers":      {"scans", "allocate", apiScanID, "--workers", "0"},
		"no scan":           {"scans", "allocate", "--workers", "2"},
	} {
		if code, _, errOut := f.exec(args...); code != ExitValidation {
			t.Errorf("%s: exit %d, stderr %q", name, code, errOut)
		}
	}
	if f.count() != before {
		t.Fatal("invalid invocations sent requests")
	}

	if code, _, errOut := f.exec("scans", "allocate", apiScanID, "--node", "scan-us-9=1"); code != ExitValidation || !strings.Contains(errOut, `node "scan-us-9" not found`) {
		t.Fatalf("unknown node: exit %d, stderr %q", code, errOut)
	}
	f.fail("PATCH", path, 400, "validationFailed", "invalid node allocations", map[string]any{"issues": []any{map[string]any{"path": "nodes.0.nodeId", "message": "the node does not match the scan’s node selector"}}})
	if code, _, errOut := f.exec("scans", "allocate", apiScanID, "--node", apiNodeID+"=1"); code != ExitValidation || !strings.Contains(errOut, "node selector") {
		t.Fatalf("refused: exit %d, stderr %q", code, errOut)
	}
}

func TestAPIScansStartNodeAllocations(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/nodes", 200, map[string]any{"items": []any{apiNodeFixture("scan-eu-1")}})
	f.reply("POST", "/api/scans", 201, apiScanFixture("creating", 0, 0, nil))
	code, _, errOut := f.exec("scans", "start", "echo@3", "--workers", "4", "--node-allocation", "scan-eu-1=2", "--node-limit", apiOtherNodeID+"=0", "--node-limit", "scan-eu-1=3")
	if code != 0 {
		t.Fatalf("exit %d, err %q", code, errOut)
	}
	apiJSONEqual(t, f.last("POST", "/api/scans").Body, `{"revision":"echo@3","settings":{"workers":4},"nodeAllocations":[{"nodeId":"`+apiNodeID+`","workers":2,"maxWorkers":3},{"nodeId":"`+apiOtherNodeID+`","maxWorkers":0}]}`)

	// Without the flags the body carries no node allocations and no node is looked up.
	lists := len(f.calls("GET", "/api/nodes"))
	if code, _, _ := f.exec("scans", "start", "echo@3"); code != 0 || len(f.calls("GET", "/api/nodes")) != lists {
		t.Fatalf("plain start: exit %d", code)
	}
	apiJSONEqual(t, f.last("POST", "/api/scans").Body, `{"revision":"echo@3"}`)

	before := f.count()
	for name, args := range map[string][]string{
		"zero allocation": {"scans", "start", "echo@3", "--node-allocation", "scan-eu-1=0"},
		"none":            {"scans", "start", "echo@3", "--node-limit", "scan-eu-1=none"},
		"node twice":      {"scans", "start", "echo@3", "--node-limit", "a=1", "--node-limit", "a=2"},
	} {
		if code, _, errOut := f.exec(args...); code != ExitValidation {
			t.Errorf("%s: exit %d, stderr %q", name, code, errOut)
		}
	}
	if f.count() != before {
		t.Fatal("invalid invocations sent requests")
	}
}

func TestAPIScansGetNodeAllocations(t *testing.T) {
	f := newAPIFake(t)
	f.reply("GET", "/api/scans/"+apiScanID, 200, apiAllocatedScanFixture())
	code, out, _ := f.exec("scans", "get", apiScanID)
	if code != 0 || !strings.Contains(out, "node allocations  scan-eu-1: 2 workers; "+apiOtherNodeID+" (deleted): limit 0 (2 of 4 workers floating)") {
		t.Fatalf("exit %d, out\n%s", code, out)
	}
	f.reply("GET", "/api/scans/"+apiScanID, 200, apiScanFixture("running", 0, 0, nil))
	if _, out, _ := f.exec("scans", "get", apiScanID); strings.Contains(out, "node allocations") {
		t.Fatalf("a scan without node allocations shows the row:\n%s", out)
	}
}
