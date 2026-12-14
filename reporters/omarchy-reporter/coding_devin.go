package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type devinDBStamp struct {
	dbMod   int64
	dbSize  int64
	walMod  int64
	walSize int64
}

type devinSessionRecord struct {
	sessionID string
	hasT3Tag  bool
	events    []tokenEvent
}

type cachedDevinDB struct {
	stamp    devinDBStamp
	sessions []devinSessionRecord
}

func queryT3DevinSessionIDs(ctx context.Context, homeDir string) map[string]bool {
	dbPath := filepath.Join(homeDir, ".t3", "userdata", "statev2.sqlite")
	if _, err := os.Stat(dbPath); err != nil {
		return nil
	}
	qctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(
		qctx,
		"sqlite3",
		"-readonly",
		dbPath,
		"SELECT DISTINCT json_extract(payload_json, '$.nativeThreadRef.nativeId') FROM orchestration_v2_projection_provider_threads WHERE driver='acpRegistry' AND json_extract(payload_json, '$.providerInstanceId') LIKE '%devin%'",
	)
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	ids := map[string]bool{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		id := strings.TrimSpace(sc.Text())
		if id != "" {
			ids[id] = true
		}
	}
	return ids
}

func devinOtlpEnabled(homeDir string) bool {
	cfgPath := filepath.Join(homeDir, ".config", "devin", "config.json")
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		return false
	}
	var cfg struct {
		Otel *struct {
			Enabled         bool   `json:"enabled"`
			MetricsEndpoint string `json:"metrics_endpoint"`
		} `json:"otel"`
	}
	if json.Unmarshal(raw, &cfg) != nil || cfg.Otel == nil {
		return false
	}
	return cfg.Otel.Enabled && strings.Contains(cfg.Otel.MetricsEndpoint, "homepage.lyjw.llc")
}

func normalizeDevinModelLabel(label string) string {
	s := strings.ToLower(strings.TrimSpace(label))
	if s == "" {
		return ""
	}
	var b strings.Builder
	prevDash := false
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevDash = false
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
		}
	}
	return strings.TrimRight(b.String(), "-")
}

func extractDevinDimensionModel(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw[0] != '[' {
		return ""
	}
	var dims []struct {
		UID  string `json:"uid"`
		Kind *struct {
			Metric *struct {
				Value any `json:"value"`
			} `json:"Metric"`
		} `json:"kind"`
	}
	if json.Unmarshal([]byte(raw), &dims) != nil {
		return ""
	}
	for _, d := range dims {
		if d.UID == "model" && d.Kind != nil && d.Kind.Metric != nil {
			if s, ok := d.Kind.Metric.Value.(string); ok {
				return normalizeDevinModelLabel(s)
			}
		}
	}
	return ""
}

func statDevinDB(dbPath string) (devinDBStamp, bool) {
	info, err := os.Stat(dbPath)
	if err != nil || info.IsDir() {
		return devinDBStamp{}, false
	}
	stamp := devinDBStamp{
		dbMod:  info.ModTime().UnixNano(),
		dbSize: info.Size(),
	}
	if walInfo, err := os.Stat(dbPath + "-wal"); err == nil && !walInfo.IsDir() {
		stamp.walMod = walInfo.ModTime().UnixNano()
		stamp.walSize = walInfo.Size()
	}
	return stamp, true
}

const devinSessionsQuery = `
WITH t3_sessions AS (
  SELECT DISTINCT session_id FROM message_nodes WHERE chat_message LIKE '%<t3_code_instructions>%'
)
SELECT
  m.session_id AS session_id,
  COALESCE(s.model, '') AS session_model,
  COALESCE(json_extract(m.chat_message, '$.metadata.created_at'), '') AS ts_iso,
  m.created_at AS created_at,
  COALESCE(json_extract(m.chat_message, '$.metadata.request_id'), '') AS request_id,
  m.node_id AS node_id,
  COALESCE(CAST(json_extract(m.chat_message, '$.metadata.metrics.input_tokens') AS INTEGER), 0) AS input_tokens,
  COALESCE(CAST(json_extract(m.chat_message, '$.metadata.metrics.output_tokens') AS INTEGER), 0) AS output_tokens,
  COALESCE(CAST(json_extract(m.chat_message, '$.metadata.metrics.cache_read_tokens') AS INTEGER), 0) AS cache_read_tokens,
  COALESCE(CAST(json_extract(m.chat_message, '$.metadata.metrics.cache_creation_tokens') AS INTEGER), 0) AS cache_creation_tokens,
  CASE WHEN COALESCE(s.model, '') = '' THEN COALESCE(json_extract(m.chat_message, '$.metadata.response_dimensions'), '') ELSE '' END AS response_dimensions,
  CASE WHEN t3.session_id IS NOT NULL THEN 1 ELSE 0 END AS has_t3_tag
FROM message_nodes m
JOIN sessions s ON s.id = m.session_id
LEFT JOIN t3_sessions t3 ON t3.session_id = m.session_id
WHERE json_extract(m.chat_message, '$.metadata.metrics') IS NOT NULL
ORDER BY m.session_id, m.node_id
`

