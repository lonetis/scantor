package api

import "encoding/json"

// Scan states (docs/data-model.md §6.1).
const (
	ScanCreating  = "creating"
	ScanRunning   = "running"
	ScanPaused    = "paused"
	ScanCompleted = "completed"
	ScanFailed    = "failed"
	ScanCancelled = "cancelled"
	ScanDeleting  = "deleting"
	ScanDeleted   = "deleted"
)

// NamedRef is an {id, name} reference.
type NamedRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ScanRevision is the revision a scan pins.
type ScanRevision struct {
	ID         string   `json:"id"`
	Number     int      `json:"number"`
	Ref        string   `json:"ref"`
	Language   string   `json:"language,omitempty"`
	Repository string   `json:"repository,omitempty"`
	Digest     string   `json:"digest,omitempty"`
	Platform   Platform `json:"platform"`
	Privileged bool     `json:"privileged"`
	Schedule   Schedule `json:"schedule"`
}

// Resolution is a recorded template resolution (docs/data-model.md §4.5.2).
type Resolution struct {
	Template      string          `json:"template"`
	ScanConfig    json.RawMessage `json:"scanConfig"`
	Provenance    json.RawMessage `json:"provenance"`
	ExpectedTotal *int64          `json:"expectedTotal"`
	At            Time            `json:"at"`
}

// Scheduling is the scheduling state of a scan.
type Scheduling struct {
	State        string                `json:"state"`
	Confirmed    int64                 `json:"confirmed"`
	TailHash     *string               `json:"tailHash"`
	Epoch        int                   `json:"epoch"`
	Restarts     int                   `json:"restarts"`
	Resolved     map[string]Resolution `json:"resolved"`
	Error        *ScantorError         `json:"error"`
	StartedAt    *Time                 `json:"startedAt"`
	CheckpointAt *Time                 `json:"checkpointAt"`
	DoneAt       *Time                 `json:"doneAt"`
}

// ScanStats are the analysis counts of a scan.
type ScanStats struct {
	Pending       int64   `json:"pending"`
	Retrying      int64   `json:"retrying"`
	Succeeded     int64   `json:"succeeded"`
	Failed        int64   `json:"failed"`
	Lost          int64   `json:"lost"`
	Cancelled     int64   `json:"cancelled"`
	ExpectedTotal *int64  `json:"expectedTotal"`
	RatePerMin    float64 `json:"ratePerMin"`
	RecountedAt   *Time   `json:"recountedAt"`
}

// ScanProgress is the derived progress of a scan.
type ScanProgress struct {
	Scheduled  int64    `json:"scheduled"`
	Terminal   int64    `json:"terminal"`
	Total      *int64   `json:"total"`
	Percent    *float64 `json:"percent"`
	ETASeconds *int64   `json:"etaSeconds"`
}

// ScanWorkers summarises a scan's workers.
type ScanWorkers struct {
	Desired int            `json:"desired"`
	Active  int            `json:"active"`
	Pending int            `json:"pending"`
	ByState map[string]int `json:"byState"`
}

// Breaker is the last circuit-breaker trip of a scan.
type Breaker struct {
	TrippedAt Time    `json:"trippedAt"`
	Ratio     float64 `json:"ratio"`
	Attempts  int64   `json:"attempts"`
	WindowMs  int64   `json:"windowMs"`
}

// ScanNodeAllocation is one node of a scan's node allocations (docs/api.md §2, docs/nodes.md §12.9):
// Workers is the node allocation (at least that many of the scan's runners are kept on the node),
// MaxWorkers the scan node limit (never more of the scan's runners on the node; 0 = none). NodeName is nil
// for a node that no longer exists.
type ScanNodeAllocation struct {
	NodeID     string  `json:"nodeId"`
	NodeName   *string `json:"nodeName"`
	Workers    *int    `json:"workers"`
	MaxWorkers *int    `json:"maxWorkers"`
}

