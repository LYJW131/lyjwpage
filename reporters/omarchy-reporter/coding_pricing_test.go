package main

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseLiteLLMRatesFirstPartyAndTiers(t *testing.T) {
	raw := []byte(`{
		"fetchedAtMs": 1796717156147,
		"document": {
			"gmi/google/gemini-4-carbon": {
				"input_cost_per_token": 2e-6,
				"output_cost_per_token": 1e-5,
				"cache_read_input_token_cost": 1e-7
			},
			"gemini/gemini-4-carbon": {
				"input_cost_per_token": 4e-6,
				"output_cost_per_token": 2e-5,
				"cache_read_input_token_cost": 2e-7
			},
			"vertex_ai/gemini-4-neon": {
				"input_cost_per_token": 3e-6,
				"output_cost_per_token": 1.5e-5,
				"cache_read_input_token_cost": 1.5e-7
			},
			"gpt-6.2-astra": {
				"input_cost_per_token": 8e-6,
				"output_cost_per_token": 4e-5,
				"cache_read_input_token_cost": 4e-7,
				"cache_creation_input_token_cost": 1e-5,
				"input_cost_per_token_above_272k_tokens": 1.6e-5,
				"output_cost_per_token_above_272k_tokens": 6e-5,
				"cache_read_input_token_cost_above_272k_tokens": 8e-7,
				"cache_creation_input_token_cost_above_272k_tokens": 2e-5
			}
		}
	}`)

	table := parseLiteLLMRates(raw)
	if len(table) == 0 {
		t.Fatal("expected parsed rate table")
	}

	// First-party gemini/* must win over third-party gmi/*.
	carbon, ok := table["gemini-4-carbon"]
	if !ok || carbon.base.input != 4e-6 || carbon.base.output != 2e-5 || carbon.base.cacheRead != 2e-7 {
		t.Fatalf("expected first-party gemini-4-carbon rate, got %+v (ok=%v)", carbon, ok)
	}

	p := &codingPricer{fileRates: table}
	// Base tier (prompt <= 272k)
	cBase, ok := p.estimate("gpt-6-2-astra", 100_000, 10_000, 100_000, 0)
	wantBase := 100_000*8e-6 + 10_000*4e-5 + 100_000*4e-7
	if !ok || math.Abs(cBase-wantBase) > 1e-9 {
		t.Fatalf("base tier mismatch: got %.8f (ok=%v), want %.8f", cBase, ok, wantBase)
	}
	// Long-context tier (prompt > 272k)
	cLong, ok := p.estimate("gpt-6-2-astra", 100_000, 10_000, 200_000, 0)
	wantLong := 100_000*1.6e-5 + 10_000*6e-5 + 200_000*8e-7
	if !ok || math.Abs(cLong-wantLong) > 1e-9 {
		t.Fatalf("long-context tier mismatch: got %.8f (ok=%v), want %.8f", cLong, ok, wantLong)
	}
}

func TestRateLookupAliasesAndUnpricedModels(t *testing.T) {
	p := &codingPricer{}
	cases := []struct {
		model     string
		wantFound bool
	}{
		{"gemini-4-neon-high", true},
		{"gemini-4-neon-xhigh", true},
		{"gemini-pro-orchestrator-neon", true},
		{"gemini-4-hydrogen-tiered-high", true},
		{"claude-opus-5-5-high", true},
		{"claude-sonnet-5-5-medium", true},
		{"gpt-6-2-astra", true},
		{"gemini-flash-worker-agy", false},
		{"unknown", false},
		{"<synthetic>", false},
		{"", false},
	}
	for _, tc := range cases {
		_, ok := p.lookup(tc.model)
		if ok != tc.wantFound {
			t.Errorf("lookup(%q) = %v, want %v", tc.model, ok, tc.wantFound)
		}
	}
}

