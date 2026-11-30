package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	codingBucketMs     = 300_000
	codingBucketSpanMs = 24 * 3_600_000
	maxDayModels       = 64
	maxWindowRows      = 64
	overflowModelName  = "unknown"
)

// siteLocation matches shared/site.ts#site.timezone (Asia/Shanghai, UTC+8).
var siteLocation = time.FixedZone("Asia/Shanghai", 8*3600)

// CodingUsageReport and sibling structs match shared/coding-usage.ts.
type CodingUsageModel struct {
	Model  string `json:"model"`
	Tokens int64  `json:"tokens"`
}

type CodingUsageDay struct {
	Date                 string             `json:"date"`
	InputTokens          int64              `json:"inputTokens"`
	OutputTokens         int64              `json:"outputTokens"`
	CacheReadTokens      int64              `json:"cacheReadTokens"`
	CacheCreationTokens  int64              `json:"cacheCreationTokens"`
	ReasoningTokens      int64              `json:"reasoningTokens"`
	TotalTokens          int64              `json:"totalTokens"`
	APIEquivalentCostUSD float64            `json:"apiEquivalentCostUSD"`
	CostComplete         bool               `json:"costComplete"`
	Models               []CodingUsageModel `json:"models"`
}

type CodingUsageAgent struct {
	ID           string           `json:"id"`
	State        string           `json:"state"`
	CollectedAt  *int64           `json:"collectedAt"`
	Error        *string          `json:"error"`
	Warning      *string          `json:"warning"`
	SessionCount *int64           `json:"sessionCount"`
	Days         []CodingUsageDay `json:"days,omitempty"`
}

type CodingUsageReport struct {
	Agents []CodingUsageAgent `json:"agents"`
}

type CodingActivityAgent struct {
	ID             string  `json:"id"`
	LastActivityAt *int64  `json:"lastActivityAt"`
	Model          *string `json:"model"`
}

type CodingActivityReport struct {
	CollectedAt int64                 `json:"collectedAt"`
	Agents      []CodingActivityAgent `json:"agents"`
}

type CodingTokenBucketAgentState struct {
	ID    string `json:"id"`
	State string `json:"state"`
}

type CodingTokenBucketRow struct {
	ID                  string  `json:"id"`
	Model               *string `json:"model"`
	InputTokens         int64   `json:"inputTokens"`
	OutputTokens        int64   `json:"outputTokens"`
	CacheReadTokens     int64   `json:"cacheReadTokens"`
	CacheCreationTokens int64   `json:"cacheCreationTokens"`
	ReasoningTokens     int64   `json:"reasoningTokens"`
	EventCount          *int64  `json:"eventCount"`
}

type CodingTokenBucketWindow struct {
	From   int64                  `json:"from"`
	Agents []CodingTokenBucketRow `json:"agents"`
}

type CodingTokenBucketReport struct {
	From        int64                         `json:"from"`
	To          int64                         `json:"to"`
	CollectedAt int64                         `json:"collectedAt"`
	Agents      []CodingTokenBucketAgentState `json:"agents"`
	Windows     []CodingTokenBucketWindow     `json:"windows"`
}

type codingModules struct {
	Usage    *CodingUsageReport
	Activity *CodingActivityReport
	Buckets  *CodingTokenBucketReport
}

type tokenEvent struct {
	tsMs          int64
	model         string
	inputTokens   int64
	outputTokens  int64
	cacheRead     int64
	cacheCreation int64
	reasoning     int64
	totalTokens   int64
	costUSD       float64
	costKnown     bool
}

type cachedTranscript struct {
	modTime int64
	size    int64
	events  []tokenEvent
}

// codingCollector incrementally scans local T3 Code (Antigravity ACP + T3-claimed Pi)
// and standalone Antigravity (`agy`) JSONL transcripts without touching ~/.claude/projects
// (already covered by omarchy-otlp).
type codingCollector struct {
	homeDir   string
	piLister  func(context.Context, string) []string
	mu        sync.Mutex
	fileCache map[string]cachedTranscript
}

func newCodingCollector(homeDir string) *codingCollector {
	return &codingCollector{
		homeDir:   homeDir,
		piLister:  queryT3PiSessionPaths,
		fileCache: map[string]cachedTranscript{},
	}
}

func queryT3PiSessionPaths(ctx context.Context, homeDir string) []string {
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
		"SELECT DISTINCT json_extract(payload_json, '$.nativeThreadRef.nativeId') FROM orchestration_v2_projection_provider_threads WHERE driver='pi'",
	)
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	var paths []string
	seen := map[string]bool{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		p := strings.TrimSpace(sc.Text())
		if p == "" || seen[p] {
			continue
		}
		if _, err := os.Stat(p); err == nil {
			seen[p] = true
			paths = append(paths, p)
		}
	}
	return paths
}