// Scan is the API representation of a scan (docs/api.md §2). UserID is the user who started it; the
// space fields say where the scan lives (it may differ from the space of its task).
type Scan struct {
	ID     string `json:"id"`
	UserID string `json:"userId"`
	SpaceFields
	Name        string          `json:"name,omitempty"`
	Task        NamedRef        `json:"task"`
	Revision    ScanRevision    `json:"revision"`
	State       string          `json:"state"`
	StateReason *StateReason    `json:"stateReason"`
	TaskConfig  json.RawMessage `json:"taskConfig"`
	ScanConfig  json.RawMessage `json:"scanConfig"`
	SecretPaths SecretPaths     `json:"secretPaths"`
	UploadIDs   []string        `json:"uploadIds"`
	Settings    ScanSettings    `json:"settings"`
	// NodeAllocations are sorted by node id; an orchestrator before node allocations sends none.
	NodeAllocations []ScanNodeAllocation `json:"nodeAllocations"`
	Round           int                  `json:"round"`
	Scheduling      Scheduling           `json:"scheduling"`
	Stats           ScanStats            `json:"stats"`
	Progress        ScanProgress         `json:"progress"`
	Workers         ScanWorkers          `json:"workers"`
	Conditions      []Condition          `json:"conditions"`
	Breaker         *Breaker             `json:"breaker"`
	ClonedFrom      *string              `json:"clonedFrom"`
	CreatedAt       Time                 `json:"createdAt"`
	UpdatedAt       Time                 `json:"updatedAt"`
	StartedAt       *Time                `json:"startedAt"`
	PausedAt        *Time                `json:"pausedAt"`
	CompletedAt     *Time                `json:"completedAt"`
	DeletedAt       *Time                `json:"deletedAt"`
}

// Settled reports whether the scan left creating and running (the settle condition of getScan?wait).
func (s Scan) Settled() bool { return s.State != ScanCreating && s.State != ScanRunning }

// ScanSummarySettings are the settings shown in scan lists.
type ScanSummarySettings struct {
	Workers   int `json:"workers"`
	Processes int `json:"processes"`
}

// ScanSummary is the list representation of a scan.
type ScanSummary struct {
	ID     string `json:"id"`
	UserID string `json:"userId"`
	SpaceFields
	Name            string              `json:"name,omitempty"`
	Task            NamedRef            `json:"task"`
	Revision        ScanRevisionRef     `json:"revision"`
	State           string              `json:"state"`
	StateReason     *StateReason        `json:"stateReason"`
	Settings        ScanSummarySettings `json:"settings"`
	Progress        ScanProgress        `json:"progress"`
	Stats           ScanStats           `json:"stats"`
	ConditionsCount int                 `json:"conditionsCount"`
	CreatedAt       Time                `json:"createdAt"`
	CompletedAt     *Time               `json:"completedAt"`
}

// ScanRevisionRef is the short revision reference of a scan summary.
type ScanRevisionRef struct {
	ID     string `json:"id"`
	Number int    `json:"number"`
	Ref    string `json:"ref"`
}

// SettingsPatch is a partial ScanSettings without privileged (StartScan.settings). It is partial at every
// level: a field left out, also inside backoff, resources and nodeSelector, keeps the revision's default,
// so nothing the caller did not give is ever sent as a zero value or null.
type SettingsPatch struct {
	Workers               *int               `json:"workers,omitempty"`
	Processes             *int               `json:"processes,omitempty"`
	TimeoutMs             *int64             `json:"timeoutMs,omitempty"`
	MaxAttempts           *int               `json:"maxAttempts,omitempty"`
	Backoff               *BackoffPatch      `json:"backoff,omitempty"`
	Resources             *ResourcesPatch    `json:"resources,omitempty"`
	MaxAnalysesPerProcess *int               `json:"maxAnalysesPerProcess,omitempty"`
	NodeSelector          *NodeSelectorPatch `json:"nodeSelector,omitempty"`
}

