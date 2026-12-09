package runtime

import (
	"strings"
	"testing"

	"github.com/lonetis/scantor/internal/api"
	"github.com/lonetis/scantor/internal/protocol"
)

func TestLoadConfigDataSources(t *testing.T) {
	cfg, err := LoadConfig(func(string) string { return "" }, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.DataSources != (api.DataSources{}) {
		t.Fatalf("unset data sources: %+v", cfg.DataSources)
	}

	env := map[string]string{
		EnvTrancoURL:    "https://tranco.example.org/",
		EnvCruxURL:      " http://mirror.internal:8080/crux ",
		EnvCruxCacheURL: "https://cache.example.org/crux-cache",
	}
	cfg, err = LoadConfig(func(k string) string { return env[k] }, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := api.DataSources{Tranco: "https://tranco.example.org", Crux: "http://mirror.internal:8080/crux", CruxCache: "https://cache.example.org/crux-cache"}
	if cfg.DataSources != want {
		t.Fatalf("data sources %+v, want %+v", cfg.DataSources, want)
	}

	for _, bad := range []string{"ftp://tranco.example.org", "tranco.example.org", "https://tranco.example.org/?list=1"} {
		_, err := LoadConfig(func(k string) string {
			if k == EnvTrancoURL {
				return bad
			}
			return ""
		}, nil)
		if err == nil || !strings.Contains(err.Error(), EnvTrancoURL) {
			t.Errorf("%q: error %v", bad, err)
		}
	}
}

func TestLoadConfigDisclaimerURL(t *testing.T) {
	cfg, err := LoadConfig(func(string) string { return "" }, nil)
	if err != nil || cfg.DisclaimerURL != "" {
		t.Fatalf("unset: %q %v", cfg.DisclaimerURL, err)
	}
	cfg, err = LoadConfig(func(k string) string {
		if k == protocol.EnvDisclaimerURL {
			return " https://disclaimer.example.org/ "
		}
		return ""
	}, nil)
	if err != nil || cfg.DisclaimerURL != "https://disclaimer.example.org" {
		t.Fatalf("set: %q %v", cfg.DisclaimerURL, err)
	}
	// An invalid value ends every mode (bundle runs exit 3) instead of reaching task code.
	for _, bad := range []string{"ftp://disclaimer.example.org", "disclaimer.example.org", "https://disclaimer.example.org/?a=1", "https://"} {
		_, err := LoadConfig(func(k string) string {
			if k == protocol.EnvDisclaimerURL {
				return bad
			}
			return ""
		}, nil)
		if err == nil || !strings.Contains(err.Error(), protocol.EnvDisclaimerURL) || strings.Contains(err.Error(), bad) {
			t.Errorf("%q: error %v", bad, err)
		}
	}
}

func TestIsDisclaimerURL(t *testing.T) {
	for _, ok := range []string{"https://disclaimer.example.org", "http://disclaimer.localhost:3002", "https://[2001:db8::1]/about"} {
		if !IsDisclaimerURL(ok) {
			t.Errorf("IsDisclaimerURL(%q) = false", ok)
		}
	}
	for _, bad := range []string{"", "disclaimer.example.org", "/about", "ftp://disclaimer.example.org", "https://", "https://a.example/\r\nX-Evil: 1", "javascript:alert(1)"} {
		if IsDisclaimerURL(bad) {
			t.Errorf("IsDisclaimerURL(%q) = true", bad)
		}
	}
}