func stripProviderPrefix(model string) string {
	m := strings.TrimSpace(model)
	if m == "" {
		return ""
	}
	if idx := strings.LastIndex(m, "/"); idx >= 0 && idx+1 < len(m) {
		return m[idx+1:]
	}
	return m
}

func parseTimestampMs(raw any) (int64, bool) {
	switch v := raw.(type) {
	case string:
		if v == "" {
			return 0, false
		}
		t, err := time.Parse(time.RFC3339Nano, v)
		if err != nil {
			t, err = time.Parse(time.RFC3339, v)
			if err != nil {
				return 0, false
			}
		}
		return t.UnixMilli(), true
	case float64:
		if v <= 0 {
			return 0, false
		}
		if v > 1e12 {
			return int64(v), true
		}
		return int64(v * 1000), true
	default:
		return 0, false
	}
}

func parseAntigravityTranscript(path string) []tokenEvent {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()

	var events []tokenEvent
	seenSteps := map[int]bool{}
	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			line = bytes.TrimSpace(line)
			if len(line) > 0 && line[0] == '{' {
				var row struct {
					StepIndex *int   `json:"step_index"`
					CreatedAt any    `json:"created_at"`
					Model     string `json:"model"`
					Input     int64  `json:"input_tokens"`
					Output    int64  `json:"output_tokens"`
					CacheRead int64  `json:"cache_read_tokens"`
					CacheCre  int64  `json:"cache_creation_tokens"`
					Reasoning int64  `json:"reasoning_tokens"`
					Usage     *struct {
						Input     int64 `json:"input_tokens"`
						Output    int64 `json:"output_tokens"`
						CacheRead int64 `json:"cache_read_tokens"`
						CacheCre  int64 `json:"cache_creation_tokens"`
						Reasoning int64 `json:"reasoning_tokens"`
					} `json:"usage"`
				}
				if json.Unmarshal(line, &row) == nil {
					if row.StepIndex != nil {
						if seenSteps[*row.StepIndex] {
							goto nextLine
						}
					}
					inp, out, cr, cw, reas := row.Input, row.Output, row.CacheRead, row.CacheCre, row.Reasoning
					if row.Usage != nil && inp+out+cr+cw == 0 {
						inp, out, cr, cw, reas = row.Usage.Input, row.Usage.Output, row.Usage.CacheRead, row.Usage.CacheCre, row.Usage.Reasoning
					}
					if inp < 0 || out < 0 || cr < 0 || cw < 0 {
						goto nextLine
					}
					if reas < 0 {
						reas = 0
					}
					if reas > out {
						reas = out
					}
					tot := inp + out + cr + cw
					if tot <= 0 {
						goto nextLine
					}
					tsMs, ok := parseTimestampMs(row.CreatedAt)
					if !ok {
						goto nextLine
					}
					if row.StepIndex != nil {
						seenSteps[*row.StepIndex] = true
					}
					events = append(events, tokenEvent{
						tsMs:          tsMs,
						model:         stripProviderPrefix(row.Model),
						inputTokens:   inp,
						outputTokens:  out,
						cacheRead:     cr,
						cacheCreation: cw,
						reasoning:     reas,
						totalTokens:   tot,
						costUSD:       0,
						costKnown:     false,
					})
				}
			}
		}
	nextLine:
		if err != nil {
			if err == io.EOF {
				break
			}
			break
		}
	}
	return events
}