// BackoffPatch is a partial Backoff.
type BackoffPatch struct {
	InitialMs *int64   `json:"initialMs,omitempty"`
	Factor    *float64 `json:"factor,omitempty"`
	MaxMs     *int64   `json:"maxMs,omitempty"`
	Jitter    *bool    `json:"jitter,omitempty"`
}

// ResourcesPatch is a partial Resources.
type ResourcesPatch struct {
	CPUs      *float64 `json:"cpus,omitempty"`
	MemoryMiB *int64   `json:"memoryMiB,omitempty"`
}

// NodeSelectorPatch is a partial NodeSelector. Labels left out are omitted; an explicit {} is sent as is.
type NodeSelectorPatch struct {
	Pool   *string           `json:"pool,omitempty"`
	Labels map[string]string `json:"labels,omitzero"`
}

// NodeAllocationPatch is one node of StartScan.NodeAllocations and UpdateScanNodeAllocations.Nodes: the
// node allocation (Workers) and the scan node limit (MaxWorkers) of the scan on the node. A nil value is
// omitted, which keeps the stored value (updateScanNodeAllocations) or means none (startScan);
// ClearWorkers and ClearMaxWorkers send null, which removes the value.
type NodeAllocationPatch struct {
	NodeID          string `json:"nodeId"`
	Workers         *int   `json:"-"`
	ClearWorkers    bool   `json:"-"`
	MaxWorkers      *int   `json:"-"`
	ClearMaxWorkers bool   `json:"-"`
}

// MarshalJSON encodes workers and maxWorkers as a number, as null (Clear…) or omits them.
func (p NodeAllocationPatch) MarshalJSON() ([]byte, error) {
	out := struct {
		NodeID     string `json:"nodeId"`
		Workers    any    `json:"workers,omitempty"`
		MaxWorkers any    `json:"maxWorkers,omitempty"`
	}{NodeID: p.NodeID}
	switch {
	case p.ClearWorkers:
		out.Workers = nullValue{}
	case p.Workers != nil:
		out.Workers = *p.Workers
	}
	switch {
	case p.ClearMaxWorkers:
		out.MaxWorkers = nullValue{}
	case p.MaxWorkers != nil:
		out.MaxWorkers = *p.MaxWorkers
	}
	return marshalNoEscape(out)
}

// UpdateScanNodeAllocations is the body of updateScanNodeAllocations (admin): Nodes are merged per node
// into the scan's node allocations, or replace them with Replace (an empty, non-nil Nodes then clears
// them); Workers sets the scan's workers in the same write.
type UpdateScanNodeAllocations struct {
	Nodes   []NodeAllocationPatch `json:"nodes,omitzero"`
	Workers *int                  `json:"workers,omitempty"`
	Replace bool                  `json:"replace,omitempty"`
}

// StartScan is the body of startScan. The scan lands in the space of the revision's task unless Group (a
// group id or name) or Personal (the caller's personal space, sent as `"group": null`) says otherwise;
// Personal wins over Group. NodeAllocations are for admins only.
type StartScan struct {
	Revision        string                `json:"revision"`
	Name            string                `json:"name,omitempty"`
	TaskConfig      json.RawMessage       `json:"taskConfig,omitempty"`
	ScanConfig      json.RawMessage       `json:"scanConfig,omitempty"`
	Settings        *SettingsPatch        `json:"settings,omitempty"`
	NodeAllocations []NodeAllocationPatch `json:"nodeAllocations,omitempty"`
	Confirm         bool                  `json:"confirm,omitempty"`
	Group           string                `json:"-"`
	Personal        bool                  `json:"-"`
}

