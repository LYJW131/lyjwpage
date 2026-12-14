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
	pricingModel  string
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

// codingCollector incrementally scans local T3 Code (Antigravity ACP, T3-claimed Pi,
// Codex, and Devin CLI), standalone Antigravity (`agy`), standalone Codex, and
// standalone Devin CLI transcripts without touching ~/.claude/projects (already covered
// by omarchy-otlp), persisting per-session aggregates so deleting old session logs on
// disk never drops previously reported totals.
type codingCollector struct {
	homeDir     string
	ledgerPath  string
	piLister    func(context.Context, string) []string
	codexLister func(context.Context, string) map[string]bool
	devinLister func(context.Context, string) map[string]bool
	pricer      *codingPricer
	mu          sync.Mutex
	fileCache   map[string]cachedTranscript
	codexCache  map[string]cachedCodexTranscript
	devinCache  *cachedDevinDB
	ledger      *codingLedger
}

func newCodingCollector(homeDir string) *codingCollector {
	return &codingCollector{
		homeDir:     homeDir,
		ledgerPath:  codingLedgerPath(homeDir),
		piLister:    queryT3PiSessionPaths,
		codexLister: queryT3CodexSessionIDs,
		devinLister: queryT3DevinSessionIDs,
		pricer:      newCodingPricer(homeDir),
		fileCache:   map[string]cachedTranscript{},
		codexCache:  map[string]cachedCodexTranscript{},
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
	// Antigravity CHECKPOINT steps omit `model` in transcript.jsonl; inherit the
	// session's active model for cost estimation without rewriting ev.model.
	firstModel := ""
	for i := range events {
		if events[i].model != "" {
			firstModel = events[i].model
			break
		}
	}
	if firstModel != "" {
		lastModel := ""
		for i := range events {
			if events[i].model != "" {
				lastModel = events[i].model
			} else if lastModel != "" {
				events[i].pricingModel = lastModel
			} else {
				events[i].pricingModel = firstModel
			}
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
	key    string
	path   string
	events []tokenEvent
}

func (s sessionScan) ledgerKey() string {
	if s.key != "" {
		return s.key
	}
	return s.path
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

	// 2. Codex rollouts (~/.codex/sessions + ~/.codex/archived_sessions) and Devin CLI
	// sessions (~/.local/share/devin/cli/sessions.db), split between T3 Code and standalone.
	t3CodexScans, codexScans := c.scanCodexSessions(ctx)
	t3Scans = append(t3Scans, t3CodexScans...)
	t3DevinScans, devinScans := c.scanDevinSessions(ctx)
	t3Scans = append(t3Scans, t3DevinScans...)

	// 3. Standalone Antigravity (`agy`) — physically isolated from T3's --gemini-dir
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

	agentIDs := []string{"t3code", "antigravity", "codex", "devin"}
	scansByAgent := map[string][]sessionScan{
		"t3code":      t3Scans,
		"antigravity": agScans,
		"codex":       codexScans,
		"devin":       devinScans,
	}

	c.pricer.refresh(ctx, now)

	c.mu.Lock()
	ledger := c.loadLedgerLocked()
	dirty := false
	for _, agentID := range agentIDs {
		scans := scansByAgent[agentID]
		seenKeys := make(map[string]bool, len(scans))
		if len(scans) > 0 && ledger.Agents[agentID] == nil {
			ledger.Agents[agentID] = map[string]*persistedSession{}
		}
		for _, sc := range scans {
			k := sc.ledgerKey()
			seenKeys[k] = true
			next := summarizeSession(sc.events, nowMs, c.pricer)
			if len(next.Days) == 0 {
				continue
			}
			if !sameSession(ledger.Agents[agentID][k], next) {
				ledger.Agents[agentID][k] = next
				dirty = true
			}
		}
		for k, sess := range ledger.Agents[agentID] {
			if seenKeys[k] {
				continue
			}
			if backfillSessionCosts(sess, c.pricer) {
				dirty = true
			}
		}
	}
	if dirty {
		c.saveLedgerLocked(ledger)
	}

	agentOrder := []string{}
	for _, id := range agentIDs {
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