func parsePiTranscript(path string) []tokenEvent {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()

	var events []tokenEvent
	seenIDs := map[string]bool{}
	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			line = bytes.TrimSpace(line)
			if len(line) > 0 && line[0] == '{' && bytes.Contains(line, []byte(`"usage"`)) {
				var row struct {
					ID        string `json:"id"`
					Timestamp any    `json:"timestamp"`
					Message   *struct {
						Timestamp any    `json:"timestamp"`
						Model     string `json:"model"`
						Usage     *struct {
							Input       int64 `json:"input"`
							Output      int64 `json:"output"`
							CacheRead   int64 `json:"cacheRead"`
							CacheWrite  int64 `json:"cacheWrite"`
							Reasoning   int64 `json:"reasoning"`
							TotalTokens int64 `json:"totalTokens"`
							Cost        *struct {
								Total float64 `json:"total"`
							} `json:"cost"`
						} `json:"usage"`
					} `json:"message"`
				}
				if json.Unmarshal(line, &row) == nil && row.Message != nil && row.Message.Usage != nil {
					if row.ID != "" && seenIDs[row.ID] {
						goto nextPi
					}
					u := row.Message.Usage
					if u.Input < 0 || u.Output < 0 || u.CacheRead < 0 || u.CacheWrite < 0 {
						goto nextPi
					}
					reas := u.Reasoning
					if reas < 0 {
						reas = 0
					}
					if reas > u.Output {
						reas = u.Output
					}
					classified := u.Input + u.Output + u.CacheRead + u.CacheWrite
					tot := u.TotalTokens
					if tot < classified {
						tot = classified
					}
					if tot <= 0 {
						goto nextPi
					}
					tsRaw := row.Timestamp
					if tsRaw == nil {
						tsRaw = row.Message.Timestamp
					}
					tsMs, ok := parseTimestampMs(tsRaw)
					if !ok {
						goto nextPi
					}
					if row.ID != "" {
						seenIDs[row.ID] = true
					}
					costUSD := 0.0
					costKnown := false
					if u.Cost != nil && u.Cost.Total > 0 {
						costUSD = u.Cost.Total
						costKnown = true
					}
					events = append(events, tokenEvent{
						tsMs:          tsMs,
						model:         stripProviderPrefix(row.Message.Model),
						inputTokens:   u.Input,
						outputTokens:  u.Output,
						cacheRead:     u.CacheRead,
						cacheCreation: u.CacheWrite,
						reasoning:     reas,
						totalTokens:   tot,
						costUSD:       costUSD,
						costKnown:     costKnown,
					})
				}
			}
		}
	nextPi:
		if err != nil {
			break
		}
	}
	return events
}

func (c *codingCollector) readCached(path string, parser func(string) []tokenEvent) []tokenEvent {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return nil
	}
	mod := info.ModTime().UnixNano()
	sz := info.Size()

	c.mu.Lock()
	if hit, ok := c.fileCache[path]; ok && hit.modTime == mod && hit.size == sz {
		c.mu.Unlock()
		return hit.events
	}
	c.mu.Unlock()

	events := parser(path)

	c.mu.Lock()
	c.fileCache[path] = cachedTranscript{modTime: mod, size: sz, events: events}
	c.mu.Unlock()
	return events
}

type agentCollected struct {
	id       string
	sessions int64
	events   []tokenEvent
}

