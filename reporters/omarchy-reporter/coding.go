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

type persistedSessionDay struct {
	InputTokens         int64            `json:"inputTokens"`
	OutputTokens        int64            `json:"outputTokens"`
	CacheReadTokens     int64            `json:"cacheReadTokens"`
	CacheCreationTokens int64            `json:"cacheCreationTokens"`
	ReasoningTokens     int64            `json:"reasoningTokens"`
	TotalTokens         int64            `json:"totalTokens"`
	CostUSD             float64          `json:"costUSD"`
	CostComplete        bool             `json:"costComplete"`
	Models              map[string]int64 `json:"models"`
}

type persistedSession struct {
	Days        map[string]*persistedSessionDay `json:"days"`
	LatestTs    int64                           `json:"latestTs"`
	LatestModel string                          `json:"latestModel,omitempty"`
}

type codingLedger struct {
	Version int                                     `json:"version"`
	Agents  map[string]map[string]*persistedSession `json:"agents"`
}

// codingCollector incrementally scans local T3 Code (Antigravity ACP + T3-claimed Pi)
// and standalone Antigravity (`agy`) JSONL transcripts without touching ~/.claude/projects
// (already covered by omarchy-otlp), persisting per-session aggregates so deleting old
// session logs on disk never drops previously reported totals.
type codingCollector struct {
	homeDir    string
	ledgerPath string
	piLister   func(context.Context, string) []string
	mu         sync.Mutex
	fileCache  map[string]cachedTranscript
	ledger     *codingLedger
}

func codingLedgerPath(homeDir string) string {
	base := os.Getenv("XDG_STATE_HOME")
	if base == "" {
		base = filepath.Join(homeDir, ".local", "state")
	}
	return filepath.Join(base, "lyjwpage", "omarchy-coding-ledger.json")
}

func newCodingCollector(homeDir string) *codingCollector {
	return &codingCollector{
		homeDir:    homeDir,
		ledgerPath: codingLedgerPath(homeDir),
		piLister:   queryT3PiSessionPaths,
		fileCache:  map[string]cachedTranscript{},
	}
}

func (c *codingCollector) loadLedgerLocked() *codingLedger {
	if c.ledger != nil {
		return c.ledger
	}
	l := &codingLedger{Version: 1, Agents: map[string]map[string]*persistedSession{}}
	if c.ledgerPath != "" {
		if raw, err := os.ReadFile(c.ledgerPath); err == nil {
			var parsed codingLedger
			if json.Unmarshal(raw, &parsed) == nil && parsed.Agents != nil {
				l = &parsed
			}
		}
	}
	c.ledger = l
	return l
}

func (c *codingCollector) saveLedgerLocked(l *codingLedger) {
	if c.ledgerPath == "" {
		return
	}
	raw, err := json.Marshal(l)
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(c.ledgerPath), 0o700); err != nil {
		return
	}
	tmp := c.ledgerPath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, c.ledgerPath)
}

func summarizeSession(events []tokenEvent, nowMs int64) *persistedSession {
	s := &persistedSession{Days: map[string]*persistedSessionDay{}}
	for _, ev := range events {
		if ev.tsMs > nowMs+60_000 {
			continue
		}
		dateStr := time.UnixMilli(ev.tsMs).In(siteLocation).Format("2006-01-02")
		d := s.Days[dateStr]
		if d == nil {
			d = &persistedSessionDay{CostComplete: true, Models: map[string]int64{}}
			s.Days[dateStr] = d
		}
		d.InputTokens += ev.inputTokens
		d.OutputTokens += ev.outputTokens
		d.CacheReadTokens += ev.cacheRead
		d.CacheCreationTokens += ev.cacheCreation
		d.ReasoningTokens += ev.reasoning
		d.TotalTokens += ev.totalTokens
		if ev.costKnown {
			d.CostUSD += ev.costUSD
		} else if ev.totalTokens > 0 {
			d.CostComplete = false
		}
		mName := ev.model
		if mName == "" {
			mName = overflowModelName
		}
		d.Models[mName] += ev.totalTokens
		if ev.tsMs > s.LatestTs {
			s.LatestTs = ev.tsMs
			if ev.model != "" {
				s.LatestModel = ev.model
			}
		}
	}
	return s
}

