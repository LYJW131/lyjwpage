package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestCodingCollectorScansT3AndStandaloneDevin(t *testing.T) {
	if _, err := exec.LookPath("sqlite3"); err != nil {
		t.Skip("sqlite3 not installed")
	}
	home := t.TempDir()
	now := time.Date(2026, 12, 14, 15, 0, 0, 0, siteLocation)

	dbPath := filepath.Join(home, ".local", "share", "devin", "cli", "sessions.db")
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	sql := `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  model TEXT NOT NULL
);
CREATE TABLE message_nodes (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  node_id INTEGER NOT NULL,
  chat_message TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

INSERT INTO sessions VALUES ('corner-goal', 'swe-2-1-high');
INSERT INTO sessions VALUES ('harmless-wandflower', 'swe-2-1-xhigh');
INSERT INTO sessions VALUES ('quasar-song', 'swe-2-max');
INSERT INTO sessions VALUES ('erratic-humidity', '');

-- T3 session matched via devinLister: two rows with the same request_id must deduplicate.
INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (
  'corner-goal', 1,
  '{"role":"assistant","metadata":{"request_id":"req-1","created_at":"2026-12-14T06:00:05.123Z","metrics":{"input_tokens":3000,"output_tokens":400,"cache_read_tokens":10000,"cache_creation_tokens":0}}}',
  1797228005
);
INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (
  'corner-goal', 2,
  '{"role":"assistant","metadata":{"request_id":"req-1","created_at":"2026-12-14T06:00:05.123Z","metrics":{"input_tokens":3000,"output_tokens":400,"cache_read_tokens":10000,"cache_creation_tokens":0}}}',
  1797228005
);

-- T3 session NOT in devinLister, identified via <t3_code_instructions> tag.
INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (
  'harmless-wandflower', 1,
  '{"role":"user","content":"<t3_code_instructions>...</t3_code_instructions>","metadata":{}}',
  1797228100
);
INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (
  'harmless-wandflower', 2,
  '{"role":"assistant","metadata":{"request_id":"req-2","created_at":"2026-12-14T06:05:00Z","metrics":{"input_tokens":2000,"output_tokens":300,"cache_read_tokens":5000,"cache_creation_tokens":100}}}',
  1797228300
);

-- Standalone Devin CLI session (swe-2-max), using Unix seconds fallback for timestamp.
INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (
  'quasar-song', 1,
  '{"role":"assistant","metadata":{"request_id":"req-3","metrics":{"input_tokens":8000,"output_tokens":250,"cache_read_tokens":4000,"cache_creation_tokens":null}}}',
  1797228600
);

-- Standalone Devin CLI session with empty sessions.model, resolved from response_dimensions.
INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (
  'erratic-humidity', 1,
  '{"role":"assistant","metadata":{"request_id":"req-4","created_at":"2026-12-14T06:15:00Z","metrics":{"input_tokens":1000,"output_tokens":50,"cache_read_tokens":2000,"cache_creation_tokens":null},"response_dimensions":[{"uid":"model","kind":{"Metric":{"label":"Model","value":"SWE-2.1 High"}}}]}}',
  1797228900
);
`
	if out, err := exec.Command("sqlite3", dbPath, sql).CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 setup failed: %v: %s", err, out)
	}

	c := newCodingCollector(home)
	c.ledgerPath = filepath.Join(home, "ledger.json")
	c.piLister = nil
	c.codexLister = nil
	c.devinLister = func(context.Context, string) map[string]bool { return map[string]bool{"corner-goal": true} }
	c.pricer.onlineURL = ""

	got := c.collect(context.Background(), now)
	if got == nil || got.Usage == nil {
		t.Fatalf("expected coding modules, got %+v", got)
	}
	if len(got.Usage.Agents) != 2 {
		t.Fatalf("expected 2 agents (t3code, devin), got %d: %+v", len(got.Usage.Agents), got.Usage.Agents)
	}

	t3 := got.Usage.Agents[0]
	// corner-goal (3000+400+10000=13400) + harmless-wandflower (2000+300+5000+100=7400) = 20800
	if t3.ID != "t3code" || *t3.SessionCount != 2 || len(t3.Days) != 1 {
		t.Fatalf("t3code mismatch: %+v", t3)
	}
	td := t3.Days[0]
	if td.InputTokens != 5000 || td.OutputTokens != 700 || td.CacheReadTokens != 15000 ||
		td.CacheCreationTokens != 100 || td.TotalTokens != 20800 || td.CostComplete {
		t.Fatalf("t3code day mismatch: %+v", td)
	}

	devin := got.Usage.Agents[1]
	// quasar-song (8000+250+4000=12250, swe-2-max) + erratic-humidity (1000+50+2000=3050, swe-2-1-high) = 15300
	if devin.ID != "devin" || *devin.SessionCount != 2 || len(devin.Days) != 1 {
		t.Fatalf("devin mismatch: %+v", devin)
	}
	dd := devin.Days[0]
	if dd.InputTokens != 9000 || dd.OutputTokens != 300 || dd.CacheReadTokens != 6000 || dd.TotalTokens != 15300 {
		t.Fatalf("devin day mismatch: %+v", dd)
	}
	if len(dd.Models) != 2 || dd.Models[0].Model != "swe-2-max" || dd.Models[0].Tokens != 12250 ||
		dd.Models[1].Model != "swe-2-1-high" || dd.Models[1].Tokens != 3050 {
		t.Fatalf("devin models mismatch: %+v", dd.Models)
	}
}

func TestQueryT3DevinSessionIDsWithSQLite(t *testing.T) {
	if _, err := exec.LookPath("sqlite3"); err != nil {
		t.Skip("sqlite3 not installed")
	}
	home := t.TempDir()
	dbPath := filepath.Join(home, ".t3", "userdata", "statev2.sqlite")
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	sql := `CREATE TABLE orchestration_v2_projection_provider_threads (driver TEXT, payload_json TEXT);
INSERT INTO orchestration_v2_projection_provider_threads VALUES ('acpRegistry', '{"providerInstanceId":"acpRegistry_devin","nativeThreadRef":{"nativeId":"corner-goal"}}');
INSERT INTO orchestration_v2_projection_provider_threads VALUES ('acpRegistry', '{"providerInstanceId":"acpRegistry_other","nativeThreadRef":{"nativeId":"ignored-other"}}');
INSERT INTO orchestration_v2_projection_provider_threads VALUES ('codex', '{"providerInstanceId":"codex","nativeThreadRef":{"nativeId":"ignored-codex"}}');`
	if out, err := exec.Command("sqlite3", dbPath, sql).CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 setup failed: %v: %s", err, out)
	}
	ids := queryT3DevinSessionIDs(context.Background(), home)
	if len(ids) != 1 || !ids["corner-goal"] {
		t.Fatalf("expected {corner-goal: true}, got %v", ids)
	}
}

func TestNormalizeDevinModelLabel(t *testing.T) {
	cases := map[string]string{
		"SWE-2.1 High":   "swe-2-1-high",
		"SWE-2.1 XHigh":  "swe-2-1-xhigh",
		"SWE-2.1 Medium": "swe-2-1-medium",
		"SWE-2 Max":      "swe-2-max",
		"SWE-2 High":     "swe-2-high",
		"":               "",
	}
	for in, want := range cases {
		if got := normalizeDevinModelLabel(in); got != want {
			t.Errorf("normalizeDevinModelLabel(%q) = %q, want %q", in, got, want)
		}
	}
}
