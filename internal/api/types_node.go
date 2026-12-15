package api

import (
	"bytes"
	"encoding/json"
)

// Wire types of the node API (/api/node/*, docs/api.md §7). Every response carries serverTime (epoch
// milliseconds); the daemon keeps clockOffsetMs = serverTime + rtt/2 − localNow (see ClockOffset).

// Header names of the machine APIs.
const (
	HeaderVersion    = "X-Scantor-Version"
	HeaderInstanceID = "X-Scantor-Instance-Id"
	HeaderRequestID  = "X-Request-Id"
	HeaderWait       = "Scantor-Wait"
)

// Values of the Scantor-Wait response header.
const (
	WaitSettled = "settled"
	WaitTimeout = "timeout"
)

// NodeHelloInfo is the host information a daemon reports in hello.
type NodeHelloInfo struct {
	Hostname          string `json:"hostname"`
	OS                string `json:"os"`
	Arch              string `json:"arch"`
	Kernel            string `json:"kernel"`
	DockerVersion     string `json:"dockerVersion"`
	CPUs              int    `json:"cpus"`
	MemoryBytes       int64  `json:"memoryBytes"`
	DiskFreeBytes     int64  `json:"diskFreeBytes"`
	DinDMode          string `json:"dindMode"`
	MaxWorkers        int    `json:"maxWorkers"`
	EgressDenyApplied bool   `json:"egressDenyApplied"`
	// NetworkIsolated is false while containers on the node's network can reach each other
	// (SCANTOR_ALLOW_UNISOLATED_NETWORKS, docs/nodes.md §6.8).
	NetworkIsolated bool `json:"networkIsolated"`
	// Resolver is the state of the node resolver (docs/nodes.md §6.11); nil before the daemon knows it.
	Resolver *NodeResolverReport `json:"resolver,omitempty"`
	// OptOut is the state of the opt-out table (docs/nodes.md §9.4); nil before the first netpol pass.
	OptOut *NodeOptOutReport `json:"optOut,omitempty"`
}

// NodeContainer is a managed worker container found at daemon start (for adoption).
type NodeContainer struct {
	WorkerID    string `json:"workerId"`
	ContainerID string `json:"containerId"`
	State       string `json:"state"`
	SpecHash    string `json:"specHash"`
}

// NodeHelloRequest is the body of POST /api/node/hello. InstanceID is "<docker engine id>:<nonce>".
type NodeHelloRequest struct {
	InstanceID string          `json:"instanceId"`
	Version    string          `json:"version"`
	Info       NodeHelloInfo   `json:"info"`
	Containers []NodeContainer `json:"containers"`
	// DaemonConfig is the daemon configuration of this instance (docs/nodes.md §6.12).
	DaemonConfig *DaemonConfigReport `json:"daemonConfig,omitempty"`
}

// NodeIdentity is the node record as returned by hello.
type NodeIdentity struct {
	ID              string            `json:"id"`
	Name            string            `json:"name"`
	BuiltIn         bool              `json:"builtIn"`
	EndpointProfile string            `json:"endpointProfile"`
	Pool            string            `json:"pool"`
	Labels          map[string]string `json:"labels"`
}

// NodeRegistryConfig tells the daemon how to authenticate task image pulls.
type NodeRegistryConfig struct {
	Host     string `json:"host"`
	Username string `json:"username"`
}

// NodeConfig are the orchestrator-side settings delivered in hello.
type NodeConfig struct {
	StatusIntervalMs       int64              `json:"statusIntervalMs"`
	AssignmentsWaitSeconds int                `json:"assignmentsWaitSeconds"`
	OfflineAfterMs         int64              `json:"offlineAfterMs"`
	DrainGraceMs           int64              `json:"drainGraceMs"`
	Registry               NodeRegistryConfig `json:"registry"`
	MinFreeDiskBytes       int64              `json:"minFreeDiskBytes"`
	// EndpointHosts are the sorted unique host names of every URL the orchestrator gives the node's
	// workers (API, AMQP, S3, template data sources); the node resolver resolves them through the host
	// nameservers (docs/nodes.md §6.11).
	EndpointHosts []string `json:"endpointHosts,omitempty"`
}

