package runtime

import (
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/envconf"
	"github.com/lonetis/scantor/internal/protocol"
)

// Environment contract of the runtime (docs/runtime.md §3.2). The node daemon sets SCANTOR_URL,
// SCANTOR_WORKER_TOKEN, SCANTOR_DIND and passes SCANTOR_CA_CERT and SCANTOR_ALLOW_INSECURE_TRANSPORT
// through; the base image sets the SCANTOR_LANGUAGE … SCANTOR_SCRIPT_CMD contract (docs/tasks.md §4.2).
// The recipient of a bundle may set the data-source URLs and the disclaimer URL
// (protocol.EnvDisclaimerURL) with `docker run -e` (bundle mode, §15.7). Everything else comes from
// bootstrap (worker mode) or the local spec (local mode).
const (
	EnvURL           = "SCANTOR_URL"
	EnvWorkerToken   = "SCANTOR_WORKER_TOKEN" //nolint:gosec // a variable name, not a credential
	EnvCACert        = "SCANTOR_CA_CERT"
	EnvAllowInsecure = "SCANTOR_ALLOW_INSECURE_TRANSPORT"
	EnvDinD          = "SCANTOR_DIND"
	EnvLanguage      = "SCANTOR_LANGUAGE"
	EnvConnectorCmd  = "SCANTOR_CONNECTOR_CMD"
	EnvDebugCmd      = "SCANTOR_DEBUG_CMD"
	EnvDebugPort     = "SCANTOR_DEBUG_PORT"
	EnvCheckCmd      = "SCANTOR_CHECK_CMD"
	EnvScriptCmd     = "SCANTOR_SCRIPT_CMD"
	EnvTmpDir        = "TMPDIR"
	EnvTrancoURL     = "SCANTOR_TRANCO_URL"
	EnvCruxURL       = "SCANTOR_CRUX_URL"
	EnvCruxCacheURL  = "SCANTOR_CRUX_CACHE_URL"
)

// TaskDir is the working directory of every connector, check and script process (the base image
// WORKDIR).
const TaskDir = "/task"

const defaultTmpParent = "/tmp"

// dataSourceSchemes are the URL schemes of the data-source variables.
var dataSourceSchemes = []string{"http", "https"}

// Config is the environment of the runtime. Environ is the complete environment of the runtime process
// (the image ENV plus the variables above), from which connector environments are derived
// (docs/runtime.md §3.4).
type Config struct {
	URL           string
	WorkerToken   string
	CACert        string
	AllowInsecure bool
	DinD          bool
	Language      string
	ConnectorCmd  string
	DebugCmd      string
	DebugPort     string
	CheckCmd      string
	// ScriptCmd is the command template of script mode; empty when the base image does not support
	// scripts.
	ScriptCmd string
	// DataSources are the template data-source URLs of bundle runs, without a trailing slash; a field is
	// empty when its variable is unset, and bundle mode then uses the compiled-in default of
	// internal/templates (which cannot be imported here: internal/templates/core imports this package).
	DataSources api.DataSources
	// DisclaimerURL is the disclaimer URL of bundle runs (SCANTOR_DISCLAIMER_URL, http or https, without a
	// trailing slash); empty when unset or empty (the bundle image sets it empty, so an ENV of the task's
	// image never counts). Bundle mode copies it into its local spec; the other modes take the URL from
	// bootstrap or the spec and ignore this field.
	DisclaimerURL string
	// WorkRoot is <TMPDIR or /tmp>/scantor (docs/runtime.md §7.1).
	WorkRoot string
	Environ  []string
}