func TestCodingCollectorCheckpointFallbackAndT3RatesFile(t *testing.T) {
	home := t.TempDir()
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, siteLocation)

	// Write a custom T3 usage-model-rates.json with distinct price so we prove it overrides fallback.
	ratesPath := filepath.Join(home, ".t3", "userdata", "usage-model-rates.json")
	writeFile(t, ratesPath, `{
		"fetchedAtMs": 1796717156147,
		"document": {
			"gemini/gemini-4-neon": {
				"input_cost_per_token": 1e-5,
				"output_cost_per_token": 2e-5,
				"cache_read_input_token_cost": 1e-6
			}
		}
	}`)

	t3Path := filepath.Join(
		home, ".t3", "userdata", "providers", "antigravity", "h1",
		"antigravity-acp", "brain", "conv-cp", ".system_generated", "logs", "transcript.jsonl",
	)
	writeFile(t, t3Path, `{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-08T01:00:00Z","model":"gemini-4-neon-high","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":100}
{"step_index":2,"type":"CHECKPOINT","created_at":"2026-12-08T01:05:00Z","input_tokens":500,"cache_read_tokens":4000,"output_tokens":200}
`)

	c := newCodingCollector(home)
	c.ledgerPath = filepath.Join(home, "ledger.json")
	c.piLister = nil
	c.pricer.onlineURL = ""

	got := c.collect(context.Background(), now)
	if got == nil || len(got.Usage.Agents) != 1 {
		t.Fatalf("unexpected result: %+v", got)
	}
	day := got.Usage.Agents[0].Days[0]
	// Step 1: 1000*1e-5 + 2000*1e-6 + 100*2e-5 = 0.01 + 0.002 + 0.002 = 0.014
	// Step 2 (CHECKPOINT inherits gemini-4-neon-high): 500*1e-5 + 4000*1e-6 + 200*2e-5 = 0.005 + 0.004 + 0.004 = 0.013
	wantCost := 0.027
	if !day.CostComplete || math.Abs(day.APIEquivalentCostUSD-wantCost) > 1e-9 {
		t.Fatalf("expected costComplete=true cost=%.6f, got %+v", wantCost, day)
	}
	// Original unknown model attribution for CHECKPOINT must remain intact.
	foundUnknown := false
	for _, m := range day.Models {
		if m.Model == overflowModelName && m.Tokens == 4700 {
			foundUnknown = true
		}
	}
	if !foundUnknown {
		t.Fatalf("expected CHECKPOINT tokens under %q, got models=%+v", overflowModelName, day.Models)
	}
}

func TestCodingCollectorBackfillsDeletedHistoricalSessions(t *testing.T) {
	home := t.TempDir()
	ledgerPath := filepath.Join(home, "ledger.json")
	deletedPath := filepath.Join(home, ".t3", "userdata", "providers", "antigravity", "h1", "antigravity-acp", "brain", "gone", ".system_generated", "logs", "transcript.jsonl")

	// Seed an older ledger entry whose source transcript is no longer on disk and cost was 0.
	seed := codingLedger{
		Version: 1,
		Agents: map[string]map[string]*persistedSession{
			"t3code": {
				deletedPath: {
					LatestTs:    time.Date(2026, 11, 25, 10, 0, 0, 0, siteLocation).UnixMilli(),
					LatestModel: "gemini-4-neon-high",
					Days: map[string]*persistedSessionDay{
						"2026-11-25": {
							InputTokens:     1_000_000,
							OutputTokens:    100_000,
							CacheReadTokens: 10_000_000,
							TotalTokens:     11_100_000,
							CostUSD:         0,
							CostComplete:    false,
							Models: map[string]int64{
								"gemini-4-neon-high": 10_900_000,
								"unknown":            200_000,
							},
						},
					},
				},
			},
		},
	}
	raw, err := json.Marshal(seed)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, ledgerPath, string(raw))

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, siteLocation)
	c := newCodingCollector(home)
	c.ledgerPath = ledgerPath
	c.piLister = nil
	c.pricer.onlineURL = ""

	got := c.collect(context.Background(), now)
	if got == nil || len(got.Usage.Agents) != 1 || len(got.Usage.Agents[0].Days) != 1 {
		t.Fatalf("unexpected result: %+v", got)
	}
	day := got.Usage.Agents[0].Days[0]
	// Both gemini-4-neon-high and unknown (falling back to dominant gemini-4-neon-high) price at neon rates:
	// 1M*3e-6 + 100k*1.5e-5 + 10M*1.5e-7 = 3.0 + 1.5 + 1.5 = 6.0
	wantCost := 6.0
	if !day.CostComplete || math.Abs(day.APIEquivalentCostUSD-wantCost) > 1e-6 {
		t.Fatalf("backfill mismatch: got cost=%.6f complete=%v, want %.6f true", day.APIEquivalentCostUSD, day.CostComplete, wantCost)
	}

	// Verify persisted ledger now contains the backfilled cost so future runs are idempotent.
	persistedRaw, err := os.ReadFile(ledgerPath)
	if err != nil {
		t.Fatal(err)
	}
	var persisted codingLedger
	if err := json.Unmarshal(persistedRaw, &persisted); err != nil {
		t.Fatal(err)
	}
	sd := persisted.Agents["t3code"][deletedPath].Days["2026-11-25"]
	if !sd.CostComplete || math.Abs(sd.CostUSD-wantCost) > 1e-6 {
		t.Fatalf("persisted backfill mismatch: %+v", sd)
	}
}