// NodeHelloResponse is the response of POST /api/node/hello.
type NodeHelloResponse struct {
	ServerTime int64        `json:"serverTime"`
	Node       NodeIdentity `json:"node"`
	Config     NodeConfig   `json:"config"`
}

// AssignmentResources are the container limits of an assignment:
// memoryBytes = processes × memoryMiB × 1 MiB + 256 MiB, nanoCpus = processes × cpus × 10⁹.
type AssignmentResources struct {
	NanoCPUs    int64 `json:"nanoCpus"`
	MemoryBytes int64 `json:"memoryBytes"`
}

// Assignment is one entry of a node's desired worker set.
type Assignment struct {
	WorkerID   string              `json:"workerId"`
	ScanID     string              `json:"scanId"`
	UserID     string              `json:"userId"`
	Role       string              `json:"role"`
	SpecHash   string              `json:"specHash"`
	Image      string              `json:"image"`
	BaseImage  *string             `json:"baseImage"`
	Processes  int                 `json:"processes"`
	Resources  AssignmentResources `json:"resources"`
	Privileged bool                `json:"privileged"`
	DinDMode   *string             `json:"dindMode"`
	CapAdd     []string            `json:"capAdd"`
	Env        map[string]string   `json:"env"`
}

// LogRequest asks the daemon for a fresh log tail of a worker.
type LogRequest struct {
	RequestID string `json:"requestId"`
	WorkerID  string `json:"workerId"`
	TailBytes int    `json:"tailBytes"`
}

// NodeAssignments is the response of GET /api/node/assignments: always the complete desired set.
type NodeAssignments struct {
	ServerTime  int64        `json:"serverTime"`
	Rev         int64        `json:"rev"`
	Workers     []Assignment `json:"workers"`
	LogRequests []LogRequest `json:"logRequests"`
	// DaemonOverrides is the complete set of daemon overrides of this instance (rev 0 and no values when
	// there are none); nil from an orchestrator older than daemon overrides.
	DaemonOverrides *DaemonOverrides `json:"daemonOverrides,omitempty"`
	// OptOut is the blocklist descriptor (docs/api.md §7.2): null while the blocklist is empty, missing
	// from an orchestrator older than opt-outs.
	OptOut OptOutField `json:"optOut"`
}

// NodeOptOutDescriptor is the blocklist descriptor of an assignments response (docs/api.md §7.2).
type NodeOptOutDescriptor struct {
	Revision         int64  `json:"revision"`
	RequiredRevision *int64 `json:"requiredRevision"`
	SHA256           string `json:"sha256"`
	Enforcement      string `json:"enforcement"`
}

// OptOutField is the optOut key of an assignments response (R29): Present is false when the key is missing
// (an older orchestrator: keep the installed table), Value nil when it is null (the empty blocklist: remove
// it).
type OptOutField struct {
	Present bool
	Value   *NodeOptOutDescriptor
}

// UnmarshalJSON runs only when the key is present (encoding/json calls it also for a JSON null): Present =
// true, "null" → Value nil, else the decoded descriptor.
func (f *OptOutField) UnmarshalJSON(b []byte) error {
	f.Present = true
	f.Value = nil
	if bytes.Equal(bytes.TrimSpace(b), []byte("null")) {
		return nil
	}
	var v NodeOptOutDescriptor
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	f.Value = &v
	return nil
}

// MarshalJSON encodes Value (null when nil), so examples.json round-trips.
func (f OptOutField) MarshalJSON() ([]byte, error) {
	return json.Marshal(f.Value)
}