func sameSession(a, b *persistedSession) bool {
	if a == nil || b == nil {
		return a == b
	}
	rawA, errA := json.Marshal(a)
	rawB, errB := json.Marshal(b)
	return errA == nil && errB == nil && bytes.Equal(rawA, rawB)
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

type sessionScan struct {
	path   string
	events []tokenEvent
}

func (c *codingCollector) collect(ctx context.Context, now time.Time) *codingModules {
	if c == nil || c.homeDir == "" {
		return nil
	}
	nowMs := now.UnixMilli()

	// 1. T3 Code = T3 Antigravity ACP transcripts + T3-claimed Pi sessions
	var t3Scans []sessionScan
	t3AcpPaths, _ := filepath.Glob(filepath.Join(
		c.homeDir, ".t3", "userdata", "providers", "antigravity", "*",
		"antigravity-acp", "brain", "*", ".system_generated", "logs", "transcript.jsonl",
	))
	for _, p := range t3AcpPaths {
		ev := c.readCached(p, parseAntigravityTranscript)
		if len(ev) > 0 {
			t3Scans = append(t3Scans, sessionScan{path: p, events: ev})
		}
	}
	if c.piLister != nil {
		for _, p := range c.piLister(ctx, c.homeDir) {
			ev := c.readCached(p, parsePiTranscript)
			if len(ev) > 0 {
				t3Scans = append(t3Scans, sessionScan{path: p, events: ev})
			}
		}
	}

	// 2. Standalone Antigravity (`agy`) — physically isolated from T3's --gemini-dir
	var agScans []sessionScan
	agGlobs := []string{
		filepath.Join(c.homeDir, ".gemini", "antigravity", "brain", "*", ".system_generated", "logs", "transcript.jsonl"),
		filepath.Join(c.homeDir, ".gemini", "antigravity-cli", "brain", "*", ".system_generated", "logs", "transcript.jsonl"),
	}
	for _, g := range agGlobs {
		matches, _ := filepath.Glob(g)
		for _, p := range matches {
			ev := c.readCached(p, parseAntigravityTranscript)
			if len(ev) > 0 {
				agScans = append(agScans, sessionScan{path: p, events: ev})
			}
		}
	}

	scansByAgent := map[string][]sessionScan{
		"t3code":      t3Scans,
		"antigravity": agScans,
	}

	c.mu.Lock()
	ledger := c.loadLedgerLocked()
	dirty := false
	for _, agentID := range []string{"t3code", "antigravity"} {
		scans := scansByAgent[agentID]
		if len(scans) == 0 {
			continue
		}
		if ledger.Agents[agentID] == nil {
			ledger.Agents[agentID] = map[string]*persistedSession{}
		}
		for _, sc := range scans {
			next := summarizeSession(sc.events, nowMs)
			if len(next.Days) == 0 {
				continue
			}
			if !sameSession(ledger.Agents[agentID][sc.path], next) {
				ledger.Agents[agentID][sc.path] = next
				dirty = true
			}
		}
	}
	if dirty {
		c.saveLedgerLocked(ledger)
	}

	agentOrder := []string{}
	for _, id := range []string{"t3code", "antigravity"} {
		if len(ledger.Agents[id]) > 0 {
			agentOrder = append(agentOrder, id)
		}
	}
	if len(agentOrder) == 0 {
		c.mu.Unlock()
		return nil
	}

	usageAgents := make([]CodingUsageAgent, 0, len(agentOrder))
	activityAgents := make([]CodingActivityAgent, 0, len(agentOrder))
	bucketAgents := make([]CodingTokenBucketAgentState, 0, len(agentOrder))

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

	for _, agentID := range agentOrder {
		sessions := ledger.Agents[agentID]
		daysMap := map[string]*dayAgg{}
		var latestTs int64
		var latestModel string

		for _, sess := range sessions {
			if sess.LatestTs > latestTs {
				latestTs = sess.LatestTs
				if sess.LatestModel != "" {
					latestModel = sess.LatestModel
				}
			}
			for dateStr, sd := range sess.Days {
				da := daysMap[dateStr]
				if da == nil {
					da = &dayAgg{costComplete: true, models: map[string]int64{}}
					daysMap[dateStr] = da
				}
				da.inputTokens += sd.InputTokens
				da.outputTokens += sd.OutputTokens
				da.cacheRead += sd.CacheReadTokens
				da.cacheCreation += sd.CacheCreationTokens
				da.reasoning += sd.ReasoningTokens
				da.totalTokens += sd.TotalTokens
				da.costUSD += sd.CostUSD
				if sd.TotalTokens > 0 && !sd.CostComplete {
					da.costComplete = false
				}
				for m, tok := range sd.Models {
					da.models[m] += tok
				}
			}
		}

		for _, sc := range scansByAgent[agentID] {
			for _, ev := range sc.events {
				if ev.tsMs > nowMs+60_000 {
					continue
				}
				if ev.tsMs >= bucketFrom && ev.tsMs < bucketTo {
					winStart := (ev.tsMs / codingBucketMs) * codingBucketMs
					wm := windowsMap[winStart]
					if wm == nil {
						wm = map[bucketKey]*bucketAgg{}
						windowsMap[winStart] = wm
					}
					bk := bucketKey{agentID: agentID, model: ev.model}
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
		}

		days := buildUsageDays(daysMap)
		collectedAt := nowMs
		sessCount := int64(len(sessions))
		usageAgents = append(usageAgents, CodingUsageAgent{
			ID:           agentID,
			State:        "ok",
			CollectedAt:  &collectedAt,
			SessionCount: &sessCount,
			Days:         days,
		})

		var lastAct *int64
		if latestTs > 0 {
			v := latestTs
			lastAct = &v
		}
		activityAgents = append(activityAgents, CodingActivityAgent{
			ID:             agentID,
			LastActivityAt: lastAct,
			Model:          optional(latestModel),
		})
		bucketAgents = append(bucketAgents, CodingTokenBucketAgentState{
			ID:    agentID,
			State: "ok",
		})
	}
	c.mu.Unlock()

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
