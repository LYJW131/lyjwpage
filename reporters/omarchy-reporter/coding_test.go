package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestCodingCollectorSplitsT3AndStandaloneAgy(t *testing.T) {
	home := t.TempDir()
	now := time.Date(2026, 12, 1, 4, 30, 0, 0, siteLocation)

	// 1. T3 Antigravity ACP transcript with duplicate step_index (must deduplicate)
	t3Path := filepath.Join(
		home, ".t3", "userdata", "providers", "antigravity", "hash1",
		"antigravity-acp", "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl",
	)
	writeFile(t, t3Path, `{"step_index":0,"created_at":"2026-11-30T20:10:00Z","model":"gemini-4-neon-high","input_tokens":100,"cache_read_tokens":900,"output_tokens":50}
{"step_index":0,"created_at":"2026-11-30T20:10:00Z","model":"gemini-4-neon-high","input_tokens":100,"cache_read_tokens":900,"output_tokens":50}
{"step_index":1,"created_at":"2026-11-30T20:20:00Z","model":"gemini-flash-worker-agy","input_tokens":20,"cache_read_tokens":80,"output_tokens":10}
`)

	// 2. T3-claimed Pi session + unclaimed Pi session (unclaimed must be skipped)
	claimedPi := filepath.Join(home, ".pi", "agent", "sessions", "proj", "s1.jsonl")
	unclaimedPi := filepath.Join(home, ".pi", "agent", "sessions", "proj", "s2.jsonl")
	writeFile(t, claimedPi, `{"id":"m1","timestamp":"2026-11-30T20:25:00Z","message":{"model":"anthropic/claude-opus-5-5","usage":{"input":10,"output":40,"cacheRead":200,"cacheWrite":50,"reasoning":12,"totalTokens":300,"cost":{"total":0.15}}}}
`)
	writeFile(t, unclaimedPi, `{"id":"m2","timestamp":"2026-11-30T20:26:00Z","message":{"model":"anthropic/claude-opus-5-5","usage":{"input":999,"output":999,"cacheRead":0,"cacheWrite":0,"totalTokens":1998}}}
`)

	// 3. Standalone agy transcript (separate id: antigravity)
	agPath := filepath.Join(
		home, ".gemini", "antigravity", "brain", "ag-1", ".system_generated", "logs", "transcript.jsonl",
	)
	writeFile(t, agPath, `{"step_index":0,"created_at":"2026-11-30T19:00:00Z","model":"gemini-4-neon-xhigh","input_tokens":50,"cache_read_tokens":450,"output_tokens":25}
`)

	// 4. ~/.claude/projects must never be scanned
	claudePath := filepath.Join(home, ".claude", "projects", "p", "c.jsonl")
	writeFile(t, claudePath, `{"step_index":0,"created_at":"2026-11-30T20:00:00Z","model":"claude-opus-5","input_tokens":50000,"output_tokens":1000}
`)

	c := newCodingCollector(home)
	c.ledgerPath = filepath.Join(home, "ledger.json")
	c.piLister = func(context.Context, string) []string { return []string{claimedPi} }

	got := c.collect(context.Background(), now)
	if got == nil || got.Usage == nil || got.Activity == nil || got.Buckets == nil {
		t.Fatalf("expected all three coding modules, got %+v", got)
	}
	if len(got.Usage.Agents) != 2 {
		t.Fatalf("expected 2 agents (t3code, antigravity), got %d", len(got.Usage.Agents))
	}

	t3 := got.Usage.Agents[0]
	if t3.ID != "t3code" || *t3.SessionCount != 2 {
		t.Fatalf("t3code agent mismatch: %+v", t3)
	}
	if len(t3.Days) != 1 || t3.Days[0].Date != "2026-12-01" {
		t.Fatalf("t3code days mismatch: %+v", t3.Days)
	}
	// Total = (100+900+50) + (20+80+10) + 300 = 1460
	if t3.Days[0].TotalTokens != 1460 || t3.Days[0].ReasoningTokens != 12 {
		t.Fatalf("t3code day tokens mismatch: %+v", t3.Days[0])
	}
	// Unpriced Antigravity step marks costComplete=false while Pi cost is preserved.
	if t3.Days[0].CostComplete || t3.Days[0].APIEquivalentCostUSD != 0.15 {
		t.Fatalf("t3code cost mismatch: %+v", t3.Days[0])
	}

	ag := got.Usage.Agents[1]
	if ag.ID != "antigravity" || *ag.SessionCount != 1 || ag.Days[0].TotalTokens != 525 {
		t.Fatalf("antigravity mismatch: %+v", ag)
	}

	// Verify activity latest model for t3code is stripped of provider prefix (claude-opus-5-5 at 20:25Z).
	if deref(got.Activity.Agents[0].Model) != "claude-opus-5-5" {
		t.Fatalf("expected latest model claude-opus-5-5, got %q", deref(got.Activity.Agents[0].Model))
	}

	// Verify buckets alignment and window count (19:00, 20:10, 20:20, 20:25 = 4 buckets)
	if len(got.Buckets.Windows) != 4 {
		t.Fatalf("expected 4 five-minute windows, got %d", len(got.Buckets.Windows))
	}
	for _, w := range got.Buckets.Windows {
		if w.From%codingBucketMs != 0 {
			t.Fatalf("window not aligned to 5m: %d", w.From)
		}
	}

	// Verify encodeReport includes coding modules when present and omits when nil.
	withCoding, err := encodeReport(nil, now, got)
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(withCoding, &parsed); err != nil {
		t.Fatal(err)
	}
	mods := parsed["modules"].(map[string]any)
	if mods["codingUsage"] == nil || mods["codingActivity"] == nil || mods["codingTokenBuckets"] == nil {
		t.Fatalf("expected coding modules in envelope: %s", withCoding)
	}
}

