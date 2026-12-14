package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type codexTranscript struct {
	sessionID  string
	originator string
	events     []tokenEvent
}

type cachedCodexTranscript struct {
	modTime    int64
	size       int64
	transcript codexTranscript
}

type codexTokenUsage struct {
	Input       int64 `json:"input_tokens"`
	CachedInput int64 `json:"cached_input_tokens"`
	CacheWrite  int64 `json:"cache_write_input_tokens"`
	Output      int64 `json:"output_tokens"`
	Reasoning   int64 `json:"reasoning_output_tokens"`
	TotalTokens int64 `json:"total_tokens"`
}

func queryT3CodexSessionIDs(ctx context.Context, homeDir string) map[string]bool {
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
		"SELECT DISTINCT json_extract(payload_json, '$.nativeThreadRef.nativeId') FROM orchestration_v2_projection_provider_threads WHERE driver='codex'",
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

func listCodexRolloutPaths(homeDir string) []string {
	type filePick struct {
		path    string
		size    int64
		modTime int64
	}
	byBase := map[string]filePick{}
	roots := []string{
		filepath.Join(homeDir, ".codex", "sessions"),
		filepath.Join(homeDir, ".codex", "archived_sessions"),
	}
	for _, root := range roots {
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return nil
			}
			base := d.Name()
			cand := filePick{path: p, size: info.Size(), modTime: info.ModTime().UnixNano()}
			if cur, exists := byBase[base]; !exists || cand.size > cur.size || (cand.size == cur.size && cand.modTime > cur.modTime) {
				byBase[base] = cand
			}
			return nil
		})
	}
	paths := make([]string, 0, len(byBase))
	for _, pick := range byBase {
		paths = append(paths, pick.path)
	}
	sort.Strings(paths)
	return paths
}

func buildCodexTokenEvent(tsMs int64, model string, u *codexTokenUsage) (tokenEvent, bool) {
	if u == nil {
		return tokenEvent{}, false
	}
	if u.Input < 0 || u.Output < 0 || u.CachedInput < 0 || u.CacheWrite < 0 {
		return tokenEvent{}, false
	}
	// Skip post-compaction context-size snapshots that carry no actual token usage.
	if u.Input+u.Output == 0 {
		return tokenEvent{}, false
	}
	// Codex input_tokens includes cached_input_tokens (matching CodingTokenScanner.swift).
	if u.Input < u.CachedInput {
		return tokenEvent{}, false
	}
	inp := u.Input - u.CachedInput
	if u.CacheWrite > 0 && inp >= u.CacheWrite && u.Input+u.Output == u.TotalTokens {
		inp -= u.CacheWrite
	}
	reas := u.Reasoning
	if reas < 0 {
		reas = 0
	}
	if reas > u.Output {
		reas = u.Output
	}
	classified := inp + u.Output + u.CachedInput + u.CacheWrite
	tot := u.TotalTokens
	if tot < classified {
		tot = classified
	}
	if tot <= 0 {
		return tokenEvent{}, false
	}
	return tokenEvent{
		tsMs:          tsMs,
		model:         model,
		inputTokens:   inp,
		outputTokens:  u.Output,
		cacheRead:     u.CachedInput,
		cacheCreation: u.CacheWrite,
		reasoning:     reas,
		totalTokens:   tot,
		costUSD:       0,
		costKnown:     false,
	}, true
}