// NodeOptOutList is the response of GET /api/node/opt-out: the complete blocklist (docs/api.md §7.5).
// Prefixes are canonical CIDRs with a length, sorted by address; domains are sorted, lowercase and without
// a trailing dot.
type NodeOptOutList struct {
	ServerTime int64    `json:"serverTime"`
	Revision   int64    `json:"revision"`
	SHA256     string   `json:"sha256"`
	V4         []string `json:"v4"`
	V6         []string `json:"v6"`
	Domains    []string `json:"domains"`
}

// Opt-out table states and error codes (docs/nodes.md §9.4; a fixed vocabulary, never log text).
const (
	OptOutApplied  = "applied"
	OptOutFailed   = "failed"
	OptOutDisabled = "disabled"

	OptOutErrNoNft          = "noNft"
	OptOutErrNftFailed      = "nftFailed"
	OptOutErrBridgeNotFound = "bridgeNotFound"
	OptOutErrNoBridge       = "noBridge"
	OptOutErrInvalidInput   = "invalidInput"
	OptOutErrHelperFailed   = "helperFailed"
	OptOutErrSkipped        = "skipped"
	OptOutErrFetchFailed    = "fetchFailed"
	OptOutErrTooLarge       = "tooLarge"
)

// NodeOptOutReport is the opt-out part of a hello or status report (info.optOut). Revision is the revision
// the kernel table enforces (nil while unknown); Error next to state applied marks a newer list that could
// not be fetched (a stale list, R13).
type NodeOptOutReport struct {
	State    string  `json:"state"`
	Revision *int64  `json:"revision"`
	SHA256   *string `json:"sha256"`
	V4       int     `json:"v4"`
	V6       int     `json:"v6"`
	Domains  int     `json:"domains"`
	Error    *string `json:"error"`
	// Networks are the worker networks whose bridges the applied table matches, sorted; never nil ([]).
	Networks []string `json:"networks"`
	Since    Time     `json:"since"`
}

// DaemonOverrides are the daemon overrides an admin set for the running daemon instance
// (docs/nodes.md §6.12). Values is a JSON object with the overridable keys of DaemonConfigValues
// (schemas/daemon-overrides.json); the daemon decodes it key by key.
type DaemonOverrides struct {
	Rev    int64           `json:"rev"`
	Values json.RawMessage `json:"values"`
}

// Reported worker states of a node status (docs/api.md §7.3).
const (
	NodeWorkerPulling  = "pulling"
	NodeWorkerStarting = "starting"
	NodeWorkerRunning  = "running"
	NodeWorkerBackoff  = "backoff"
	NodeWorkerStopping = "stopping"
	NodeWorkerRemoved  = "removed"
	NodeWorkerError    = "error"
)

// Error codes of reported workers.
const (
	NodeWorkerImagePullFailed  = "imagePullFailed"
	NodeWorkerCreateFailed     = "createFailed"
	NodeWorkerPlatformMismatch = "platformMismatch"
)

// AppliedLimits are the limits a daemon applied to a worker container.
type AppliedLimits struct {
	Processes   int   `json:"processes"`
	NanoCPUs    int64 `json:"nanoCpus"`
	MemoryBytes int64 `json:"memoryBytes"`
}

// NodeWorkerExit is the last exit of a worker container (logTail ≤ 4 KiB).
type NodeWorkerExit struct {
	ExitCode  int    `json:"exitCode"`
	OOMKilled bool   `json:"oomKilled"`
	At        Time   `json:"at"`
	LogTail   string `json:"logTail"`
}

// NodeWorkerPull describes an image pull in progress.
type NodeWorkerPull struct {
	Image     string `json:"image"`
	StartedAt Time   `json:"startedAt"`
}