func TestCodingCollectorPreservesHistoryAfterSessionLogDeletion(t *testing.T) {
	home := t.TempDir()
	ledgerPath := filepath.Join(home, "ledger.json")
	monPath := filepath.Join(
		home, ".t3", "userdata", "providers", "antigravity", "h1",
		"antigravity-acp", "brain", "conv-mon", ".system_generated", "logs", "transcript.jsonl",
	)
	tuePath := filepath.Join(
		home, ".t3", "userdata", "providers", "antigravity", "h1",
		"antigravity-acp", "brain", "conv-tue", ".system_generated", "logs", "transcript.jsonl",
	)
	writeFile(t, monPath, `{"step_index":0,"created_at":"2026-11-30T04:00:00Z","model":"gemini-4-neon-high","input_tokens":100000,"cache_read_tokens":900000,"output_tokens":0}
`)
	writeFile(t, tuePath, `{"step_index":0,"created_at":"2026-12-01T04:00:00Z","model":"gemini-4-neon-high","input_tokens":200000,"cache_read_tokens":1800000,"output_tokens":0}
`)

	now1 := time.Date(2026, 12, 1, 13, 0, 0, 0, siteLocation)
	c1 := newCodingCollector(home)
	c1.ledgerPath = ledgerPath
	c1.piLister = nil
	r1 := c1.collect(context.Background(), now1)
	if r1 == nil || len(r1.Usage.Agents) != 1 || *r1.Usage.Agents[0].SessionCount != 2 || len(r1.Usage.Agents[0].Days) != 2 {
		t.Fatalf("round 1 mismatch: %+v", r1)
	}

	// Delete Monday's transcript and restart with a fresh collector instance.
	if err := os.Remove(monPath); err != nil {
		t.Fatal(err)
	}
	c2 := newCodingCollector(home)
	c2.ledgerPath = ledgerPath
	c2.piLister = nil
	r2 := c2.collect(context.Background(), now1.Add(time.Minute))
	if r2 == nil || len(r2.Usage.Agents) != 1 {
		t.Fatalf("round 2 missing t3code: %+v", r2)
	}
	t3 := r2.Usage.Agents[0]
	if *t3.SessionCount != 2 || len(t3.Days) != 2 {
		t.Fatalf("history dropped after deleting Monday log: sessions=%d days=%+v", *t3.SessionCount, t3.Days)
	}
	if t3.Days[0].Date != "2026-11-30" || t3.Days[0].TotalTokens != 1_000_000 ||
		t3.Days[1].Date != "2026-12-01" || t3.Days[1].TotalTokens != 2_000_000 {
		t.Fatalf("preserved day totals mismatch: %+v", t3.Days)
	}
}