// MarshalJSON writes the three-state group: omitted, a group id or name, or null (Personal).
func (s StartScan) MarshalJSON() ([]byte, error) {
	type plain StartScan
	out := struct {
		plain
		Group any `json:"group,omitempty"`
	}{plain: plain(s)}
	switch {
	case s.Personal:
		out.Group = nullValue{}
	case s.Group != "":
		out.Group = s.Group
	}
	return marshalNoEscape(out)
}

// ListScansQuery holds the parameters of listScans. Task is a task id, name or qualified name; the space
// selector keeps one space (Group, UserID) or the caller's own spaces (Mine).
type ListScansQuery struct {
	PageQuery
	SpaceSelector
	States []string
	Task   string
	// Q filters by a case-insensitive substring of the scan name (≤ 64 characters).
	Q string
}

// ScaleScan is the body of scaleScan; at least one field is required.
type ScaleScan struct {
	Workers   *int `json:"workers,omitempty"`
	Processes *int `json:"processes,omitempty"`
}

// RestartSettings are the overrides of restartScan.
type RestartSettings struct {
	Workers   *int `json:"workers,omitempty"`
	Processes *int `json:"processes,omitempty"`
}

// RestartScan is the body of restartScan.
type RestartScan struct {
	Name     string           `json:"name,omitempty"`
	Settings *RestartSettings `json:"settings,omitempty"`
}

// ScanJob is the response of retryFailedAnalyses and deleteScan.
type ScanJob struct {
	Scan Scan   `json:"scan"`
	Job  JobRef `json:"job"`
}

// InflightAnalysis is one item of listInflightAnalyses.
type InflightAnalysis struct {
	AnalysisID string          `json:"analysisId"`
	Seq        int64           `json:"seq"`
	Round      int             `json:"round"`
	Attempt    int             `json:"attempt"`
	StartedAt  Time            `json:"startedAt"`
	WorkerID   string          `json:"workerId"`
	NodeID     string          `json:"nodeId"`
	Progress   json.RawMessage `json:"progress"`
}

// InflightList is the response of listInflightAnalyses.
type InflightList struct {
	Items     []InflightAnalysis `json:"items"`
	UpdatedAt *Time              `json:"updatedAt"`
}

// WorkerSpec is the desired container spec of a worker.
type WorkerSpec struct {
	Repository string    `json:"repository"`
	Digest     string    `json:"digest"`
	Resources  Resources `json:"resources"`
	Privileged bool      `json:"privileged"`
	DinDMode   *string   `json:"dindMode"`
}

// WorkerProcesses are the process counts of a worker.
type WorkerProcesses struct {
	Desired  int `json:"desired"`
	Assigned int `json:"assigned"`
	Applied  int `json:"applied"`
	Running  int `json:"running"`
}

// WorkerExit is the last exit of a worker container.
type WorkerExit struct {
	ExitCode  int    `json:"exitCode"`
	OOMKilled bool   `json:"oomKilled"`
	At        Time   `json:"at"`
	LogTail   string `json:"logTail,omitempty"`
}

// WorkerContainer is the container state of a worker.
type WorkerContainer struct {
	ID            string      `json:"id"`
	Name          string      `json:"name"`
	StartedAt     *Time       `json:"startedAt"`
	Restarts      int         `json:"restarts"`
	LastExit      *WorkerExit `json:"lastExit"`
	NextRestartAt *Time       `json:"nextRestartAt"`
}

// WorkerRuntime is the runtime state of a worker.
type WorkerRuntime struct {
	Version         string        `json:"version"`
	ProtocolVersion int           `json:"protocolVersion"`
	BootstrappedAt  *Time         `json:"bootstrappedAt"`
	LastSeenAt      *Time         `json:"lastSeenAt"`
	LastError       *ScantorError `json:"lastError"`
}

// WorkerLogTail is the last on-demand log tail of a worker.
type WorkerLogTail struct {
	RequestID   string `json:"requestId"`
	RequestedAt *Time  `json:"requestedAt"`
	TailBytes   int    `json:"tailBytes"`
	Text        string `json:"text"`
	CollectedAt *Time  `json:"collectedAt"`
	Truncated   bool   `json:"truncated"`
}