// NodeWorkerFailure describes why a worker could not be pulled or created.
type NodeWorkerFailure struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// NodeWorkerStatus is one worker entry of a status report.
type NodeWorkerStatus struct {
	WorkerID      string             `json:"workerId"`
	State         string             `json:"state"`
	ContainerID   string             `json:"containerId,omitempty"`
	StartedAt     *Time              `json:"startedAt,omitempty"`
	Restarts      *int               `json:"restarts,omitempty"`
	Applied       *AppliedLimits     `json:"applied,omitempty"`
	LastExit      *NodeWorkerExit    `json:"lastExit,omitempty"`
	NextRestartAt *Time              `json:"nextRestartAt,omitempty"`
	Pull          *NodeWorkerPull    `json:"pull,omitempty"`
	Error         *NodeWorkerFailure `json:"error,omitempty"`
}

// NodeStatusInfo is the host information repeated in every status report.
type NodeStatusInfo struct {
	Version           string `json:"version"`
	CPUs              int    `json:"cpus"`
	MemoryBytes       int64  `json:"memoryBytes"`
	DiskFreeBytes     int64  `json:"diskFreeBytes"`
	DinDMode          string `json:"dindMode"`
	MaxWorkers        int    `json:"maxWorkers"`
	EgressDenyApplied bool   `json:"egressDenyApplied"`
	// NetworkIsolated is false while containers on the node's network can reach each other
	// (SCANTOR_ALLOW_UNISOLATED_NETWORKS, docs/nodes.md §6.8).
	NetworkIsolated bool `json:"networkIsolated"`
	// Resolver is the state of the node resolver (docs/nodes.md §6.11); nil before the daemon knows it.
	Resolver *NodeResolverReport `json:"resolver,omitempty"`
	// OptOut is the state of the opt-out table (docs/nodes.md §9.4); nil before the first netpol pass.
	OptOut *NodeOptOutReport `json:"optOut,omitempty"`
}

// NodeStatusRequest is the body of POST /api/node/status: a complete snapshot of the node's workers.
type NodeStatusRequest struct {
	InstanceID    string             `json:"instanceId"`
	AppliedRev    int64              `json:"appliedRev"`
	ClockOffsetMs int64              `json:"clockOffsetMs"`
	Info          NodeStatusInfo     `json:"info"`
	Workers       []NodeWorkerStatus `json:"workers"`
	// DaemonConfig is the daemon configuration of this instance (docs/nodes.md §6.12).
	DaemonConfig *DaemonConfigReport `json:"daemonConfig,omitempty"`
	// Metrics are the node metrics of the host (docs/nodes.md §6.13); nil before the first sample.
	Metrics *NodeMetricsReport `json:"metrics,omitempty"`
	// WorkerMetrics is the usage of the workers with a running container, at most MaxWorkerMetrics entries
	// and MaxWorkerMetricsBytes of JSON, and only as many as keep the whole body within MaxNodeStatusBytes.
	WorkerMetrics []NodeWorkerMetrics `json:"workerMetrics,omitempty"`
}

// NodeStatusResponse is the response of POST /api/node/status; Rev > appliedRev means "poll
// assignments now".
type NodeStatusResponse struct {
	ServerTime   int64 `json:"serverTime"`
	Rev          int64 `json:"rev"`
	NextStatusMs int64 `json:"nextStatusMs"`
}

// WorkerLogsUpload is the body of POST /api/node/workers/{workerId}/logs.
type WorkerLogsUpload struct {
	RequestID   string `json:"requestId"`
	Text        string `json:"text"`
	Bytes       int    `json:"bytes"`
	Truncated   bool   `json:"truncated"`
	CollectedAt Time   `json:"collectedAt"`
}

// Node resolver states (docs/nodes.md §6.11).
const (
	ResolverStarting    = "starting"
	ResolverReady       = "ready"
	ResolverDegraded    = "degraded"
	ResolverUnreachable = "unreachable"
	ResolverFailed      = "failed"
	ResolverDisabled    = "disabled"
)

// Node resolver modes (SCANTOR_NODE_DNS_MODE).
const (
	ResolverModeRecursive = "recursive"
	ResolverModeIterative = "iterative"
	ResolverModeDisabled  = "disabled"
)