func (c *codingCollector) collect(ctx context.Context, now time.Time) *codingModules {
	if c == nil || c.homeDir == "" {
		return nil
	}
	nowMs := now.UnixMilli()

	// 1. T3 Code = T3 Antigravity ACP transcripts + T3-claimed Pi sessions
	var t3Events []tokenEvent
	var t3Sessions int64
	t3AcpPaths, _ := filepath.Glob(filepath.Join(
		c.homeDir, ".t3", "userdata", "providers", "antigravity", "*",
		"antigravity-acp", "brain", "*", ".system_generated", "logs", "transcript.jsonl",
	))
	for _, p := range t3AcpPaths {
		ev := c.readCached(p, parseAntigravityTranscript)
		if len(ev) > 0 {
			t3Sessions++
			t3Events = append(t3Events, ev...)
		}
	}
	if c.piLister != nil {
		for _, p := range c.piLister(ctx, c.homeDir) {
			ev := c.readCached(p, parsePiTranscript)
			if len(ev) > 0 {
				t3Sessions++
				t3Events = append(t3Events, ev...)
			}
		}
	}

	// 2. Standalone Antigravity (`agy`) — physically isolated from T3's --gemini-dir
	var agEvents []tokenEvent
	var agSessions int64
	agGlobs := []string{
		filepath.Join(c.homeDir, ".gemini", "antigravity", "brain", "*", ".system_generated", "logs", "transcript.jsonl"),
		filepath.Join(c.homeDir, ".gemini", "antigravity-cli", "brain", "*", ".system_generated", "logs", "transcript.jsonl"),
	}
	for _, g := range agGlobs {
		matches, _ := filepath.Glob(g)
		for _, p := range matches {
			ev := c.readCached(p, parseAntigravityTranscript)
			if len(ev) > 0 {
				agSessions++
				agEvents = append(agEvents, ev...)
			}
		}
	}

	collected := []agentCollected{}
	if t3Sessions > 0 {
		collected = append(collected, agentCollected{id: "t3code", sessions: t3Sessions, events: t3Events})
	}
	if agSessions > 0 {
		collected = append(collected, agentCollected{id: "antigravity", sessions: agSessions, events: agEvents})
	}
	if len(collected) == 0 {
		return nil
	}

	usageAgents := make([]CodingUsageAgent, 0, len(collected))
	activityAgents := make([]CodingActivityAgent, 0, len(collected))
	bucketAgents := make([]CodingTokenBucketAgentState, 0, len(collected))

	bucketTo := nowMs
	bucketFrom := ((nowMs - codingBucketSpanMs) / codingBucketMs) * codingBucketMs
	if bucketFrom >= bucketTo {
		bucketFrom = bucketTo - codingBucketMs
	}

	type bucketKey struct {
		agentID string
		model   string
	}
	type bucketAgg struct {
		in, out, cr, cw, reas, count int64
	}
	windowsMap := map[int64]map[bucketKey]*bucketAgg{}

	for _, item := range collected {
		daysMap := map[string]*dayAgg{}
		var latestTs int64
		var latestModel string

		for _, ev := range item.events {
			if ev.tsMs > nowMs+60_000 {
				continue
			}
			dateStr := time.UnixMilli(ev.tsMs).In(siteLocation).Format("2006-01-02")
			da := daysMap[dateStr]
			if da == nil {
				da = &dayAgg{costComplete: true, models: map[string]int64{}}
				daysMap[dateStr] = da
			}
			da.inputTokens += ev.inputTokens
			da.outputTokens += ev.outputTokens
			da.cacheRead += ev.cacheRead
			da.cacheCreation += ev.cacheCreation
			da.reasoning += ev.reasoning
			da.totalTokens += ev.totalTokens
			if ev.costKnown {
				da.costUSD += ev.costUSD
			} else if ev.totalTokens > 0 {
				da.costComplete = false
			}
			mName := ev.model
			if mName == "" {
				mName = overflowModelName
			}
			da.models[mName] += ev.totalTokens

			if ev.tsMs > latestTs {
				latestTs = ev.tsMs
				if ev.model != "" {
					latestModel = ev.model
				}
			}

			if ev.tsMs >= bucketFrom && ev.tsMs < bucketTo {
				winStart := (ev.tsMs / codingBucketMs) * codingBucketMs
				wm := windowsMap[winStart]
				if wm == nil {
					wm = map[bucketKey]*bucketAgg{}
					windowsMap[winStart] = wm
				}
				bk := bucketKey{agentID: item.id, model: ev.model}
				agg := wm[bk]
				if agg == nil {
					agg = &bucketAgg{}
					wm[bk] = agg
				}
				agg.in += ev.inputTokens
				agg.out += ev.outputTokens
				agg.cr += ev.cacheRead
				agg.cw += ev.cacheCreation
				agg.reas += ev.reasoning
				agg.count++
			}
		}

		days := buildUsageDays(daysMap)
		collectedAt := nowMs
		sess := item.sessions
		usageAgents = append(usageAgents, CodingUsageAgent{
			ID:           item.id,
			State:        "ok",
			CollectedAt:  &collectedAt,
			SessionCount: &sess,
			Days:         days,
		})

		var lastAct *int64
		if latestTs > 0 {
			v := latestTs
			lastAct = &v
		}
		activityAgents = append(activityAgents, CodingActivityAgent{
			ID:             item.id,
			LastActivityAt: lastAct,
			Model:          optional(latestModel),
		})
		bucketAgents = append(bucketAgents, CodingTokenBucketAgentState{
			ID:    item.id,
			State: "ok",
		})
	}

	winStarts := make([]int64, 0, len(windowsMap))
	for ws := range windowsMap {
		winStarts = append(winStarts, ws)
	}
	sort.Slice(winStarts, func(i, j int) bool { return winStarts[i] < winStarts[j] })

	windows := make([]CodingTokenBucketWindow, 0, len(winStarts))
	for _, ws := range winStarts {
		wm := windowsMap[ws]
		rows := make([]CodingTokenBucketRow, 0, len(wm))
		for bk, agg := range wm {
			cnt := agg.count
			rows = append(rows, CodingTokenBucketRow{
				ID:                  bk.agentID,
				Model:               optional(bk.model),
				InputTokens:         agg.in,
				OutputTokens:        agg.out,
				CacheReadTokens:     agg.cr,
				CacheCreationTokens: agg.cw,
				ReasoningTokens:     agg.reas,
				EventCount:          &cnt,
			})
		}
		rows = capWindowRows(rows)
		windows = append(windows, CodingTokenBucketWindow{
			From:   ws,
			Agents: rows,
		})
	}

	return &codingModules{
		Usage: &CodingUsageReport{Agents: usageAgents},
		Activity: &CodingActivityReport{
			CollectedAt: nowMs,
			Agents:      activityAgents,
		},
		Buckets: &CodingTokenBucketReport{
			From:        bucketFrom,
			To:          bucketTo,
			CollectedAt: nowMs,
			Agents:      bucketAgents,
			Windows:     windows,
		},
	}
}