// Worker is the API representation of a worker (docs/api.md §2).
type Worker struct {
	ID          string           `json:"id"`
	UserID      string           `json:"userId"`
	ScanID      string           `json:"scanId"`
	Role        string           `json:"role"`
	NodeID      *string          `json:"nodeId"`
	Epoch       int              `json:"epoch"`
	State       string           `json:"state"`
	StateReason *StateReason     `json:"stateReason"`
	Spec        WorkerSpec       `json:"spec"`
	Processes   WorkerProcesses  `json:"processes"`
	Container   *WorkerContainer `json:"container"`
	Runtime     *WorkerRuntime   `json:"runtime"`
	Logs        *WorkerLogTail   `json:"logs"`
	Node        *NamedRef        `json:"node"`
	Scan        *NamedRef        `json:"scan"`
	CreatedAt   Time             `json:"createdAt"`
	AssignedAt  *Time            `json:"assignedAt"`
	StartedAt   *Time            `json:"startedAt"`
	StoppedAt   *Time            `json:"stoppedAt"`
	UpdatedAt   Time             `json:"updatedAt"`
}

// WorkerLogs is the response of getWorkerLogs.
type WorkerLogs struct {
	Text        string `json:"text"`
	CollectedAt *Time  `json:"collectedAt"`
	RequestedAt *Time  `json:"requestedAt"`
	Pending     bool   `json:"pending"`
	Truncated   bool   `json:"truncated"`
}

// Analysis statuses (docs/data-model.md §6.3).
const (
	AnalysisPending   = "pending"
	AnalysisRetrying  = "retrying"
	AnalysisSucceeded = "succeeded"
	AnalysisFailed    = "failed"
	AnalysisLost      = "lost"
	AnalysisCancelled = "cancelled"
)

// Analysis is the API representation of an analysis (docs/api.md §2).
type Analysis struct {
	ID          string          `json:"id"`
	ScanID      string          `json:"scanId"`
	UserID      string          `json:"userId"`
	Seq         int64           `json:"seq"`
	Round       int             `json:"round"`
	Status      string          `json:"status"`
	Attempt     int             `json:"attempt"`
	Config      json.RawMessage `json:"config,omitempty"`
	Result      json.RawMessage `json:"result,omitempty"`
	Error       *ScantorError   `json:"error,omitempty"`
	Attempts    []Attempt       `json:"attempts"`
	Files       []FileRef       `json:"files"`
	LogTail     string          `json:"logTail,omitempty"`
	Timings     *Timings        `json:"timings,omitempty"`
	WorkerID    string          `json:"workerId,omitempty"`
	NodeID      string          `json:"nodeId,omitempty"`
	ExecutionID string          `json:"executionId,omitempty"`
	CreatedAt   Time            `json:"createdAt"`
	UpdatedAt   Time            `json:"updatedAt"`
}

// ListAnalysesQuery holds the parameters of listAnalyses.
type ListAnalysesQuery struct {
	Statuses []string
	AfterSeq *int64
	Limit    int
	Fields   []string
}

// QueryAnalyses is the body of queryAnalyses.
type QueryAnalyses struct {
	Filter     json.RawMessage `json:"filter"`
	Projection json.RawMessage `json:"projection,omitempty"`
	Sort       json.RawMessage `json:"sort,omitempty"`
	Limit      int             `json:"limit,omitempty"`
	AfterSeq   *int64          `json:"afterSeq,omitempty"`
}

// QueryResult is the response of queryAnalyses.
type QueryResult struct {
	Items      []json.RawMessage `json:"items"`
	NextCursor *string           `json:"nextCursor"`
}

// AggregateAnalyses is the body of aggregateAnalyses.
type AggregateAnalyses struct {
	Pipeline []json.RawMessage `json:"pipeline"`
	Limit    int               `json:"limit,omitempty"`
}

