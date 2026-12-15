package api

import "encoding/json"

// The disclaimer page and the opt-out list (docs/api.md, tags `disclaimer` and `opt-outs`; admins only). The
// disclaimer page is the public page of the master at SCANTOR_DISCLAIMER_URL; its opt-out form turns
// submissions of anonymous visitors into opt-out requests, which admins approve into opt-outs. Every
// approved opt-out is enforced on every node (a firewall table on the worker networks and DNS refusal).

// Disclaimer formats.
const (
	DisclaimerFormatMarkdown = "markdown"
	DisclaimerFormatHTML     = "html"
)

// Disclaimer is the response of getDisclaimer and updateDisclaimer. URL is SCANTOR_DISCLAIMER_URL (nil
// without one); Revision is 0 before the first save. Published is URL set, enabled and content non-empty;
// FormActive is published and the content holds {{optOutForm}}.
type Disclaimer struct {
	URL        *string `json:"url"`
	Enabled    bool    `json:"enabled"`
	Format     string  `json:"format"`
	Title      string  `json:"title"`
	Content    string  `json:"content"`
	Revision   int64   `json:"revision"`
	Published  bool    `json:"published"`
	FormActive bool    `json:"formActive"`
	UpdatedAt  *Time   `json:"updatedAt"`
	UpdatedBy  *string `json:"updatedBy"`
}

// UpdateDisclaimer is the body of updateDisclaimer: a merge of the given fields (at least one of Enabled,
// Format, Title and Content). Revision is the revision the change is based on; a different current
// revision answers 409 invalidState with details {revision}.
type UpdateDisclaimer struct {
	Enabled  *bool   `json:"enabled,omitempty"`
	Format   *string `json:"format,omitempty"`
	Title    *string `json:"title,omitempty"`
	Content  *string `json:"content,omitempty"`
	Revision *int64  `json:"revision,omitempty"`
}

// Empty reports whether the update changes nothing (Revision alone changes nothing).
func (u UpdateDisclaimer) Empty() bool {
	return u.Enabled == nil && u.Format == nil && u.Title == nil && u.Content == nil
}

// PreviewDisclaimerRequest is the body of previewDisclaimer: the page to render without saving it.
type PreviewDisclaimerRequest struct {
	Format  string `json:"format"`
	Title   string `json:"title"`
	Content string `json:"content"`
}

// DisclaimerPreview is the response of previewDisclaimer: the complete HTML document.
type DisclaimerPreview struct {
	HTML string `json:"html"`
}

// Opt-out target kinds.
const (
	OptOutKindIP     = "ip"
	OptOutKindCIDR   = "cidr"
	OptOutKindDomain = "domain"
	OptOutKindASN    = "asn"
)

// Opt-out request states.
const (
	OptOutRequestPending  = "pending"
	OptOutRequestApproved = "approved"
	OptOutRequestRejected = "rejected"
)

// Resolution states of domain and asn opt-outs.
const (
	OptOutResolutionPending  = "pending"
	OptOutResolutionResolved = "resolved"
	OptOutResolutionFailed   = "failed"
)

// Opt-out enforcement modes (SCANTOR_OPT_OUT_ENFORCEMENT).
const (
	OptOutEnforcementStrict     = "strict"
	OptOutEnforcementBestEffort = "bestEffort"
)

// Compile exclusions of a domain or AS number (OptOutResolution.Excluded).
const (
	OptOutExcludedTooManyPrefixes  = "tooManyPrefixes"
	OptOutExcludedTooManyAddresses = "tooManyAddresses"
)

// OptOutResolution is what the opt-out refresh resolved for a domain (its addresses) or an AS number (its
// announced prefixes). Prefixes is set by getOptOut only; Error is why the last resolution failed, a fixed
// code (dnsFailed, asnTimeout, asnTooManyPrefixes, …), never upstream text; Excluded is the cap that left the
// entry out of the compiled blocklist (tooManyPrefixes or tooManyAddresses), nil while it is compiled.
type OptOutResolution struct {
	State       string   `json:"state"`
	At          *Time    `json:"at"`
	Addresses   []string `json:"addresses"`
	PrefixCount *int     `json:"prefixCount"`
	Prefixes    []string `json:"prefixes,omitempty"`
	// ChangedAt is the last time a refresh changed the kept addresses or prefixes.
	ChangedAt     *Time    `json:"changedAt"`
	IPv4Addresses *int64   `json:"ipv4Addresses"`
	CNAME         []string `json:"cname"`
	Error         *string  `json:"error"`
	Excluded      *string  `json:"excluded"`
}