func TestCodingPricerOnlineFallback(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"gemini/gemini-9-test": {
				"input_cost_per_token": 2e-6,
				"output_cost_per_token": 8e-6,
				"cache_read_input_token_cost": 1e-7
			}
		}`))
	}))
	defer srv.Close()

	p := &codingPricer{
		ratesPath:  filepath.Join(t.TempDir(), "missing.json"),
		onlineURL:  srv.URL,
		httpClient: srv.Client(),
	}
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, siteLocation)
	p.refresh(context.Background(), now)
	p.refresh(context.Background(), now.Add(time.Minute))
	if hits.Load() != 1 {
		t.Fatalf("expected 1 cached online fetch, got %d", hits.Load())
	}
	cost, ok := p.estimate("gemini-9-test-high", 1000, 500, 2000, 0)
	want := 1000*2e-6 + 500*8e-6 + 2000*1e-7
	if !ok || math.Abs(cost-want) > 1e-9 {
		t.Fatalf("online estimate mismatch: got %.8f (ok=%v), want %.8f", cost, ok, want)
	}
}

func TestBackfillUsesBaseRatesForTieredModels(t *testing.T) {
	p := &codingPricer{}
	// Daily sum (300k input) exceeds gpt-6.2-astra's 272k per-request threshold,
	// so daily backfill must use base rate ($8/M -> $2.40) instead of 2x long-context
	// rate ($4.80) and leave CostComplete=false because per-request tiers are unknown.
	sd := &persistedSessionDay{
		InputTokens: 300_000,
		TotalTokens: 300_000,
		Models:      map[string]int64{"gpt-6-2-astra": 300_000},
	}
	cost, complete := p.estimateDayRow(sd)
	want := 300_000 * 8e-6
	if complete || math.Abs(cost-want) > 1e-9 {
		t.Fatalf("expected base-rate incomplete backfill (%.6f, false), got (%.6f, %v)", want, cost, complete)
	}
}

func TestBackfillRecomputesPartialBackfillAfterRatesUpdate(t *testing.T) {
	home := t.TempDir()
	ledgerPath := filepath.Join(home, "ledger.json")
	ratesPath := filepath.Join(home, ".t3", "userdata", "usage-model-rates.json")
	deletedPath := filepath.Join(home, ".t3", "userdata", "providers", "antigravity", "h1", "antigravity-acp", "brain", "gone2", ".system_generated", "logs", "transcript.jsonl")
	piDeletedPath := filepath.Join(home, ".pi", "agent", "sessions", "proj", "gone-pi.jsonl")

	seed := codingLedger{
		Version: 1,
		Agents: map[string]map[string]*persistedSession{
			"t3code": {
				deletedPath: {
					LatestTs: time.Date(2026, 11, 25, 10, 0, 0, 0, siteLocation).UnixMilli(),
					Days: map[string]*persistedSessionDay{
						"2026-11-25": {
							InputTokens: 200_000,
							TotalTokens: 200_000,
							Models: map[string]int64{
								"gemini-4-neon-high":  100_000,
								"future-unseen-model": 100_000,
							},
						},
					},
				},
				// Provider-reported partial Pi day (CostUSD > 0, CostEstimated == false) must not be overwritten.
				piDeletedPath: {
					LatestTs: time.Date(2026, 11, 24, 10, 0, 0, 0, siteLocation).UnixMilli(),
					Days: map[string]*persistedSessionDay{
						"2026-11-24": {
							InputTokens:  100_000,
							TotalTokens:  100_000,
							CostUSD:      0.42,
							CostComplete: false,
							Models:       map[string]int64{"gemini-4-neon-high": 100_000},
						},
					},
				},
			},
		},
	}
	raw, err := json.Marshal(seed)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, ledgerPath, string(raw))

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, siteLocation)
	c1 := newCodingCollector(home)
	c1.ledgerPath = ledgerPath
	c1.piLister = nil
	c1.pricer.onlineURL = ""
	r1 := c1.collect(context.Background(), now)
	if r1 == nil || len(r1.Usage.Agents) != 1 || len(r1.Usage.Agents[0].Days) != 2 {
		t.Fatalf("round 1 unexpected: %+v", r1)
	}
	// 2026-11-24 preserves provider-reported $0.42.
	if math.Abs(r1.Usage.Agents[0].Days[0].APIEquivalentCostUSD-0.42) > 1e-9 {
		t.Fatalf("provider-reported day overwritten: %+v", r1.Usage.Agents[0].Days[0])
	}
	// 2026-11-25 partially backfills neon (100k * 3e-6 = $0.30) and stays incomplete.
	d1 := r1.Usage.Agents[0].Days[1]
	if d1.CostComplete || math.Abs(d1.APIEquivalentCostUSD-0.30) > 1e-9 {
		t.Fatalf("round 1 partial backfill mismatch: %+v", d1)
	}

	// Now T3 updates usage-model-rates.json with pricing for future-unseen-model ($5/M input).
	writeFile(t, ratesPath, `{
		"fetchedAtMs": 1796717156147,
		"document": {
			"gemini/gemini-4-neon": {
				"input_cost_per_token": 3e-6,
				"output_cost_per_token": 1.5e-5,
				"cache_read_input_token_cost": 1.5e-7
			},
			"future-unseen-model": {
				"input_cost_per_token": 5e-6,
				"output_cost_per_token": 2e-5
			}
		}
	}`)

	// Fresh collector instance reloads persisted ledger and recomputes the partial backfill.
	c2 := newCodingCollector(home)
	c2.ledgerPath = ledgerPath
	c2.piLister = nil
	c2.pricer.onlineURL = ""
	r2 := c2.collect(context.Background(), now.Add(time.Minute))
	d2 := r2.Usage.Agents[0].Days[1]
	wantFull := 100_000*3e-6 + 100_000*5e-6 // $0.80
	if !d2.CostComplete || math.Abs(d2.APIEquivalentCostUSD-wantFull) > 1e-9 {
		t.Fatalf("round 2 recomputed backfill mismatch: got %+v, want (%.6f, true)", d2, wantFull)
	}
}

func TestSummarizeMarksEstimatedPartialDayRecomputableAfterLogDeletion(t *testing.T) {
	home := t.TempDir()
	ledgerPath := filepath.Join(home, "ledger.json")
	ratesPath := filepath.Join(home, ".t3", "userdata", "usage-model-rates.json")
	t3Path := filepath.Join(
		home, ".t3", "userdata", "providers", "antigravity", "h1",
		"antigravity-acp", "brain", "conv-partial", ".system_generated", "logs", "transcript.jsonl",
	)
	writeFile(t, t3Path, `{"step_index":0,"created_at":"2026-12-08T01:00:00Z","model":"gemini-4-neon-high","input_tokens":100000,"output_tokens":0}
{"step_index":1,"created_at":"2026-12-08T01:05:00Z","model":"future-worker-model","input_tokens":100000,"output_tokens":0}
`)

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, siteLocation)
	c1 := newCodingCollector(home)
	c1.ledgerPath = ledgerPath
	c1.piLister = nil
	c1.pricer.onlineURL = ""
	r1 := c1.collect(context.Background(), now)
	if r1 == nil || len(r1.Usage.Agents) != 1 || len(r1.Usage.Agents[0].Days) != 1 {
		t.Fatalf("round 1 unexpected: %+v", r1)
	}
	d1 := r1.Usage.Agents[0].Days[0]
	if d1.CostComplete || math.Abs(d1.APIEquivalentCostUSD-0.30) > 1e-9 {
		t.Fatalf("round 1 mismatch: %+v", d1)
	}

	// Delete the source transcript, then add pricing for future-worker-model ($5/M input).
	if err := os.Remove(t3Path); err != nil {
		t.Fatal(err)
	}
	writeFile(t, ratesPath, `{
		"fetchedAtMs": 1796717156147,
		"document": {
			"gemini/gemini-4-neon": {
				"input_cost_per_token": 3e-6,
				"output_cost_per_token": 1.5e-5,
				"cache_read_input_token_cost": 1.5e-7
			},
			"future-worker-model": {
				"input_cost_per_token": 5e-6,
				"output_cost_per_token": 2e-5
			}
		}
	}`)

	c2 := newCodingCollector(home)
	c2.ledgerPath = ledgerPath
	c2.piLister = nil
	c2.pricer.onlineURL = ""
	r2 := c2.collect(context.Background(), now.Add(time.Minute))
	d2 := r2.Usage.Agents[0].Days[0]
	want := 100_000*3e-6 + 100_000*5e-6
	if !d2.CostComplete || math.Abs(d2.APIEquivalentCostUSD-want) > 1e-9 {
		t.Fatalf("round 2 recompute after log deletion mismatch: got %+v, want (%.6f, true)", d2, want)
	}
}