// AggregateResult is the response of aggregateAnalyses.
type AggregateResult struct {
	Items     []json.RawMessage `json:"items"`
	Truncated bool              `json:"truncated"`
}

// Export formats: jsonl and csv render one file (exportScanInline or a background export); parquet is a
// background export only (docs/api.md §4.15).
const (
	ExportJSONL   = "jsonl"
	ExportCSV     = "csv"
	ExportParquet = "parquet"
)

// Export states.
const (
	ExportQueued  = "queued"
	ExportRunning = "running"
	ExportReady   = "ready"
	ExportFailed  = "failed"
)

// Export is the API representation of a background export; it lives in the space of its scan. A jsonl or
// csv export carries Download when ready; a parquet export carries Parquet instead and never a download
// or an export link (those come only from getExportLinks).
type Export struct {
	ID     string `json:"id"`
	UserID string `json:"userId"`
	SpaceFields
	ScanID   string          `json:"scanId"`
	Format   string          `json:"format"`
	Filter   json.RawMessage `json:"filter"`
	Fields   []string        `json:"fields"`
	AfterSeq *int64          `json:"afterSeq"`
	State    string          `json:"state"`
	Bytes    int64           `json:"bytes"`
	Rows     int64           `json:"rows"`
	Error    *CodeMessage    `json:"error"`
	JobID    string          `json:"jobId"`
	Download *DownloadURL    `json:"download,omitempty"`
	// Parquet is the summary of a parquet export (format parquet only).
	Parquet    *ExportParquetSummary `json:"parquet,omitempty"`
	CreatedAt  Time                  `json:"createdAt"`
	FinishedAt *Time                 `json:"finishedAt"`
	UpdatedAt  Time                  `json:"updatedAt"`
	ExpiresAt  Time                  `json:"expiresAt"`
}

// Settled reports whether the export reached ready or failed.
func (e Export) Settled() bool { return e.State == ExportReady || e.State == ExportFailed }

// ExportParquetSummary is the summary of a parquet export (docs/api.md §2). It holds no link and no
// task-derived text.
type ExportParquetSummary struct {
	// Parts is the number of parts committed so far.
	Parts int `json:"parts"`
	// UntilSeq is the scan's highest seq at the export's first start: nil before it, -1 when the scan had
	// no analyses.
	UntilSeq *int64 `json:"untilSeq"`
	// Progress counts the seqs covered (running and ready); nil before the first start.
	Progress *ExportProgress     `json:"progress"`
	Tables   ExportParquetTables `json:"tables"`
	// Files are the scan's files of the selected analyses; they are linked, never copied.
	Files ExportParquetFiles `json:"files"`
	// Lists are the download lists.
	Lists ExportBytes `json:"lists"`
	// SchemaSource is "revision" or "none" (the revision was gone); nil before the first start.
	SchemaSource *string            `json:"schemaSource"`
	Columns      *ExportColumnModes `json:"columns"`
	// Complete reports whether the export holds every analysis of a terminal scan; nil until ready.
	Complete *bool `json:"complete"`
	// Manifest is the export manifest of a ready export: its hash and a presigned download.
	Manifest *ExportManifestDownload `json:"manifest"`
}

// ExportProgress is the progress of a parquet export in seqs.
type ExportProgress struct {
	Done  int64 `json:"done"`
	Total int64 `json:"total"`
}

// ExportParquetTables are the sizes of both export tables of a parquet export.
type ExportParquetTables struct {
	Analyses ExportTableSize `json:"analyses"`
	Files    ExportTableSize `json:"files"`
}

// ExportTableSize is the size of one export table across its parts.
type ExportTableSize struct {
	Rows  int64 `json:"rows"`
	Bytes int64 `json:"bytes"`
}