// LoadConfig reads the runtime environment. Worker-mode variables (SCANTOR_URL, SCANTOR_WORKER_TOKEN) are
// validated by RequireWorker, because the other modes do not need them. An invalid CA bundle, transport
// flag, data-source URL or disclaimer URL (http or https) is an error.
func LoadConfig(getenv envconf.Getenv, environ []string) (Config, error) {
	r := envconf.NewReader(getenv)
	cfg := Config{
		URL:           strings.TrimSpace(r.String(EnvURL, "")),
		WorkerToken:   strings.TrimSpace(r.String(EnvWorkerToken, "")),
		CACert:        r.PEMCertificates(EnvCACert, envconf.Security()),
		AllowInsecure: r.Bool(EnvAllowInsecure, false, envconf.Security()),
		DinD:          strings.TrimSpace(r.String(EnvDinD, "")) == "1",
		Language:      strings.TrimSpace(r.String(EnvLanguage, "")),
		ConnectorCmd:  r.String(EnvConnectorCmd, ""),
		DebugCmd:      r.String(EnvDebugCmd, ""),
		DebugPort:     strings.TrimSpace(r.String(EnvDebugPort, "")),
		CheckCmd:      r.String(EnvCheckCmd, ""),
		ScriptCmd:     r.String(EnvScriptCmd, ""),
		// An invalid data-source URL aborts (as a security-relevant variable does) instead of falling back
		// to the default without a word: the runtime has no warning channel.
		DataSources: api.DataSources{
			Tranco:    r.URL(EnvTrancoURL, "", dataSourceSchemes, envconf.Security()),
			Crux:      r.URL(EnvCruxURL, "", dataSourceSchemes, envconf.Security()),
			CruxCache: r.URL(EnvCruxCacheURL, "", dataSourceSchemes, envconf.Security()),
		},
		DisclaimerURL: r.URL(protocol.EnvDisclaimerURL, "", dataSourceSchemes, envconf.Security()),
		WorkRoot:      WorkRoot(getenv),
		Environ:       environ,
	}
	if err := r.Err(); err != nil {
		return cfg, fmt.Errorf("invalid runtime environment: %w", err)
	}
	return cfg, nil
}

// IsDisclaimerURL reports whether s is an absolute http or https URL with a host, the form a disclaimer
// URL must have before the runtime hands it to task code (which puts it into request headers). url.Parse
// refuses control characters, so a valid URL never splits a header line.
func IsDisclaimerURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

// WorkRoot returns <TMPDIR or /tmp>/scantor (docs/runtime.md §7.1); a relative TMPDIR counts as unset.
// The container healthcheck derives the heartbeat file from it with the same environment.
func WorkRoot(getenv envconf.Getenv) string {
	tmpParent := defaultTmpParent
	if v := strings.TrimSpace(getenv(EnvTmpDir)); filepath.IsAbs(v) {
		tmpParent = v
	}
	return filepath.Join(filepath.Clean(tmpParent), "scantor")
}

// RequireWorker checks the variables worker mode needs.
func (c Config) RequireWorker() error {
	var errs []error
	if c.URL == "" {
		errs = append(errs, fmt.Errorf("%s is not set", EnvURL))
	}
	if c.WorkerToken == "" {
		errs = append(errs, fmt.Errorf("%s is not set", EnvWorkerToken))
	}
	return errors.Join(errs...)
}

// RequireConnector checks that the image declares SCANTOR_CONNECTOR_CMD.
func (c Config) RequireConnector() error {
	if strings.TrimSpace(c.ConnectorCmd) == "" {
		return fmt.Errorf("%s is not set in the image; the task must be built on a scantor base image", EnvConnectorCmd)
	}
	return nil
}

// DefaultLimits are the limits announced in welcome when no bootstrap or spec provides them (describe
// mode, the conformance harness): the .env.example defaults of SCANTOR_MAX_RESULT_BYTES,
// SCANTOR_MAX_ANALYSIS_CONFIG_BYTES, SCANTOR_MAX_FILE_BYTES and SCANTOR_MAX_FILES_PER_ANALYSIS.
func DefaultLimits() protocol.Limits {
	return protocol.Limits{
		MaxLineBytes: protocol.MaxLineBytes, MaxResultBytes: 1 << 20, MaxAnalysisConfigBytes: 64 << 10,
		MaxFileBytes: 1 << 30, MaxFilesPerAnalysis: 100,
	}
}