type dayAgg struct {
	inputTokens   int64
	outputTokens  int64
	cacheRead     int64
	cacheCreation int64
	reasoning     int64
	totalTokens   int64
	costUSD       float64
	costComplete  bool
	models        map[string]int64
}

func buildUsageDays(daysMap map[string]*dayAgg) []CodingUsageDay {
	dates := make([]string, 0, len(daysMap))
	for d := range daysMap {
		dates = append(dates, d)
	}
	sort.Strings(dates)

	days := make([]CodingUsageDay, 0, len(dates))
	for _, d := range dates {
		da := daysMap[d]
		models := make([]CodingUsageModel, 0, len(da.models))
		for m, tok := range da.models {
			if tok > 0 {
				models = append(models, CodingUsageModel{Model: m, Tokens: tok})
			}
		}
		sort.Slice(models, func(i, j int) bool {
			if models[i].Tokens != models[j].Tokens {
				return models[i].Tokens > models[j].Tokens
			}
			return models[i].Model < models[j].Model
		})
		if len(models) > maxDayModels {
			kept := models[:maxDayModels-1]
			var overflow int64
			for _, m := range models[maxDayModels-1:] {
				overflow += m.Tokens
			}
			merged := false
			for i := range kept {
				if kept[i].Model == overflowModelName {
					kept[i].Tokens += overflow
					merged = true
					break
				}
			}
			if !merged {
				kept = append(kept, CodingUsageModel{Model: overflowModelName, Tokens: overflow})
			}
			models = kept
		}
		days = append(days, CodingUsageDay{
			Date:                 d,
			InputTokens:          da.inputTokens,
			OutputTokens:         da.outputTokens,
			CacheReadTokens:      da.cacheRead,
			CacheCreationTokens:  da.cacheCreation,
			ReasoningTokens:      da.reasoning,
			TotalTokens:          da.totalTokens,
			APIEquivalentCostUSD: da.costUSD,
			CostComplete:         da.costComplete,
			Models:               models,
		})
	}
	return days
}

func capWindowRows(rows []CodingTokenBucketRow) []CodingTokenBucketRow {
	rowTotal := func(r CodingTokenBucketRow) int64 {
		return r.InputTokens + r.OutputTokens + r.CacheReadTokens + r.CacheCreationTokens
	}
	sort.Slice(rows, func(i, j int) bool {
		ti, tj := rowTotal(rows[i]), rowTotal(rows[j])
		if ti != tj {
			return ti > tj
		}
		if rows[i].ID != rows[j].ID {
			return rows[i].ID < rows[j].ID
		}
		return deref(rows[i].Model) < deref(rows[j].Model)
	})
	if len(rows) <= maxWindowRows {
		return rows
	}
	kept := append([]CodingTokenBucketRow{}, rows[:maxWindowRows-1]...)
	overflowByAgent := map[string]*CodingTokenBucketRow{}
	for _, r := range rows[maxWindowRows-1:] {
		ov := overflowByAgent[r.ID]
		if ov == nil {
			cnt := int64(0)
			ov = &CodingTokenBucketRow{ID: r.ID, Model: nil, EventCount: &cnt}
			overflowByAgent[r.ID] = ov
		}
		ov.InputTokens += r.InputTokens
		ov.OutputTokens += r.OutputTokens
		ov.CacheReadTokens += r.CacheReadTokens
		ov.CacheCreationTokens += r.CacheCreationTokens
		ov.ReasoningTokens += r.ReasoningTokens
		if r.EventCount != nil {
			*ov.EventCount += *r.EventCount
		}
	}
	for _, ov := range overflowByAgent {
		merged := false
		for i := range kept {
			if kept[i].ID == ov.ID && kept[i].Model == nil {
				kept[i].InputTokens += ov.InputTokens
				kept[i].OutputTokens += ov.OutputTokens
				kept[i].CacheReadTokens += ov.CacheReadTokens
				kept[i].CacheCreationTokens += ov.CacheCreationTokens
				kept[i].ReasoningTokens += ov.ReasoningTokens
				if kept[i].EventCount != nil && ov.EventCount != nil {
					*kept[i].EventCount += *ov.EventCount
				}
				merged = true
				break
			}
		}
		if !merged && len(kept) < maxWindowRows {
			kept = append(kept, *ov)
		}
	}
	return kept
}