// OptOut is the API representation of an entry of the opt-out list. BlockAddresses is always true except
// for a domain enforced by DNS refusal only; Resolution is nil for ip and cidr. OptOutRequestID is the
// request an approval created it from (it may no longer exist); OptOutRequestState is that request's state,
// nil without one or when it was deleted since.
type OptOut struct {
	ID                 string            `json:"id"`
	Kind               string            `json:"kind"`
	Value              string            `json:"value"`
	BlockAddresses     bool              `json:"blockAddresses"`
	Note               *string           `json:"note"`
	OptOutRequestID    *string           `json:"optOutRequestId"`
	OptOutRequestState *string           `json:"optOutRequestState"`
	CreatedAt          Time              `json:"createdAt"`
	CreatedBy          *string           `json:"createdBy"`
	UpdatedAt          Time              `json:"updatedAt"`
	UpdatedBy          *string           `json:"updatedBy"`
	Resolution         *OptOutResolution `json:"resolution"`
}

// CreateOptOut is the body of createOptOut. Target is sent as the admin wrote it (an IP address, a CIDR
// range, a domain or AS64500); the server parses and canonicalizes it. BlockAddresses applies to domains
// (nil = true). Confirm confirms a target that adds broad coverage (422 confirmationRequired otherwise).
type CreateOptOut struct {
	Target         string  `json:"target"`
	BlockAddresses *bool   `json:"blockAddresses,omitempty"`
	Note           *string `json:"note,omitempty"`
	Confirm        bool    `json:"confirm,omitempty"`
}

// UpdateOptOut is the body of updateOptOut; nil fields are left out. ClearNote sends `"note": null` and
// wins over Note. It has no confirm: turning BlockAddresses on adds at most a domain's 64 addresses.
type UpdateOptOut struct {
	BlockAddresses *bool
	Note           *string
	ClearNote      bool
}

// Empty reports whether the update changes nothing (updateOptOut needs at least one field).
func (u UpdateOptOut) Empty() bool {
	return u.BlockAddresses == nil && u.Note == nil && !u.ClearNote
}

// MarshalJSON writes only the given fields; ClearNote becomes `"note": null`.
func (u UpdateOptOut) MarshalJSON() ([]byte, error) {
	out := map[string]any{}
	if u.BlockAddresses != nil {
		out["blockAddresses"] = *u.BlockAddresses
	}
	switch {
	case u.ClearNote:
		out["note"] = nullValue{}
	case u.Note != nil:
		out["note"] = *u.Note
	}
	return marshalNoEscape(out)
}

// OptOutTargetPreview is what the preview job found for a target of a pending opt-out request. MasterHost
// names a host of this master the target covers (approving it is refused).
type OptOutTargetPreview struct {
	Addresses     []string `json:"addresses"`
	PrefixCount   *int     `json:"prefixCount"`
	IPv4Addresses *int64   `json:"ipv4Addresses"`
	CNAME         []string `json:"cname"`
	MasterHost    *string  `json:"masterHost"`
	Error         *string  `json:"error"`
	At            Time     `json:"at"`
}

// OptOutRequestTarget is one target of an opt-out request in canonical form; Preview is nil until the
// preview job looked at it.
type OptOutRequestTarget struct {
	Kind    string               `json:"kind"`
	Value   string               `json:"value"`
	Preview *OptOutTargetPreview `json:"preview"`
}

// OptOutSummary names an opt-out of an opt-out request (OptOutRequest.OptOuts).
type OptOutSummary struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Value string `json:"value"`
}

// OptOutRequest is the API representation of a submission of the opt-out form. Name, Email, Message,
// UserAgent and the target values are text of anonymous visitors. ClientNet and ClientBlock are the
// networks the submission limits key on (IPv4 /32 and /24, IPv6 /64 and /48); OptOuts are the opt-outs of
// OptOutIDs that still exist, in that order; ExpiresAt is derived from the decision time and the retention.
type OptOutRequest struct {
	ID          string                `json:"id"`
	State       string                `json:"state"`
	Targets     []OptOutRequestTarget `json:"targets"`
	Name        *string               `json:"name"`
	Email       *string               `json:"email"`
	Message     *string               `json:"message"`
	ClientIP    string                `json:"clientIp"`
	ClientNet   string                `json:"clientNet"`
	ClientBlock string                `json:"clientBlock"`
	UserAgent   *string               `json:"userAgent"`
	CreatedAt   Time                  `json:"createdAt"`
	UpdatedAt   Time                  `json:"updatedAt"`
	DecidedAt   *Time                 `json:"decidedAt"`
	DecidedBy   *string               `json:"decidedBy"`
	Note        *string               `json:"note"`
	OptOutIDs   []string              `json:"optOutIds"`
	OptOuts     []OptOutSummary       `json:"optOuts"`
	ExpiresAt   *Time                 `json:"expiresAt"`
}