// Node resolver error codes (a fixed vocabulary: never log text, docs/nodes.md §6.11).
const (
	ResolverErrNoImage             = "noImage"
	ResolverErrNoNetwork           = "noNetwork"
	ResolverErrBindInUse           = "bindInUse"
	ResolverErrBindUnavailable     = "bindUnavailable"
	ResolverErrBindDenied          = "bindDenied"
	ResolverErrForeignResolver     = "foreignResolver"
	ResolverErrUpstreamUnreachable = "upstreamUnreachable"
	ResolverErrUnhealthy           = "unhealthy"
	ResolverErrCrashLoop           = "crashLoop"
	ResolverErrProbeFailed         = "probeFailed"
	ResolverErrCreateFailed        = "createFailed"
)

// NodeResolverStats are counters of the running node resolver (cumulative since it started).
type NodeResolverStats struct {
	Queries   int64   `json:"queries"`
	CacheHits int64   `json:"cacheHits"`
	Lookups   int64   `json:"lookups"`
	Failures  int64   `json:"failures"`
	Inflight  int64   `json:"inflight"`
	QPS       float64 `json:"qps"`
	// ConntrackUsed is nf_conntrack_count / nf_conntrack_max of the host (0 when unknown).
	ConntrackUsed float64 `json:"conntrackUsed"`
	// OptOutDomains is the number of opted-out names the serving resolver refuses; Blocked the queries it
	// refused.
	OptOutDomains int64 `json:"optOutDomains"`
	Blocked       int64 `json:"blocked"`
}

// NodeResolverReport is the node resolver part of a hello or status report.
type NodeResolverReport struct {
	Mode    string `json:"mode"`
	State   string `json:"state"`
	Address string `json:"address,omitempty"`
	// Kept is true while a resolver still serves existing workers in mode disabled.
	Kept   bool    `json:"kept"`
	Error  *string `json:"error"`
	Detail string  `json:"detail,omitempty"`
	Since  Time    `json:"since"`
	// Spec is the spec hash of the serving resolver container.
	Spec       string             `json:"spec,omitempty"`
	IPv6       bool               `json:"ipv6"`
	UpstreamOK bool               `json:"upstreamOk"`
	Stats      *NodeResolverStats `json:"stats"`
}

// NodeMetricsVersion is the version of the node metrics report.
const NodeMetricsVersion = 1

// MaxWorkerMetrics and MaxWorkerMetricsBytes bound the workerMetrics of a status report (entries and
// encoded JSON); MaxMetricsInterfaces bounds the interfaces of its network section. MaxNodeStatusBytes is
// the master's cap of a status body (NODE_REPORT_BODY_LIMIT, orchestrator/server/utils/body-limits.ts):
// workerMetrics share it with the rest of the body, which comes first.
const (
	MaxWorkerMetrics      = 10000
	MaxWorkerMetricsBytes = 1 << 20
	MaxMetricsInterfaces  = 16
	MaxNodeStatusBytes    = 2 << 20
)

// Metrics helper states (docs/nodes.md §6.13).
const (
	MetricsHelperDisabled = "disabled"
	MetricsHelperStarting = "starting"
	MetricsHelperReady    = "ready"
	MetricsHelperFailed   = "failed"
)

// Metrics helper error codes (a fixed vocabulary: never log text).
const (
	MetricsHelperErrNoImage      = "noImage"
	MetricsHelperErrCreateFailed = "createFailed"
	MetricsHelperErrStartFailed  = "startFailed"
	MetricsHelperErrExited       = "exited"
	MetricsHelperErrStale        = "stale"
	MetricsHelperErrUnreadable   = "unreadable"
)