// ExportParquetFiles counts the scan's files of a parquet export: Bytes are those of all Count files,
// ListedBytes those of the Listed files (in the download lists); Unlisted ones are only in the files table.
type ExportParquetFiles struct {
	Count       int64 `json:"count"`
	Bytes       int64 `json:"bytes"`
	Listed      int64 `json:"listed"`
	ListedBytes int64 `json:"listedBytes"`
	Unlisted    int64 `json:"unlisted"`
}

// ExportBytes is a byte count.
type ExportBytes struct {
	Bytes int64 `json:"bytes"`
}

// ExportColumnModes say how the config and result columns of a parquet export are typed: "typed" (from
// the revision's schemas, with an overflow column) or "json".
type ExportColumnModes struct {
	Config string `json:"config"`
	Result string `json:"result"`
}

// ExportManifestDownload is the export manifest of a ready parquet export: its size and SHA-256 and a
// presigned download (attachment, 10 minutes).
type ExportManifestDownload struct {
	Bytes    int64       `json:"bytes"`
	SHA256   string      `json:"sha256"`
	Download DownloadURL `json:"download"`
}

// ExportObjectRef is one object of a parquet export by its path below the export.
type ExportObjectRef struct {
	Path   string `json:"path"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

// ExportLinks is the response of getExportLinks: the caller's export link of a ready parquet export
// (docs/api.md §2, §9). Base and every command but CLI are a secret bound to the caller: anyone holding
// them can download the export and every file it lists until it expires, its links are revoked or the
// caller loses access to its scan. Never print or log them where the user did not ask for them.
type ExportLinks struct {
	ExportID string `json:"exportId"`
	// Base is the export link `<public URL>/dl/<exportId>/sdl_…/`.
	Base string `json:"base"`
	// Index and IndexAria2 are Base + "o/index.txt" and Base + "o/index.aria2".
	Index      string          `json:"index"`
	IndexAria2 string          `json:"indexAria2"`
	Manifest   ExportObjectRef `json:"manifest"`
	// Sums is SHA256SUMS, the trust anchor of every other object of the export.
	Sums      ExportObjectRef `json:"sums"`
	ExpiresAt Time            `json:"expiresAt"`
	// CutDirs is wget's --cut-dirs for `dl/<exportId>/<token>/<seal>`.
	CutDirs int `json:"cutDirs"`
	// Directory is the local directory of the commands, `scantor-export-<first 8 of exportId>`.
	Directory string `json:"directory"`
	// FilesOrigin is the origin of SCANTOR_S3_PUBLIC_URL, where every link redirects to.
	FilesOrigin string             `json:"filesOrigin"`
	Parts       int                `json:"parts"`
	Files       ExportLinkFiles    `json:"files"`
	Commands    ExportLinkCommands `json:"commands"`
}

// ExportLinkFiles are the listed files of a parquet export: their number and total size.
type ExportLinkFiles struct {
	Listed int64 `json:"listed"`
	Bytes  int64 `json:"bytes"`
}

// ExportLinkCommands are the copyable shell commands of ExportLinks; all but CLI embed the link.
type ExportLinkCommands struct {
	WgetTables   string `json:"wgetTables"`
	Wget         string `json:"wget"`
	Aria2c       string `json:"aria2c"`
	CLI          string `json:"cli"`
	Verify       string `json:"verify"`
	VerifyTables string `json:"verifyTables"`
	DuckDB       string `json:"duckdb"`
}

// ExportScan is the body of exportScan.
type ExportScan struct {
	Format   string          `json:"format"`
	Filter   json.RawMessage `json:"filter,omitempty"`
	Fields   []string        `json:"fields,omitempty"`
	AfterSeq *int64          `json:"afterSeq,omitempty"`
}

// ExportInlineQuery holds the parameters of exportScanInline.
type ExportInlineQuery struct {
	Format   string
	Statuses []string
	Filter   json.RawMessage
	Fields   []string
	AfterSeq *int64
}