// ApproveTarget selects one target of an opt-out request; BlockAddresses applies to domains (nil: true,
// or false when the preview found a CNAME chain that leaves the domain).
type ApproveTarget struct {
	Value          string `json:"value"`
	BlockAddresses *bool  `json:"blockAddresses,omitempty"`
}

// ApproveOptOutRequest is the body of approveOptOutRequest; no Targets approves every target with its
// default. Confirm confirms a selection that adds broad coverage (422 confirmationRequired otherwise).
type ApproveOptOutRequest struct {
	Targets []ApproveTarget `json:"targets,omitempty"`
	Note    *string         `json:"note,omitempty"`
	Confirm bool            `json:"confirm,omitempty"`
}

// RejectOptOutRequest is the body of rejectOptOutRequest.
type RejectOptOutRequest struct {
	Note *string `json:"note,omitempty"`
}

// OptOutConfirmationDetails is the details shape of a 422 confirmationRequired of createOptOut and
// approveOptOutRequest: the coverage the selection adds.
type OptOutConfirmationDetails struct {
	IPv4Addresses int64 `json:"ipv4Addresses"`
	IPv6Prefixes  int   `json:"ipv6Prefixes"`
	ASNs          int   `json:"asns"`
}

// OptOutCheckTarget is the checked target in canonical form.
type OptOutCheckTarget struct {
	Kind  string `json:"kind"`
	Value string `json:"value"`
}

// OptOutCheckMatch is an opt-out that covers (a part of) the checked target. Via is address, prefix,
// domainAddress, asnPrefix, domain or asn.
type OptOutCheckMatch struct {
	OptOutID string `json:"optOutId"`
	Kind     string `json:"kind"`
	Value    string `json:"value"`
	Via      string `json:"via"`
}

// OptOutCheck is the response of checkOptOut. Covered means: an ip lies in the blocklist, a cidr lies
// wholly in it, a domain is refused by DNS, an asn has an opt-out of its own.
type OptOutCheck struct {
	Target            OptOutCheckTarget  `json:"target"`
	Covered           bool               `json:"covered"`
	Matches           []OptOutCheckMatch `json:"matches"`
	BlocklistRevision int64              `json:"blocklistRevision"`
}

// OptOutBlocklistCounts counts the compiled blocklist; Excluded counts the domain and asn opt-outs the
// compile left out because of a cap (their resolution's Excluded says which).
type OptOutBlocklistCounts struct {
	OptOuts       int   `json:"optOuts"`
	V4            int   `json:"v4"`
	V6            int   `json:"v6"`
	Domains       int   `json:"domains"`
	IPv4Addresses int64 `json:"ipv4Addresses"`
	Excluded      int   `json:"excluded"`
}

// OptOutBlocklistError is why the last compile kept the previous blocklist.
type OptOutBlocklistError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	At      Time   `json:"at"`
}

// OptOutBlocklistNode is the enforcement state of one node. Enforcing is the node enforcing the required
// revision whatever the enforcement mode; Current is the node reporting the newest revision. OptOut is nil
// without a report (a daemon that has not learnt the list since it started, or one older than opt-out
// enforcement); DNSDomains is the number of opted-out names its node resolver refuses (nil without a resolver
// report).
type OptOutBlocklistNode struct {
	ID         string            `json:"id"`
	Name       string            `json:"name"`
	BuiltIn    bool              `json:"builtIn"`
	State      string            `json:"state"`
	Enforcing  bool              `json:"enforcing"`
	Current    bool              `json:"current"`
	OptOut     *NodeOptOutReport `json:"optOut"`
	DNSDomains *int64            `json:"dnsDomains"`
}

// OptOutBlocklistPrefixes are the compiled lists (getOptOutBlocklist with prefixes=true).
type OptOutBlocklistPrefixes struct {
	V4      []string `json:"v4"`
	V6      []string `json:"v6"`
	Domains []string `json:"domains"`
}

// OptOutBlocklist is the response of getOptOutBlocklist: the compiled blocklist, its enforcement mode
// and the enforcement state of every node that is not revoked. RequiredRevision is the revision nodes
// must enforce before placement uses them (nil while no address is opted out); Gating is true when
// placement and test runs wait for enforcing nodes (strict mode with a required revision);
// PendingRequests is the number of pending opt-out requests (one count, no list).
type OptOutBlocklist struct {
	Revision         int64                    `json:"revision"`
	RequiredRevision *int64                   `json:"requiredRevision"`
	SHA256           string                   `json:"sha256"`
	Enforcement      string                   `json:"enforcement"`
	Gating           bool                     `json:"gating"`
	Empty            bool                     `json:"empty"`
	Counts           OptOutBlocklistCounts    `json:"counts"`
	PendingRequests  int                      `json:"pendingRequests"`
	CompiledAt       *Time                    `json:"compiledAt"`
	RefreshedAt      *Time                    `json:"refreshedAt"`
	Error            *OptOutBlocklistError    `json:"error"`
	Refresh          *JobRef                  `json:"refresh"`
	Nodes            []OptOutBlocklistNode    `json:"nodes"`
	Prefixes         *OptOutBlocklistPrefixes `json:"prefixes,omitempty"`
}