func queryDevinSessionsDB(ctx context.Context, dbPath string) ([]devinSessionRecord, bool) {
	qctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(qctx, "sqlite3", "-readonly", "-cmd", ".timeout 2000", "-json", dbPath, devinSessionsQuery)
	out, err := cmd.Output()
	if err != nil {
		return nil, false
	}
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return nil, true
	}
	var rows []struct {
		SessionID          string `json:"session_id"`
		SessionModel       string `json:"session_model"`
		TsISO              string `json:"ts_iso"`
		CreatedAt          int64  `json:"created_at"`
		RequestID          string `json:"request_id"`
		NodeID             int64  `json:"node_id"`
		InputTokens        int64  `json:"input_tokens"`
		OutputTokens       int64  `json:"output_tokens"`
		CacheReadTokens    int64  `json:"cache_read_tokens"`
		CacheCreationTokens int64 `json:"cache_creation_tokens"`
		ResponseDimensions string `json:"response_dimensions"`
		HasT3Tag           int    `json:"has_t3_tag"`
	}
	if err := json.Unmarshal(trimmed, &rows); err != nil {
		return nil, false
	}

	bySession := map[string]*devinSessionRecord{}
	seenReqBySession := map[string]map[string]bool{}
	for _, r := range rows {
		sid := strings.TrimSpace(r.SessionID)
		if sid == "" {
			continue
		}
		if r.InputTokens < 0 || r.OutputTokens < 0 || r.CacheReadTokens < 0 || r.CacheCreationTokens < 0 {
			continue
		}
		// Devin CLI metrics.input_tokens is already uncached input (input + cache_read + cache_creation == context_input_tokens).
		tot := r.InputTokens + r.OutputTokens + r.CacheReadTokens + r.CacheCreationTokens
		if tot <= 0 {
			continue
		}
		seen := seenReqBySession[sid]
		if seen == nil {
			seen = map[string]bool{}
			seenReqBySession[sid] = seen
		}
		dedupKey := strings.TrimSpace(r.RequestID)
		if dedupKey == "" {
			dedupKey = fmt.Sprintf("node:%d", r.NodeID)
		}
		if seen[dedupKey] {
			continue
		}
		tsMs, ok := parseTimestampMs(r.TsISO)
		if !ok {
			if r.CreatedAt > 1e12 {
				tsMs = r.CreatedAt
				ok = true
			} else if r.CreatedAt > 0 {
				tsMs = r.CreatedAt * 1000
				ok = true
			}
		}
		if !ok {
			continue
		}
		seen[dedupKey] = true

		model := stripProviderPrefix(r.SessionModel)
		if model == "" {
			model = extractDevinDimensionModel(r.ResponseDimensions)
		}

		rec := bySession[sid]
		if rec == nil {
			rec = &devinSessionRecord{sessionID: sid, hasT3Tag: r.HasT3Tag != 0}
			bySession[sid] = rec
		} else if r.HasT3Tag != 0 {
			rec.hasT3Tag = true
		}
		rec.events = append(rec.events, tokenEvent{
			tsMs:          tsMs,
			model:         model,
			inputTokens:   r.InputTokens,
			outputTokens:  r.OutputTokens,
			cacheRead:     r.CacheReadTokens,
			cacheCreation: r.CacheCreationTokens,
			totalTokens:   tot,
			costUSD:       0,
			costKnown:     false,
		})
	}

	outSessions := make([]devinSessionRecord, 0, len(bySession))
	for _, rec := range bySession {
		if len(rec.events) > 0 {
			outSessions = append(outSessions, *rec)
		}
	}
	sort.Slice(outSessions, func(i, j int) bool { return outSessions[i].sessionID < outSessions[j].sessionID })
	return outSessions, true
}

func (c *codingCollector) readDevinSessionsCached(ctx context.Context, dbPath string) []devinSessionRecord {
	stamp, ok := statDevinDB(dbPath)
	if !ok {
		return nil
	}
	c.mu.Lock()
	if c.devinCache != nil && c.devinCache.stamp == stamp {
		cached := c.devinCache.sessions
		c.mu.Unlock()
		return cached
	}
	c.mu.Unlock()

	sessions, ok := queryDevinSessionsDB(ctx, dbPath)
	if !ok {
		c.mu.Lock()
		var fallback []devinSessionRecord
		if c.devinCache != nil {
			fallback = c.devinCache.sessions
		}
		c.mu.Unlock()
		return fallback
	}

	c.mu.Lock()
	c.devinCache = &cachedDevinDB{stamp: stamp, sessions: sessions}
	c.mu.Unlock()
	return sessions
}

func (c *codingCollector) scanDevinSessions(ctx context.Context) (t3Scans, standaloneScans []sessionScan) {
	if devinOtlpEnabled(c.homeDir) {
		return nil, nil
	}
	dbPath := filepath.Join(c.homeDir, ".local", "share", "devin", "cli", "sessions.db")
	sessions := c.readDevinSessionsCached(ctx, dbPath)
	if len(sessions) == 0 {
		return nil, nil
	}
	var t3DevinIDs map[string]bool
	if c.devinLister != nil {
		t3DevinIDs = c.devinLister(ctx, c.homeDir)
	}
	for _, rec := range sessions {
		scan := sessionScan{
			key:    "devin:" + rec.sessionID,
			path:   dbPath + "#" + rec.sessionID,
			events: rec.events,
		}
		if t3DevinIDs[rec.sessionID] || rec.hasT3Tag {
			t3Scans = append(t3Scans, scan)
		} else {
			standaloneScans = append(standaloneScans, scan)
		}
	}
	return t3Scans, standaloneScans
}
