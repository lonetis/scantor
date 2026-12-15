package api

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"time"
)

// Disclaimer page and opt-out methods of the user API (docs/api.md, tags `disclaimer` and `opt-outs`). Every
// route is admin-only; a non-admin gets 403 adminRequired.

func optOutPath(optOutID string) string { return "/api/opt-outs/" + PathSegment(optOutID) }

func optOutRequestPath(optOutRequestID string) string {
	return "/api/opt-out-requests/" + PathSegment(optOutRequestID)
}

// ── disclaimer page ──────────────────────────────────────────────────────────

// GetDisclaimer calls getDisclaimer: the current disclaimer page, read fresh, so its Revision can be the
// base of an update.
func (c *Client) GetDisclaimer(ctx context.Context) (*Disclaimer, error) {
	var out Disclaimer
	return &out, c.getJSON(ctx, "/api/disclaimer", nil, &out)
}

// UpdateDisclaimer calls updateDisclaimer. A body.Revision other than the current one answers 409
// invalidState with details {revision}.
func (c *Client) UpdateDisclaimer(ctx context.Context, body UpdateDisclaimer) (*Disclaimer, error) {
	var out Disclaimer
	return &out, c.userCall(ctx, http.MethodPatch, "/api/disclaimer", nil, body, &out, 0)
}

// PreviewDisclaimer calls previewDisclaimer: the page rendered as the public listener would serve it,
// without saving it.
func (c *Client) PreviewDisclaimer(ctx context.Context, body PreviewDisclaimerRequest) (*DisclaimerPreview, error) {
	var out DisclaimerPreview
	return &out, c.postJSON(ctx, "/api/disclaimer/preview", nil, body, &out, 0)
}

// ── opt-outs ─────────────────────────────────────────────────────────────────

// ListOptOuts calls listOptOuts: the opt-out list, newest first, without the prefixes of asn opt-outs.
func (c *Client) ListOptOuts(ctx context.Context, query ListOptOutsQuery) (*Page[OptOut], error) {
	q := pageValues(query.PageQuery)
	setIf(q, "kind", query.Kind)
	setIf(q, "q", query.Q)
	var out Page[OptOut]
	return &out, c.getJSON(ctx, "/api/opt-outs", q, &out)
}

// GetOptOut calls getOptOut: one opt-out with every prefix of an asn opt-out.
func (c *Client) GetOptOut(ctx context.Context, optOutID string) (*OptOut, error) {
	var out OptOut
	return &out, c.getJSON(ctx, optOutPath(optOutID), nil, &out)
}

// CreateOptOut calls createOptOut. An existing opt-out of the same target answers 409 alreadyExists with
// details {id}; a target that adds broad coverage without body.Confirm answers 422 confirmationRequired
// with OptOutConfirmationDetails.
func (c *Client) CreateOptOut(ctx context.Context, body CreateOptOut) (*OptOut, error) {
	var out OptOut
	return &out, c.postJSON(ctx, "/api/opt-outs", nil, body, &out, 0)
}

// UpdateOptOut calls updateOptOut.
func (c *Client) UpdateOptOut(ctx context.Context, optOutID string, body UpdateOptOut) (*OptOut, error) {
	var out OptOut
	return &out, c.userCall(ctx, http.MethodPatch, optOutPath(optOutID), nil, body, &out, 0)
}

// DeleteOptOut calls deleteOptOut.
func (c *Client) DeleteOptOut(ctx context.Context, optOutID string) error {
	return c.userCall(ctx, http.MethodDelete, optOutPath(optOutID), nil, nil, nil, 0)
}

// CheckOptOut calls checkOptOut: whether the opt-out list covers target (sent as written; the server
// parses it like an opt-out target).
func (c *Client) CheckOptOut(ctx context.Context, target string) (*OptOutCheck, error) {
	body := struct {
		Target string `json:"target"`
	}{Target: target}
	var out OptOutCheck
	return &out, c.postJSON(ctx, "/api/opt-outs/check", nil, body, &out, 0)
}

// GetOptOutBlocklist calls getOptOutBlocklist; prefixes adds the compiled lists.
func (c *Client) GetOptOutBlocklist(ctx context.Context, prefixes bool) (*OptOutBlocklist, error) {
	q := url.Values{}
	if prefixes {
		q.Set("prefixes", "true")
	}
	var out OptOutBlocklist
	return &out, c.getJSON(ctx, "/api/opt-outs/blocklist", q, &out)
}

