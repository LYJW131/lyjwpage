package main

import (
	"context"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestCodingCollectorScansT3AndStandaloneCodex(t *testing.T) {
	home := t.TempDir()
	now := time.Date(2026, 12, 14, 13, 0, 0, 0, siteLocation)

	// 1. T3-claimed Pi session using gpt-6.3-astra (existing path)
	piCodexPath := filepath.Join(home, ".pi", "codex", "sessions", "2026-12-14T04-00-00Z_pi1.jsonl")
	writeFile(t, piCodexPath, `{"id":"pi-1","timestamp":"2026-12-14T04:00:00Z","message":{"model":"gpt-6.3-astra","usage":{"input":1000,"output":200,"cacheRead":9000,"cacheWrite":0,"reasoning":0,"totalTokens":10200,"cost":{"total":0.02}}}}
`)

	// 2. T3 native Codex rollout (originator="T3 Code", matched by session ID too):
	//    - Includes duplicate response_id (must deduplicate)
	//    - Includes compaction token_usage_record without event_msg:token_count (must count)
	//    - Includes duplicate event_msg:token_count & post-compaction synthetic token_count (must not double-count)
	t3CodexPath := filepath.Join(home, ".codex", "sessions", "2026", "12", "14", "rollout-2026-12-14T12-10-00-sid-t3-1.jsonl")
	writeFile(t, t3CodexPath, `{"timestamp":"2026-12-14T04:10:00Z","type":"session_meta","payload":{"id":"sid-t3-1","originator":"T3 Code"}}
{"timestamp":"2026-12-14T04:10:01Z","type":"turn_context","payload":{"model":"gpt-6.3-astra","effort":"high"}}
{"timestamp":"2026-12-14T04:10:05Z","type":"token_usage_record","payload":{"response_id":"resp_1","usage":{"input_tokens":18000,"cached_input_tokens":10000,"cache_write_input_tokens":0,"output_tokens":500,"reasoning_output_tokens":120,"total_tokens":18500}}}
{"timestamp":"2026-12-14T04:10:05Z","type":"token_usage_record","payload":{"response_id":"resp_1","usage":{"input_tokens":18000,"cached_input_tokens":10000,"cache_write_input_tokens":0,"output_tokens":500,"reasoning_output_tokens":120,"total_tokens":18500}}}
{"timestamp":"2026-12-14T04:10:06Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":18000,"cached_input_tokens":10000,"output_tokens":500,"reasoning_output_tokens":120,"total_tokens":18500},"last_token_usage":{"input_tokens":18000,"cached_input_tokens":10000,"output_tokens":500,"reasoning_output_tokens":120,"total_tokens":18500}}}}
{"timestamp":"2026-12-14T04:10:20Z","type":"token_usage_record","payload":{"response_id":"resp_compact","usage":{"input_tokens":5000,"cached_input_tokens":4000,"cache_write_input_tokens":0,"output_tokens":100,"reasoning_output_tokens":0,"total_tokens":5100}}}
{"timestamp":"2026-12-14T04:10:21Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":18000,"cached_input_tokens":10000,"output_tokens":500,"reasoning_output_tokens":120,"total_tokens":18500},"last_token_usage":{"input_tokens":0,"cached_input_tokens":0,"output_tokens":0,"reasoning_output_tokens":0,"total_tokens":2000}}}}
`)

	// 3. T3 Codex archived rollout matched only via statev2.sqlite nativeId (originator differs)
	t3ArchivedPath := filepath.Join(home, ".codex", "archived_sessions", "rollout-2026-12-13T10-00-00-sid-t3-db.jsonl")
	writeFile(t, t3ArchivedPath, `{"timestamp":"2026-12-13T02:00:00Z","type":"session_meta","payload":{"id":"sid-t3-db","originator":"codex_cli_rs"}}
{"timestamp":"2026-12-13T02:00:01Z","type":"turn_context","payload":{"model":"gpt-6.2-sol"}}
{"timestamp":"2026-12-13T02:00:10Z","type":"token_usage_record","payload":{"response_id":"resp_db_1","usage":{"input_tokens":3000,"cached_input_tokens":2000,"output_tokens":200,"reasoning_output_tokens":50,"total_tokens":3200}}}
`)

	// 4. Standalone Codex rollout (legacy format: event_msg:token_count only, forked parent replay + duplicate total)
	standalonePath := filepath.Join(home, ".codex", "sessions", "2026", "12", "14", "rollout-2026-12-14T12-20-00-sid-standalone.jsonl")
	writeFile(t, standalonePath, `{"timestamp":"2026-12-14T04:20:00Z","type":"session_meta","payload":{"id":"sid-standalone","parent_thread_id":"sid-parent","originator":"Codex Desktop"}}
{"timestamp":"2026-12-14T04:20:00Z","type":"turn_context","payload":{"model":"gpt-6.3-astra"}}
{"timestamp":"2026-12-14T04:20:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100000,"cached_input_tokens":90000,"output_tokens":1000,"total_tokens":101000},"last_token_usage":{"input_tokens":50000,"cached_input_tokens":45000,"output_tokens":500,"total_tokens":50500}}}}
{"timestamp":"2026-12-14T04:20:01Z","type":"event_msg","payload":{"type":"task_started"}}
{"timestamp":"2026-12-14T04:20:10Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":104000,"cached_input_tokens":93000,"output_tokens":1100,"total_tokens":105100},"last_token_usage":{"input_tokens":4000,"cached_input_tokens":3000,"output_tokens":100,"reasoning_output_tokens":20,"total_tokens":4100}}}}
{"timestamp":"2026-12-14T04:20:12Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":104000,"cached_input_tokens":93000,"output_tokens":1100,"total_tokens":105100},"last_token_usage":{"input_tokens":4000,"cached_input_tokens":3000,"output_tokens":100,"reasoning_output_tokens":20,"total_tokens":4100}}}}
`)

	c := newCodingCollector(home)
	c.ledgerPath = filepath.Join(home, "ledger.json")
	c.piLister = func(context.Context, string) []string { return []string{piCodexPath} }
	c.codexLister = func(context.Context, string) map[string]bool { return map[string]bool{"sid-t3-1": true, "sid-t3-db": true} }
	c.pricer.onlineURL = ""

	got := c.collect(context.Background(), now)
	if got == nil || got.Usage == nil {
		t.Fatalf("expected coding modules, got %+v", got)
	}
	if len(got.Usage.Agents) != 2 {
		t.Fatalf("expected 2 agents (t3code, codex), got %d: %+v", len(got.Usage.Agents), got.Usage.Agents)
	}

	t3 := got.Usage.Agents[0]
	if t3.ID != "t3code" || *t3.SessionCount != 3 || len(t3.Days) != 2 {
		t.Fatalf("t3code agent mismatch: %+v", t3)
	}
	// 2026-12-13: sid-t3-db -> uncached input 1000, cacheRead 2000, output 200, reasoning 50, total 3200
	d13 := t3.Days[0]
	if d13.Date != "2026-12-13" || d13.InputTokens != 1000 || d13.CacheReadTokens != 2000 ||
		d13.OutputTokens != 200 || d13.ReasoningTokens != 50 || d13.TotalTokens != 3200 || !d13.CostComplete {
		t.Fatalf("t3code 2026-12-13 mismatch: %+v", d13)
	}
	// 2026-12-14: Pi (1000/9000/200 = 10200, $0.02) + T3 Codex (8000+1000 uncached, 10000+4000 cacheRead, 500+100 output, 120 reasoning = 23600)
	// Combined: input=10000, cacheRead=23000, output=800, reasoning=120, total=33800
	// Cost for T3 Codex gpt-6.3-astra: (8000+1000)*8e-6 + (10000+4000)*4e-7 + (500+100)*4e-5 = 0.072 + 0.0056 + 0.024 = 0.1016; + Pi 0.02 = 0.1216
	d14 := t3.Days[1]
	if d14.Date != "2026-12-14" || d14.InputTokens != 10000 || d14.CacheReadTokens != 23000 ||
		d14.OutputTokens != 800 || d14.ReasoningTokens != 120 || d14.TotalTokens != 33800 {
		t.Fatalf("t3code 2026-12-14 tokens mismatch: %+v", d14)
	}
	if !d14.CostComplete || math.Abs(d14.APIEquivalentCostUSD-0.1216) > 1e-9 {
		t.Fatalf("t3code 2026-12-14 cost mismatch: cost=%v complete=%v (want 0.1216)", d14.APIEquivalentCostUSD, d14.CostComplete)
	}
	if len(d14.Models) != 1 || d14.Models[0].Model != "gpt-6.3-astra" || d14.Models[0].Tokens != 33800 {
		t.Fatalf("t3code 2026-12-14 models mismatch: %+v", d14.Models)
	}

	codex := got.Usage.Agents[1]
	if codex.ID != "codex" || *codex.SessionCount != 1 || len(codex.Days) != 1 {
		t.Fatalf("standalone codex mismatch: %+v", codex)
	}
	// Forked parent replay (50500) skipped; duplicate total skipped; only 4100 counted (input=1000, cacheRead=3000, output=100, reasoning=20)
	cd := codex.Days[0]
	if cd.InputTokens != 1000 || cd.CacheReadTokens != 3000 || cd.OutputTokens != 100 || cd.ReasoningTokens != 20 || cd.TotalTokens != 4100 {
		t.Fatalf("standalone codex day mismatch: %+v", cd)
	}
}

func TestCodingCollectorCodexArchiveMoveDoesNotDoubleCount(t *testing.T) {
	home := t.TempDir()
	ledgerPath := filepath.Join(home, "ledger.json")
	now := time.Date(2026, 12, 14, 13, 0, 0, 0, siteLocation)

	base := "rollout-2026-12-14T12-00-00-sid-move.jsonl"
	activePath := filepath.Join(home, ".codex", "sessions", "2026", "12", "14", base)
	archivedPath := filepath.Join(home, ".codex", "archived_sessions", base)
	content := `{"timestamp":"2026-12-14T04:00:00Z","type":"session_meta","payload":{"id":"sid-move","originator":"T3 Code"}}
{"timestamp":"2026-12-14T04:00:01Z","type":"turn_context","payload":{"model":"gpt-6.3-astra"}}
{"timestamp":"2026-12-14T04:00:05Z","type":"token_usage_record","payload":{"response_id":"resp_move","usage":{"input_tokens":2000,"cached_input_tokens":1000,"output_tokens":100,"total_tokens":2100}}}
`
	writeFile(t, activePath, content)

	c1 := newCodingCollector(home)
	c1.ledgerPath = ledgerPath
	c1.piLister = nil
	c1.codexLister = nil
	c1.pricer.onlineURL = ""
	r1 := c1.collect(context.Background(), now)
	if r1 == nil || len(r1.Usage.Agents) != 1 || *r1.Usage.Agents[0].SessionCount != 1 || r1.Usage.Agents[0].Days[0].TotalTokens != 2100 {
		t.Fatalf("round 1 mismatch: %+v", r1)
	}

	// Simulate Codex moving the rollout from sessions/ into archived_sessions/
	if err := os.MkdirAll(filepath.Dir(archivedPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(activePath, archivedPath); err != nil {
		t.Fatal(err)
	}

	c2 := newCodingCollector(home)
	c2.ledgerPath = ledgerPath
	c2.piLister = nil
	c2.codexLister = nil
	c2.pricer.onlineURL = ""
	r2 := c2.collect(context.Background(), now.Add(time.Minute))
	if r2 == nil || len(r2.Usage.Agents) != 1 {
		t.Fatalf("round 2 mismatch: %+v", r2)
	}
	t3 := r2.Usage.Agents[0]
	if *t3.SessionCount != 1 || t3.Days[0].TotalTokens != 2100 {
		t.Fatalf("archive move double-counted: sessions=%d total=%d", *t3.SessionCount, t3.Days[0].TotalTokens)
	}
}

func TestQueryT3CodexSessionIDsWithSQLite(t *testing.T) {
	if _, err := exec.LookPath("sqlite3"); err != nil {
		t.Skip("sqlite3 not installed")
	}
	home := t.TempDir()
	dbPath := filepath.Join(home, ".t3", "userdata", "statev2.sqlite")
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	sql := `CREATE TABLE orchestration_v2_projection_provider_threads (driver TEXT, payload_json TEXT);
INSERT INTO orchestration_v2_projection_provider_threads VALUES ('codex', '{"nativeThreadRef":{"nativeId":"sid-codex-1"}}');
INSERT INTO orchestration_v2_projection_provider_threads VALUES ('codex', '{"nativeThreadRef":{"nativeId":null}}');
INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pi', '{"nativeThreadRef":{"nativeId":"/tmp/pi.jsonl"}}');`
	if out, err := exec.Command("sqlite3", dbPath, sql).CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 setup failed: %v: %s", err, out)
	}
	ids := queryT3CodexSessionIDs(context.Background(), home)
	if len(ids) != 1 || !ids["sid-codex-1"] {
		t.Fatalf("expected {sid-codex-1: true}, got %v", ids)
	}
}