// Formats of exportOptOuts.
const (
	OptOutExportJSON = "json"
	OptOutExportText = "text"
)

// OptOutExportFileFormat is the Format of an opt-out export file; OptOutExportFileVersion its Version.
const (
	OptOutExportFileFormat  = "scantor-opt-outs"
	OptOutExportFileVersion = 1
)

// Outcomes of one target of importOptOuts.
const (
	OptOutImportCreated   = "created"
	OptOutImportUpdated   = "updated"
	OptOutImportUnchanged = "unchanged"
)

// OptOutExportEntry is one opt-out of an export file: what an import needs, without ids, request links,
// admins or resolutions.
type OptOutExportEntry struct {
	Kind           string  `json:"kind"`
	Value          string  `json:"value"`
	BlockAddresses bool    `json:"blockAddresses"`
	Note           *string `json:"note"`
	CreatedAt      Time    `json:"createdAt"`
	UpdatedAt      Time    `json:"updatedAt"`
}

// OptOutExportFile is the JSON export of the opt-out list (exportOptOuts with format json), its opt-outs
// sorted by kind and value. importOptOuts takes its entries as they are.
type OptOutExportFile struct {
	Format     string              `json:"format"`
	Version    int                 `json:"version"`
	ExportedAt Time                `json:"exportedAt"`
	Count      int                 `json:"count"`
	OptOuts    []OptOutExportEntry `json:"optOuts"`
}

// ImportOptOutEntry is one entry of importOptOuts. Value is sent as written (the server parses and
// canonicalizes it); Kind, when set, must be the kind it parses to; BlockAddresses applies to domains
// (nil = true); a nil Note leaves the opt-out without one.
type ImportOptOutEntry struct {
	Value          string  `json:"value"`
	Kind           string  `json:"kind,omitempty"`
	BlockAddresses *bool   `json:"blockAddresses,omitempty"`
	Note           *string `json:"note,omitempty"`
}

// OptOutImportMaxEntries is the most entries one importOptOuts call takes (OPT_OUT_IMPORT_MAX_ENTRIES of
// the orchestrator, orchestrator/test/shared/opt-out-schemas.test.ts checks it); the opt-out list itself
// may hold more.
const OptOutImportMaxEntries = 10000

// ImportOptOuts is the body of importOptOuts: at most OptOutImportMaxEntries entries, validated as a
// whole. Confirm confirms broad new coverage (422 confirmationRequired otherwise).
type ImportOptOuts struct {
	OptOuts []ImportOptOutEntry `json:"optOuts"`
	Confirm bool                `json:"confirm,omitempty"`
}

// OptOutImportItem is one target of an import with its opt-out and what the import did to it.
type OptOutImportItem struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Value   string `json:"value"`
	Outcome string `json:"outcome"`
}

// OptOutImportResult is the response of importOptOuts: the counts of the outcomes and one item per target
// in the order of the entries (entries with the same target merged).
type OptOutImportResult struct {
	Created   int                `json:"created"`
	Updated   int                `json:"updated"`
	Unchanged int                `json:"unchanged"`
	Items     []OptOutImportItem `json:"items"`
}

// OptOutImportIssueDetails is the details shape of a 400 validationFailed of importOptOuts: at most 100
// issues and the number of all of them.
type OptOutImportIssueDetails struct {
	Issues     []Issue `json:"issues"`
	IssueCount int     `json:"issueCount"`
}

// ListOptOutsQuery holds the parameters of listOptOuts: Kind keeps one target kind, Q is a
// case-insensitive substring of the value or the note.
type ListOptOutsQuery struct {
	PageQuery
	Kind string
	Q    string
}

// ListOptOutRequestsQuery holds the parameters of listOptOutRequests: State keeps one state (empty: every
// state), Q is a case-insensitive substring of a target value, the name or the email, ClientBlock keeps
// the requests of one client block (a canonical IPv4 /24 or IPv6 /48).
type ListOptOutRequestsQuery struct {
	PageQuery
	State       string
	Q           string
	ClientBlock string
}

// Compile-time check that the custom encoder stays a json.Marshaler.
var _ json.Marshaler = UpdateOptOut{}
