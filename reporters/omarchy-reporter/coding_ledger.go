package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"time"
)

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

type persistedSessionBucket struct {
	From                int64  `json:"from"`
	Model               string `json:"model,omitempty"`
	InputTokens         int64  `json:"inputTokens"`
	OutputTokens        int64  `json:"outputTokens"`
	CacheReadTokens     int64  `json:"cacheReadTokens"`
	CacheCreationTokens int64  `json:"cacheCreationTokens"`
	ReasoningTokens     int64  `json:"reasoningTokens"`
	EventCount          int64  `json:"eventCount"`
}

type persistedSession struct {
	Days        map[string]*persistedSessionDay `json:"days"`
	Buckets     []persistedSessionBucket        `json:"buckets,omitempty"`
	LatestTs    int64                           `json:"latestTs"`
	LatestModel string                          `json:"latestModel,omitempty"`
}

type codingLedger struct {
	Version int                                     `json:"version"`
	Agents  map[string]map[string]*persistedSession `json:"agents"`
}

func codingLedgerPath(homeDir string) string {
	base := os.Getenv("XDG_STATE_HOME")
	if base == "" {
		base = filepath.Join(homeDir, ".local", "state")
	}
	return filepath.Join(base, "lyjwpage", "omarchy-coding-ledger.json")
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

func summarizeSession(events []tokenEvent, nowMs, bucketFrom int64) *persistedSession {
	s := &persistedSession{Days: map[string]*persistedSessionDay{}}
	type sessionBucketKey struct {
		from  int64
		model string
	}
	bucketMap := map[sessionBucketKey]*persistedSessionBucket{}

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
		if ev.tsMs >= bucketFrom && ev.tsMs < nowMs {
			winStart := (ev.tsMs / codingBucketMs) * codingBucketMs
			bk := sessionBucketKey{from: winStart, model: ev.model}
			b := bucketMap[bk]
			if b == nil {
				b = &persistedSessionBucket{From: winStart, Model: ev.model}
				bucketMap[bk] = b
			}
			b.InputTokens += ev.inputTokens
			b.OutputTokens += ev.outputTokens
			b.CacheReadTokens += ev.cacheRead
			b.CacheCreationTokens += ev.cacheCreation
			b.ReasoningTokens += ev.reasoning
			b.EventCount++
		}
	}

	if len(bucketMap) > 0 {
		s.Buckets = make([]persistedSessionBucket, 0, len(bucketMap))
		for _, b := range bucketMap {
			s.Buckets = append(s.Buckets, *b)
		}
		sort.Slice(s.Buckets, func(i, j int) bool {
			if s.Buckets[i].From != s.Buckets[j].From {
				return s.Buckets[i].From < s.Buckets[j].From
			}
			return s.Buckets[i].Model < s.Buckets[j].Model
		})
	}
	return s
}

func pruneSessionBuckets(s *persistedSession, bucketFrom int64) bool {
	if s == nil || len(s.Buckets) == 0 {
		return false
	}
	kept := s.Buckets[:0]
	pruned := false
	for _, b := range s.Buckets {
		if b.From >= bucketFrom {
			kept = append(kept, b)
		} else {
			pruned = true
		}
	}
	if !pruned {
		return false
	}
	if len(kept) == 0 {
		s.Buckets = nil
	} else {
		s.Buckets = append([]persistedSessionBucket(nil), kept...)
	}
	return true
}

func sameSession(a, b *persistedSession) bool {
	if a == nil || b == nil {
		return a == b
	}
	rawA, errA := json.Marshal(a)
	rawB, errB := json.Marshal(b)
	return errA == nil && errB == nil && bytes.Equal(rawA, rawB)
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
