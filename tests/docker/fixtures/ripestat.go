package main

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strconv"
)

// The RIPEstat fake (docs/testing.md §7.9): SCANTOR_OPT_OUT_ASN_URL of the test stack points at /ripestat, where
// GET /ripestat/data/announced-prefixes/data.json?resource=AS<n> answers like the announced-prefixes data call of
// the RIPEstat Data API (https://stat.ripe.net/docs/data-api/api-endpoints/announced-prefixes), which the opt-out
// refresh uses to expand opted-out AS numbers. The documentation AS numbers below cover the refresh's cases; every
// other AS number announces nothing.

// ripeStatPath is the path of the announced-prefixes data call below the fake's base URL.
const ripeStatPath = "/ripestat/data/announced-prefixes/data.json"

var ripeStatResource = regexp.MustCompile(`^(?i)as(\d{1,10})$`)

// ripeStatAnnouncements are the prefixes the fake announces per AS number.
var ripeStatAnnouncements = map[uint64][]string{
	// IPv4 and IPv6 prefixes, both kept by the refresh
	64496: {"203.0.113.0/25", "2001:db8:4000::/36"},
	// a private prefix, which the refresh drops, next to a public one
	64497: {"10.0.0.0/8", "203.0.113.128/26"},
}

// ripeStatFailures are the AS numbers whose data call fails with an HTTP status: a server error the refresh keeps
// the previous prefixes on, and RIPEstat's rate limit.
var ripeStatFailures = map[uint64]int{
	64498: http.StatusInternalServerError,
	64499: http.StatusTooManyRequests,
}

type ripeStatPrefix struct {
	Prefix    string `json:"prefix"`
	Timelines []any  `json:"timelines"`
}

type ripeStatData struct {
	Resource string           `json:"resource"`
	Prefixes []ripeStatPrefix `json:"prefixes"`
}

type ripeStatAnswer struct {
	Status     string        `json:"status"`
	StatusCode int           `json:"status_code"`
	Messages   [][]string    `json:"messages"`
	Data       *ripeStatData `json:"data"`
}

// announcedPrefixes answers GET /ripestat/data/announced-prefixes/data.json.
func announcedPrefixes(w http.ResponseWriter, r *http.Request) {
	asn, ok := ripeStatASN(r.URL.Query().Get("resource"))
	if !ok {
		writeRipeStat(w, http.StatusBadRequest, ripeStatAnswer{
			Status: "error", Messages: [][]string{{"error", "resource must be an AS number (AS<n>)"}},
		})
		return
	}
	if status, ok := ripeStatFailures[asn]; ok {
		writeRipeStat(w, status, ripeStatAnswer{
			Status: "error", Messages: [][]string{{"error", http.StatusText(status)}},
		})
		return
	}
	prefixes := make([]ripeStatPrefix, 0, len(ripeStatAnnouncements[asn]))
	for _, prefix := range ripeStatAnnouncements[asn] {
		prefixes = append(prefixes, ripeStatPrefix{Prefix: prefix, Timelines: []any{}})
	}
	writeRipeStat(w, http.StatusOK, ripeStatAnswer{
		Status: "ok", Messages: [][]string{},
		Data: &ripeStatData{Resource: strconv.FormatUint(asn, 10), Prefixes: prefixes},
	})
}

// ripeStatASN parses a resource parameter AS<n> (case-insensitive) with a 32-bit AS number.
func ripeStatASN(resource string) (uint64, bool) {
	m := ripeStatResource.FindStringSubmatch(resource)
	if m == nil {
		return 0, false
	}
	asn, err := strconv.ParseUint(m[1], 10, 32)
	return asn, err == nil
}

func writeRipeStat(w http.ResponseWriter, status int, answer ripeStatAnswer) {
	answer.StatusCode = status
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(answer)
}