func parseCodexTranscript(path string) codexTranscript {
	f, err := os.Open(path)
	if err != nil {
		return codexTranscript{}
	}
	defer f.Close()

	var (
		tr              codexTranscript
		currentModel    string
		hasParent       bool
		seenTaskStarted bool
		hasLastTotal    bool
		lastTotal       int64
		seenRespIDs     = map[string]bool{}
		turEvents       []tokenEvent
		tcEvents        []tokenEvent
	)

	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			line = bytes.TrimSpace(line)
			if len(line) > 0 && line[0] == '{' {
				var env struct {
					Timestamp any             `json:"timestamp"`
					Type      string          `json:"type"`
					Payload   json.RawMessage `json:"payload"`
				}
				if json.Unmarshal(line, &env) == nil && len(env.Payload) > 0 {
					switch env.Type {
					case "session_meta":
						var meta struct {
							ID             string `json:"id"`
							SessionID      string `json:"session_id"`
							Originator     string `json:"originator"`
							ParentThreadID string `json:"parent_thread_id"`
							ForkedFromID   string `json:"forked_from_id"`
						}
						if json.Unmarshal(env.Payload, &meta) == nil {
							if tr.sessionID == "" {
								if meta.ID != "" {
									tr.sessionID = strings.TrimSpace(meta.ID)
								} else if meta.SessionID != "" {
									tr.sessionID = strings.TrimSpace(meta.SessionID)
								}
							}
							if tr.originator == "" && meta.Originator != "" {
								tr.originator = strings.TrimSpace(meta.Originator)
							}
							if meta.ParentThreadID != "" || meta.ForkedFromID != "" {
								hasParent = true
							}
						}
					case "turn_context":
						var tc struct {
							Model string `json:"model"`
						}
						if json.Unmarshal(env.Payload, &tc) == nil {
							if m := stripProviderPrefix(tc.Model); m != "" {
								currentModel = m
							}
						}
					case "token_usage_record":
						var rec struct {
							ResponseID string           `json:"response_id"`
							Usage      *codexTokenUsage `json:"usage"`
						}
						if json.Unmarshal(env.Payload, &rec) == nil && rec.Usage != nil {
							if rec.ResponseID != "" && seenRespIDs[rec.ResponseID] {
								goto nextCodex
							}
							tsMs, ok := parseTimestampMs(env.Timestamp)
							if !ok {
								goto nextCodex
							}
							ev, ok := buildCodexTokenEvent(tsMs, currentModel, rec.Usage)
							if !ok {
								goto nextCodex
							}
							if rec.ResponseID != "" {
								seenRespIDs[rec.ResponseID] = true
							}
							turEvents = append(turEvents, ev)
						}
					case "event_msg":
						var msg struct {
							Type           string `json:"type"`
							ThreadSettings *struct {
								Model string `json:"model"`
							} `json:"thread_settings"`
							Info *struct {
								Total *codexTokenUsage `json:"total_token_usage"`
								Last  *codexTokenUsage `json:"last_token_usage"`
							} `json:"info"`
						}
						if json.Unmarshal(env.Payload, &msg) == nil {
							switch msg.Type {
							case "task_started":
								seenTaskStarted = true
							case "thread_settings_applied":
								if currentModel == "" && msg.ThreadSettings != nil {
									if m := stripProviderPrefix(msg.ThreadSettings.Model); m != "" {
										currentModel = m
									}
								}
							case "token_count":
								if msg.Info == nil || msg.Info.Total == nil || msg.Info.Last == nil {
									goto nextCodex
								}
								ttot := msg.Info.Total.TotalTokens
								if hasLastTotal && ttot == lastTotal {
									goto nextCodex
								}
								// Forked/resumed Codex rollouts replay the parent thread's last token_count
								// before the first task_started; record its cumulative watermark without counting it.
								isParentReplay := !hasLastTotal && !seenTaskStarted && (hasParent || ttot > msg.Info.Last.TotalTokens)
								hasLastTotal = true
								lastTotal = ttot
								if isParentReplay {
									goto nextCodex
								}
								tsMs, ok := parseTimestampMs(env.Timestamp)
								if !ok {
									goto nextCodex
								}
								if ev, ok := buildCodexTokenEvent(tsMs, currentModel, msg.Info.Last); ok {
									tcEvents = append(tcEvents, ev)
								}
							}
						}
					}
				}
			}
		}
	nextCodex:
		if err != nil {
			break
		}
	}

	// Prefer token_usage_record (unique response_id, includes compaction calls, never replays parent state);
	// fall back to deduplicated event_msg:token_count for older Codex rollouts.
	if len(turEvents) > 0 {
		tr.events = turEvents
	} else {
		tr.events = tcEvents
	}

	firstModel := ""
	for i := range tr.events {
		if tr.events[i].model != "" {
			firstModel = tr.events[i].model
			break
		}
	}
	if firstModel != "" {
		lastModel := ""
		for i := range tr.events {
			if tr.events[i].model != "" {
				lastModel = tr.events[i].model
			} else if lastModel != "" {
				tr.events[i].pricingModel = lastModel
			} else {
				tr.events[i].pricingModel = firstModel
			}
		}
	}
	return tr
}

func (c *codingCollector) readCodexCached(path string) codexTranscript {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return codexTranscript{}
	}
	mod := info.ModTime().UnixNano()
	sz := info.Size()

	c.mu.Lock()
	if hit, ok := c.codexCache[path]; ok && hit.modTime == mod && hit.size == sz {
		c.mu.Unlock()
		return hit.transcript
	}
	c.mu.Unlock()

	tr := parseCodexTranscript(path)

	c.mu.Lock()
	if c.codexCache == nil {
		c.codexCache = map[string]cachedCodexTranscript{}
	}
	c.codexCache[path] = cachedCodexTranscript{modTime: mod, size: sz, transcript: tr}
	c.mu.Unlock()
	return tr
}

func (c *codingCollector) scanCodexSessions(ctx context.Context) (t3Scans, standaloneScans []sessionScan) {
	paths := listCodexRolloutPaths(c.homeDir)
	if len(paths) == 0 {
		return nil, nil
	}
	var t3CodexIDs map[string]bool
	if c.codexLister != nil {
		t3CodexIDs = c.codexLister(ctx, c.homeDir)
	}
	for _, p := range paths {
		tr := c.readCodexCached(p)
		if len(tr.events) == 0 {
			continue
		}
		// Key by rollout basename so archiving a file from sessions/YYYY/MM/DD/
		// to archived_sessions/ keeps the same ledger entry instead of double-counting.
		scan := sessionScan{
			key:    "codex:" + filepath.Base(p),
			path:   p,
			events: tr.events,
		}
		isT3 := (tr.sessionID != "" && t3CodexIDs[tr.sessionID]) || strings.EqualFold(tr.originator, "T3 Code")
		if isT3 {
			t3Scans = append(t3Scans, scan)
		} else {
			standaloneScans = append(standaloneScans, scan)
		}
	}
	return t3Scans, standaloneScans
}