// RefreshOptOuts calls refreshOptOuts and returns its optOutRefresh job (an active one is returned as it
// is). full re-resolves every domain and AS number; otherwise only the opt-outs not resolved yet.
func (c *Client) RefreshOptOuts(ctx context.Context, full bool) (*JobRef, error) {
	body := struct {
		Full bool `json:"full"`
	}{Full: full}
	var out struct {
		Job JobRef `json:"job"`
	}
	err := c.postJSON(ctx, "/api/opt-outs/refresh", nil, body, &out, 0)
	return &out.Job, err
}

// optOutImportTimeout bounds one importOptOuts call: up to OptOutImportMaxEntries entries are checked and
// written in one request.
const optOutImportTimeout = 5 * time.Minute

// ExportOptOuts calls exportOptOuts and returns the download: the JSON export file (OptOutExportJSON, the
// default for an empty format) or one canonical value per line (OptOutExportText). The caller closes it.
func (c *Client) ExportOptOuts(ctx context.Context, format string) (io.ReadCloser, error) {
	q := url.Values{}
	setIf(q, "format", format)
	accept := "application/json"
	if format == OptOutExportText {
		accept = "text/plain"
	}
	return c.openStream(ctx, "/api/opt-outs/export", q, accept)
}

// ImportOptOuts calls importOptOuts. A refused entry answers 400 validationFailed with
// OptOutImportIssueDetails (nothing is written); broad new coverage without body.Confirm answers 422
// confirmationRequired with OptOutConfirmationDetails.
func (c *Client) ImportOptOuts(ctx context.Context, body ImportOptOuts) (*OptOutImportResult, error) {
	var out OptOutImportResult
	return &out, c.userCall(ctx, http.MethodPost, "/api/opt-outs/import", nil, body, &out, optOutImportTimeout)
}

// ── opt-out requests ─────────────────────────────────────────────────────────

// ListOptOutRequests calls listOptOutRequests: the opt-out requests, newest first.
func (c *Client) ListOptOutRequests(ctx context.Context, query ListOptOutRequestsQuery) (*Page[OptOutRequest], error) {
	q := pageValues(query.PageQuery)
	setIf(q, "state", query.State)
	setIf(q, "q", query.Q)
	setIf(q, "clientBlock", query.ClientBlock)
	var out Page[OptOutRequest]
	return &out, c.getJSON(ctx, "/api/opt-out-requests", q, &out)
}

// GetOptOutRequest calls getOptOutRequest.
func (c *Client) GetOptOutRequest(ctx context.Context, optOutRequestID string) (*OptOutRequest, error) {
	var out OptOutRequest
	return &out, c.getJSON(ctx, optOutRequestPath(optOutRequestID), nil, &out)
}

// ApproveOptOutRequest calls approveOptOutRequest: the selected targets become opt-outs and the request
// is approved. A decided request answers 409 invalidState; a broad selection without body.Confirm answers
// 422 confirmationRequired with OptOutConfirmationDetails.
func (c *Client) ApproveOptOutRequest(ctx context.Context, optOutRequestID string, body ApproveOptOutRequest) (*OptOutRequest, error) {
	var out OptOutRequest
	return &out, c.postJSON(ctx, optOutRequestPath(optOutRequestID)+"/approve", nil, body, &out, 0)
}

// RejectOptOutRequest calls rejectOptOutRequest.
func (c *Client) RejectOptOutRequest(ctx context.Context, optOutRequestID string, body RejectOptOutRequest) (*OptOutRequest, error) {
	var out OptOutRequest
	return &out, c.postJSON(ctx, optOutRequestPath(optOutRequestID)+"/reject", nil, body, &out, 0)
}

// DeleteOptOutRequest calls deleteOptOutRequest (in any state; the opt-outs it created stay).
func (c *Client) DeleteOptOutRequest(ctx context.Context, optOutRequestID string) error {
	return c.userCall(ctx, http.MethodDelete, optOutRequestPath(optOutRequestID), nil, nil, nil, 0)
}

// DeleteOptOutRequests calls deleteOptOutRequests: it deletes every pending request of one client block
// (a canonical IPv4 /24 or IPv6 /48) and returns how many.
func (c *Client) DeleteOptOutRequests(ctx context.Context, clientBlock string) (int, error) {
	q := url.Values{"state": {OptOutRequestPending}, "clientBlock": {clientBlock}}
	var out struct {
		Deleted int `json:"deleted"`
	}
	err := c.userCall(ctx, http.MethodDelete, "/api/opt-out-requests", q, nil, &out, 0)
	return out.Deleted, err
}