func TestCodingCollectorPreservesRecentPulseBucketsAfterDeletion(t *testing.T) {
	home := t.TempDir()
	ledgerPath := filepath.Join(home, "ledger.json")
	s1Path := filepath.Join(
		home, ".t3", "userdata", "providers", "antigravity", "h1",
		"antigravity-acp", "brain", "conv-1005", ".system_generated", "logs", "transcript.jsonl",
	)
	s2Path := filepath.Join(
		home, ".t3", "userdata", "providers", "antigravity", "h1",
		"antigravity-acp", "brain", "conv-1015", ".system_generated", "logs", "transcript.jsonl",
	)
	// Both sessions fall within the 24h Pulse window (10:05 and 10:15 CST).
	writeFile(t, s1Path, `{"step_index":0,"created_at":"2026-12-01T02:05:10Z","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":90000,"output_tokens":0}
`)
	writeFile(t, s2Path, `{"step_index":0,"created_at":"2026-12-01T02:15:10Z","model":"gemini-4-neon-high","input_tokens":20000,"cache_read_tokens":180000,"output_tokens":0}
`)

	now1 := time.Date(2026, 12, 1, 11, 0, 0, 0, siteLocation)
	c1 := newCodingCollector(home)
	c1.ledgerPath = ledgerPath
	c1.piLister = nil
	r1 := c1.collect(context.Background(), now1)
	if r1 == nil || len(r1.Buckets.Windows) != 2 {
		t.Fatalf("expected 2 pulse windows before deletion, got %+v", r1)
	}

	// Delete the 10:05 session while still inside the 24h window.
	if err := os.Remove(s1Path); err != nil {
		t.Fatal(err)
	}
	c2 := newCodingCollector(home)
	c2.ledgerPath = ledgerPath
	c2.piLister = nil
	r2 := c2.collect(context.Background(), now1.Add(5*time.Minute))
	if r2 == nil || len(r2.Buckets.Windows) != 2 {
		t.Fatalf("expected 2 pulse windows preserved after deleting recent log, got %+v", r2.Buckets)
	}
	var sumTokens int64
	for _, w := range r2.Buckets.Windows {
		for _, a := range w.Agents {
			sumTokens += a.InputTokens + a.CacheReadTokens
		}
	}
	if sumTokens != 300_000 {
		t.Fatalf("expected 300000 tokens across preserved windows, got %d", sumTokens)
	}

	// Once 25h have elapsed, stale persisted buckets are pruned from both report and ledger.
	r3 := c2.collect(context.Background(), now1.Add(25*time.Hour))
	if r3 == nil || len(r3.Buckets.Windows) != 0 {
		t.Fatalf("expected 0 pulse windows after 25h, got %+v", r3.Buckets)
	}
}

func TestQueryT3PiSessionPathsWithSQLite(t *testing.T) {
	if _, err := exec.LookPath("sqlite3"); err != nil {
		t.Skip("sqlite3 not installed")
	}
	home := t.TempDir()
	piFile := filepath.Join(home, ".pi", "agent", "sessions", "proj", "s1.jsonl")
	writeFile(t, piFile, `{"id":"1"}`)
	dbPath := filepath.Join(home, ".t3", "userdata", "statev2.sqlite")
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	sql := `CREATE TABLE orchestration_v2_projection_provider_threads (driver TEXT, payload_json TEXT);
INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pi', '{"nativeThreadRef":{"nativeId":"` + piFile + `"}}');
INSERT INTO orchestration_v2_projection_provider_threads VALUES ('antigravity', '{"nativeThreadRef":{"nativeId":"/ignored"}}');`
	if out, err := exec.Command("sqlite3", dbPath, sql).CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 setup failed: %v: %s", err, out)
	}
	paths := queryT3PiSessionPaths(context.Background(), home)
	if len(paths) != 1 || paths[0] != piFile {
		t.Fatalf("expected [%s], got %v", piFile, paths)
	}
}