// NodeMetricsReport is what a node daemon measured about its host and its workers (docs/nodes.md
// §6.13). Every section is optional: absent means not measured. WindowMs is the span of the CPU shares,
// the time since the previous pass; it is absent on the first sample, which then has no cpu section. Every
// rate is per second and needs no WindowMs: the network rates are averaged over the interval between two
// samples of the metrics helper, the worker rates over the interval between two stats samples of the same
// container (worker passes run at most every 10 s). Every number is at least 0.
type NodeMetricsReport struct {
	V        int                 `json:"v"`
	At       Time                `json:"at"`
	WindowMs int64               `json:"windowMs,omitempty"`
	CPU      *NodeCPUMetrics     `json:"cpu,omitempty"`
	Load     *NodeLoadMetrics    `json:"load,omitempty"`
	Memory   *NodeMemoryMetrics  `json:"memory,omitempty"`
	Disk     *NodeDiskMetrics    `json:"disk,omitempty"`
	Network  *NodeNetworkMetrics `json:"network,omitempty"`
	Workers  *NodeWorkersMetrics `json:"workers,omitempty"`
	Helper   *NodeMetricsHelper  `json:"helper,omitempty"`
}

// NodeCPUMetrics are the host's CPUs and the shares of their time (0 to 1): usage is everything but idle
// and iowait, user includes nice, system includes irq and softirq.
type NodeCPUMetrics struct {
	Cores  int     `json:"cores"`
	Usage  float64 `json:"usage"`
	User   float64 `json:"user"`
	System float64 `json:"system"`
	Iowait float64 `json:"iowait"`
	Steal  float64 `json:"steal"`
}

// NodeLoadMetrics is the host's load average.
type NodeLoadMetrics struct {
	Load1  float64 `json:"load1"`
	Load5  float64 `json:"load5"`
	Load15 float64 `json:"load15"`
}

// NodeMemoryMetrics is the host's memory (usedBytes = totalBytes − availableBytes).
type NodeMemoryMetrics struct {
	TotalBytes     int64 `json:"totalBytes"`
	AvailableBytes int64 `json:"availableBytes"`
	UsedBytes      int64 `json:"usedBytes"`
	SwapTotalBytes int64 `json:"swapTotalBytes"`
	SwapUsedBytes  int64 `json:"swapUsedBytes"`
}

// NodeDiskMetrics is the engine's storage filesystem: its size, its free bytes and the bytes available
// to unprivileged users (diskFreeBytes of info).
type NodeDiskMetrics struct {
	TotalBytes int64 `json:"totalBytes"`
	FreeBytes  int64 `json:"freeBytes"`
	AvailBytes int64 `json:"availBytes"`
}

// NodeNetworkMetrics is the traffic of the host network namespace, read by the metrics helper: the sum
// over the default-route interfaces of the sample (over all interfaces when it has none) and at most
// MaxMetricsInterfaces interfaces, the default-route ones first.
type NodeNetworkMetrics struct {
	RxBytesPerSec float64                `json:"rxBytesPerSec"`
	TxBytesPerSec float64                `json:"txBytesPerSec"`
	Interfaces    []NodeNetworkInterface `json:"interfaces"`
}

// NodeNetworkInterface is the traffic of one interface.
type NodeNetworkInterface struct {
	Name          string  `json:"name"`
	Default       bool    `json:"default"`
	RxBytesPerSec float64 `json:"rxBytesPerSec"`
	TxBytesPerSec float64 `json:"txBytesPerSec"`
}

// NodeWorkersMetrics sums the usage of the workers with a running container; a sum is absent while no
// worker reports its part (Count is the number of workers sampled).
type NodeWorkersMetrics struct {
	Count         int     `json:"count"`
	CPUCores      float64 `json:"cpuCores,omitempty"`
	MemoryBytes   int64   `json:"memoryBytes,omitempty"`
	RxBytesPerSec float64 `json:"rxBytesPerSec,omitempty"`
	TxBytesPerSec float64 `json:"txBytesPerSec,omitempty"`
}

// NodeMetricsHelper is the state of the metrics helper; Error is a fixed code (MetricsHelperErr*).
type NodeMetricsHelper struct {
	State string `json:"state"`
	Error string `json:"error,omitempty"`
}

