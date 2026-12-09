package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
)

func TestRipeStatAnnouncesTheFixturePrefixes(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+ripeStatPath, announcedPrefixes)

	tests := []struct {
		name     string
		query    string
		status   int
		answer   string
		resource string
		prefixes []string
	}{
		{name: "both families", query: "resource=AS64496&sourceapp=scantor", status: http.StatusOK, answer: "ok", resource: "64496",
			prefixes: []string{"203.0.113.0/25", "2001:db8:4000::/36"}},
		{name: "a private prefix next to a public one", query: "resource=AS64497", status: http.StatusOK, answer: "ok", resource: "64497",
			prefixes: []string{"10.0.0.0/8", "203.0.113.128/26"}},
		{name: "lowercase AS prefix", query: "resource=as64496", status: http.StatusOK, answer: "ok", resource: "64496",
			prefixes: []string{"203.0.113.0/25", "2001:db8:4000::/36"}},
		{name: "server error", query: "resource=AS64498", status: http.StatusInternalServerError, answer: "error"},
		{name: "rate limit", query: "resource=AS64499", status: http.StatusTooManyRequests, answer: "error"},
		{name: "announces nothing", query: "resource=AS64500", status: http.StatusOK, answer: "ok", resource: "64500", prefixes: []string{}},
		{name: "no resource", query: "", status: http.StatusBadRequest, answer: "error"},
		{name: "not an AS number", query: "resource=192.0.2.0/24", status: http.StatusBadRequest, answer: "error"},
		{name: "beyond 32 bits", query: "resource=AS4294967296", status: http.StatusBadRequest, answer: "error"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://fixtures.scantor.localhost:8089"+ripeStatPath+"?"+tc.query, nil))

			if rec.Code != tc.status {
				t.Fatalf("status %d, want %d: %s", rec.Code, tc.status, rec.Body.String())
			}
			if got := rec.Header().Get("Content-Type"); got != "application/json" {
				t.Errorf("Content-Type %q, want application/json", got)
			}
			var body struct {
				Status     string `json:"status"`
				StatusCode int    `json:"status_code"`
				Data       *struct {
					Resource string `json:"resource"`
					Prefixes []struct {
						Prefix    string `json:"prefix"`
						Timelines []any  `json:"timelines"`
					} `json:"prefixes"`
				} `json:"data"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("the answer is not JSON: %v\n%s", err, rec.Body.String())
			}
			if body.Status != tc.answer || body.StatusCode != tc.status {
				t.Errorf("status %q (%d), want %q (%d)", body.Status, body.StatusCode, tc.answer, tc.status)
			}
			if tc.prefixes == nil {
				if body.Data != nil {
					t.Errorf("a failed data call has data: %s", rec.Body.String())
				}
				return
			}
			if body.Data == nil {
				t.Fatalf("the answer has no data: %s", rec.Body.String())
			}
			if body.Data.Resource != tc.resource {
				t.Errorf("resource %q, want %q", body.Data.Resource, tc.resource)
			}
			prefixes := []string{}
			for _, p := range body.Data.Prefixes {
				prefixes = append(prefixes, p.Prefix)
				if p.Timelines == nil {
					t.Errorf("prefix %s has no timelines array", p.Prefix)
				}
			}
			if !slices.Equal(prefixes, tc.prefixes) {
				t.Errorf("prefixes %v, want %v", prefixes, tc.prefixes)
			}
		})
	}
}

func TestRipeStatAnswersOnlyGet(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+ripeStatPath, announcedPrefixes)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "http://fixtures.scantor.localhost:8089"+ripeStatPath+"?resource=AS64496", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST answered %d, want 405", rec.Code)
	}
}