// NodeWorkerMetrics is the usage of one worker's container at At, from the Docker stats API; a value is
// absent when the engine reports none (zero), for example a rootless engine without a delegated cgroup
// controller.
type NodeWorkerMetrics struct {
	WorkerID         string  `json:"workerId"`
	At               Time    `json:"at"`
	CPUCores         float64 `json:"cpuCores,omitempty"`
	MemoryBytes      int64   `json:"memoryBytes,omitempty"`
	MemoryLimitBytes int64   `json:"memoryLimitBytes,omitempty"`
	RxBytesPerSec    float64 `json:"rxBytesPerSec,omitempty"`
	TxBytesPerSec    float64 `json:"txBytesPerSec,omitempty"`
	Pids             int64   `json:"pids,omitempty"`
}

// CACertificate describes one certificate of SCANTOR_CA_CERT.
type CACertificate struct {
	Subject  string `json:"subject"`
	SHA256   string `json:"sha256"`
	NotAfter Time   `json:"notAfter"`
}

// DaemonDNSConfig is the dns part of the daemon configuration (SCANTOR_NODE_DNS_*).
type DaemonDNSConfig struct {
	Mode             string   `json:"mode"`
	Upstreams        []string `json:"upstreams"`
	RootServers      []string `json:"rootServers"`
	LocalDomains     []string `json:"localDomains"`
	CacheSizeBytes   int64    `json:"cacheSizeBytes"`
	MaxLookups       int      `json:"maxLookups"`
	UpstreamQPS      int      `json:"upstreamQps"`
	AuthoritativeQPS int      `json:"authoritativeQps"`
}

// DaemonConfigValues are the values of the daemon configuration (docs/nodes.md §6.12): the environment
// (or defaults) with the daemon overrides applied. Secrets (token, SCANTOR_SECRET) are never part of it.
// Overrides is "all", "none" or a list of override keys (SCANTOR_NODE_OVERRIDES).
type DaemonConfigValues struct {
	URL                     string          `json:"url"`
	BuiltIn                 bool            `json:"builtIn"`
	MaxWorkers              int             `json:"maxWorkers"`
	DinD                    string          `json:"dind"`
	EgressDeny              []string        `json:"egressDeny"`
	AllowUnisolatedNetworks bool            `json:"allowUnisolatedNetworks"`
	AllowInsecureTransport  bool            `json:"allowInsecureTransport"`
	CACertificates          []CACertificate `json:"caCertificates"`
	PidsLimit               int64           `json:"pidsLimit"`
	ShmSizeBytes            int64           `json:"shmSizeBytes"`
	Nofile                  int64           `json:"nofile"`
	WorkerLogMaxSizeBytes   int64           `json:"workerLogMaxSizeBytes"`
	WorkerLogMaxFiles       int             `json:"workerLogMaxFiles"`
	ImageRetentionMs        int64           `json:"imageRetentionMs"`
	PullTimeoutMs           int64           `json:"pullTimeoutMs"`
	LogLevel                string          `json:"logLevel"`
	LogFormat               string          `json:"logFormat"`
	Overrides               json.RawMessage `json:"overrides"`
	DNS                     DaemonDNSConfig `json:"dns"`
}

// Sources of daemon configuration values.
const (
	SourceEnv      = "env"
	SourceDefault  = "default"
	SourceOverride = "override"
)

// DaemonConfigReport is what a daemon reports about its configuration in hello and status. Sources and
// Rejected mirror the structure of Values (for example {"dns": {"mode": "override"}}).
type DaemonConfigReport struct {
	AppliedOverridesRev int64              `json:"appliedOverridesRev"`
	Values              DaemonConfigValues `json:"values"`
	Sources             json.RawMessage    `json:"sources"`
	Warnings            []string           `json:"warnings"`
	Rejected            json.RawMessage    `json:"rejected"`
}
