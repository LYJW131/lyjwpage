package main

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	litellmRatesURL     = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
	onlineRatesTTL      = 6 * time.Hour
	onlineRatesRetryTTL = 30 * time.Minute
	onlineRatesTimeout  = 15 * time.Second
	onlineRatesMaxBytes = 32 << 20
)

type tokenRates struct {
	input      float64
	output     float64
	cacheRead  float64
	cacheWrite float64
}

type contextTier struct {
	threshold int64
	rates     tokenRates
}

type modelPrice struct {
	base  tokenRates
	tiers []contextTier
}

type codingPricer struct {
	ratesPath  string
	onlineURL  string
	httpClient *http.Client

	mu             sync.Mutex
	fileMod        int64
	fileSize       int64
	fileRates      map[string]modelPrice
	onlineRates    map[string]modelPrice
	onlineAttempt  time.Time
	onlineLoadedAt time.Time
}

func newCodingPricer(homeDir string) *codingPricer {
	ratesPath := ""
	if homeDir != "" {
		ratesPath = filepath.Join(homeDir, ".t3", "userdata", "usage-model-rates.json")
	}
	return &codingPricer{
		ratesPath:  ratesPath,
		onlineURL:  litellmRatesURL,
		httpClient: &http.Client{Timeout: onlineRatesTimeout},
	}
}

var (
	firstPartyProviders = map[string]bool{
		"anthropic": true,
		"deepseek":  true,
		"gemini":    true,
		"meta":      true,
		"mistral":   true,
		"openai":    true,
		"xai":       true,
	}
	aboveTierRe       = regexp.MustCompile(`^input_cost_per_token_above_(\d{1,7})k_tokens$`)
	agSuffixRe        = regexp.MustCompile(`(?:-(?:xhigh|extra-high|extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r))+$`)
	agFlashVariantRe  = regexp.MustCompile(`^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$`)
	dashVersionRe     = regexp.MustCompile(`(\d)-(\d)`)
	dotVersionRe      = regexp.MustCompile(`(\d)\.(\d)`)
	syntheticModelSet = map[string]bool{
		"<synthetic>": true,
		"synthetic":   true,
		"unknown":     true,
		"opus":        true,
		"sonnet":      true,
		"haiku":       true,
		"fable":       true,
	}
	antigravityModelAliases = map[string]string{
		"gemini-3.7-flash-safety-le":    "gemini-3.7-flash",
		"gemini-pro-orchestrator-neon":  "gemini-4-neon",
		"gemini-pro-orchestrator-argon": "gemini-4-argon",
		"gemini-pro-orchestrator-g1-pro": "gemini-4-argon",
		"gemini-pro-orchestrator":       "gemini-4-carbon",
		"gemini-4-hydrogen-orchestrator": "gemini-4-hydrogen",
	}
)

// fallbackModelPrices provides offline rates when neither T3's usage-model-rates.json
// nor the online LiteLLM table is reachable. Values match LiteLLM per-token USD rates.
var fallbackModelPrices = map[string]modelPrice{
	"gemini-4-neon":         {base: tokenRates{input: 3e-6, output: 1.5e-5, cacheRead: 1.5e-7, cacheWrite: 3e-6}},
	"gemini-4-hydrogen":     {base: tokenRates{input: 1.5e-6, output: 7.5e-6, cacheRead: 7.5e-8, cacheWrite: 1.5e-6}},
	"gemini-4-carbon":       {base: tokenRates{input: 4e-6, output: 2e-5, cacheRead: 2e-7, cacheWrite: 4e-6}},
	"gemini-4-argon":        {base: tokenRates{input: 4e-6, output: 2e-5, cacheRead: 2e-7, cacheWrite: 4e-6}},
	"gemini-3.5-flash-lite": {base: tokenRates{input: 3e-7, output: 2.5e-6, cacheRead: 3e-8, cacheWrite: 3e-7}},
	"claude-opus-5-5":       {base: tokenRates{input: 4e-6, output: 2e-5, cacheRead: 2e-7, cacheWrite: 5e-6}},
	"claude-sonnet-5-5":     {base: tokenRates{input: 2e-6, output: 1e-5, cacheRead: 1e-7, cacheWrite: 2.5e-6}},
	"deepseek-flash":        {base: tokenRates{input: 3e-7, output: 1.2e-6, cacheRead: 6e-9, cacheWrite: 0}},
	"gpt-6.2-astra": {
		base: tokenRates{input: 8e-6, output: 4e-5, cacheRead: 4e-7, cacheWrite: 1e-5},
		tiers: []contextTier{
			{threshold: 272_000, rates: tokenRates{input: 1.6e-5, output: 6e-5, cacheRead: 8e-7, cacheWrite: 2e-5}},
		},
	},
	"gpt-6.3-astra": {
		base: tokenRates{input: 8e-6, output: 4e-5, cacheRead: 4e-7, cacheWrite: 1e-5},
		tiers: []contextTier{
			{threshold: 272_000, rates: tokenRates{input: 1.6e-5, output: 6e-5, cacheRead: 8e-7, cacheWrite: 2e-5}},
		},
	},
	"gpt-6.2-sol": {
		base: tokenRates{input: 2e-6, output: 1e-5, cacheRead: 1e-7, cacheWrite: 2.5e-6},
		tiers: []contextTier{
			{threshold: 272_000, rates: tokenRates{input: 4e-6, output: 1.5e-5, cacheRead: 2e-7, cacheWrite: 5e-6}},
		},
	},
}

func (p *codingPricer) refresh(ctx context.Context, now time.Time) {
	if p == nil {
		return
	}
	if p.ratesPath != "" {
		if info, err := os.Stat(p.ratesPath); err == nil && !info.IsDir() {
			mod := info.ModTime().UnixNano()
			sz := info.Size()
			p.mu.Lock()
			same := p.fileRates != nil && p.fileMod == mod && p.fileSize == sz
			p.mu.Unlock()
			if !same {
				if raw, err := os.ReadFile(p.ratesPath); err == nil {
					if parsed := parseLiteLLMRates(raw); len(parsed) > 0 {
						p.mu.Lock()
						p.fileMod = mod
						p.fileSize = sz
						p.fileRates = parsed
						p.mu.Unlock()
					}
				}
			}
			p.mu.Lock()
			hasFile := len(p.fileRates) > 0
			p.mu.Unlock()
			if hasFile {
				return
			}
		} else {
			p.mu.Lock()
			p.fileRates = nil
			p.fileMod = 0
			p.fileSize = 0
			p.mu.Unlock()
		}
	}

	if p.onlineURL == "" {
		return
	}
	p.mu.Lock()
	shouldFetch := (p.onlineRates == nil || now.Sub(p.onlineLoadedAt) >= onlineRatesTTL) &&
		(p.onlineAttempt.IsZero() || now.Sub(p.onlineAttempt) >= onlineRatesRetryTTL)
	if shouldFetch {
		p.onlineAttempt = now
	}
	p.mu.Unlock()
	if !shouldFetch {
		return
	}

	reqCtx, cancel := context.WithTimeout(ctx, onlineRatesTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, p.onlineURL, nil)
	if err != nil {
		return
	}
	req.Header.Set("Accept", "application/json")
	client := p.httpClient
	if client == nil {
		client = &http.Client{Timeout: onlineRatesTimeout}
	}
	resp, err := client.Do(req)
	if err != nil {
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, onlineRatesMaxBytes+1))
	if err != nil || len(raw) > onlineRatesMaxBytes {
		return
	}
	if parsed := parseLiteLLMRates(raw); len(parsed) > 0 {
		p.mu.Lock()
		p.onlineRates = parsed
		p.onlineLoadedAt = now
		p.mu.Unlock()
	}
}

func finiteNonNeg(m map[string]any, key string) (float64, bool) {
	v, ok := m[key]
	if !ok {
		return 0, false
	}
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return 0, false
	}
	return f, true
}

func readTokenRates(m map[string]any, suffix string, base *tokenRates, fallbackOut *float64) (tokenRates, bool) {
	inp, ok := finiteNonNeg(m, "input_cost_per_token"+suffix)
	if !ok {
		return tokenRates{}, false
	}
	out, ok := finiteNonNeg(m, "output_cost_per_token"+suffix)
	if !ok {
		if fallbackOut == nil {
			return tokenRates{}, false
		}
		out = *fallbackOut
	}
	cacheRate := func(field string, baseVal float64) float64 {
		if v, ok := finiteNonNeg(m, field+suffix); ok {
			return v
		}
		if base != nil && base.input > 0 {
			return baseVal / base.input * inp
		}
		return inp
	}
	baseCR, baseCW := inp, inp
	if base != nil {
		baseCR, baseCW = base.cacheRead, base.cacheWrite
	}
	return tokenRates{
		input:      inp,
		output:     out,
		cacheRead:  cacheRate("cache_read_input_token_cost", baseCR),
		cacheWrite: cacheRate("cache_creation_input_token_cost", baseCW),
	}, true
}

func sameModelPrice(a, b modelPrice) bool {
	if a.base != b.base || len(a.tiers) != len(b.tiers) {
		return false
	}
	for i := range a.tiers {
		if a.tiers[i] != b.tiers[i] {
			return false
		}
	}
	return true
}

func mergeModelPrice(a, b modelPrice) (modelPrice, bool) {
	if a.base != b.base {
		return modelPrice{}, false
	}
	if len(a.tiers) == 0 {
		return modelPrice{base: a.base, tiers: b.tiers}, true
	}
	if len(b.tiers) == 0 {
		return a, true
	}
	if !sameModelPrice(a, b) {
		return modelPrice{}, false
	}
	return a, true
}

func parseLiteLLMRates(raw []byte) map[string]modelPrice {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil || len(top) == 0 {
		return nil
	}
	docMap := top
	if docRaw, ok := top["document"]; ok {
		var nested map[string]json.RawMessage
		if err := json.Unmarshal(docRaw, &nested); err == nil && len(nested) > 0 {
			docMap = nested
		}
	}

	table := make(map[string]modelPrice, len(docMap))
	for rawKey, val := range docMap {
		if len(val) == 0 || val[0] != '{' {
			continue
		}
		var entry map[string]any
		if err := json.Unmarshal(val, &entry); err != nil {
			continue
		}
		base, ok := readTokenRates(entry, "", nil, nil)
		if !ok {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(rawKey))
		if key == "" {
			continue
		}
		var tiers []contextTier
		for field := range entry {
			m := aboveTierRe.FindStringSubmatch(field)
			if len(m) != 2 {
				continue
			}
			kTokens, err := strconv.ParseInt(m[1], 10, 64)
			if err != nil || kTokens <= 0 {
				continue
			}
			suffix := "_above_" + m[1] + "k_tokens"
			tr, ok := readTokenRates(entry, suffix, &base, &base.output)
			if !ok {
				tr = base
			}
			tiers = append(tiers, contextTier{threshold: kTokens * 1000, rates: tr})
		}
		sort.Slice(tiers, func(i, j int) bool { return tiers[i].threshold > tiers[j].threshold })
		table[key] = modelPrice{base: base, tiers: tiers}
	}

	type aliasCandidate struct {
		price      modelPrice
		valid      bool
		firstParty bool
	}
	aliases := make(map[string]aliasCandidate)
	keys := make([]string, 0, len(table))
	for k := range table {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		price := table[k]
		var bare string
		var firstParty bool
		if slash := strings.IndexByte(k, '/'); slash >= 0 {
			prov := k[:slash]
			lastSlash := strings.LastIndexByte(k, '/')
			bare = k[lastSlash+1:]
			firstParty = firstPartyProviders[prov]
		} else if strings.HasPrefix(k, "anthropic.") {
			bare = k[len("anthropic."):]
		} else {
			continue
		}
		if bare == "" || bare == k {
			continue
		}
		if _, exists := table[bare]; exists {
			continue
		}
		cur, exists := aliases[bare]
		if !exists || (firstParty && !cur.firstParty) {
			aliases[bare] = aliasCandidate{price: price, valid: true, firstParty: firstParty}
		} else if cur.valid && firstParty == cur.firstParty {
			merged, ok := mergeModelPrice(cur.price, price)
			aliases[bare] = aliasCandidate{price: merged, valid: ok, firstParty: firstParty}
		}
	}
	for bare, cand := range aliases {
		if cand.valid {
			table[bare] = cand.price
		}
	}
	return table
}

func rateLookupCandidates(raw string) []string {
	m := strings.ToLower(strings.TrimSpace(raw))
	if m == "" {
		return nil
	}
	if idx := strings.IndexByte(m, '['); idx >= 0 {
		m = m[:idx]
	}
	bare := m
	if idx := strings.LastIndexByte(m, '/'); idx >= 0 && idx+1 < len(m) {
		bare = m[idx+1:]
	}
	if bare == "" || syntheticModelSet[bare] {
		return nil
	}

	seen := map[string]bool{}
	var out []string
	add := func(s string) {
		if s != "" && !seen[s] && !syntheticModelSet[s] {
			seen[s] = true
			out = append(out, s)
		}
	}

	add(m)
	add(bare)
	if agFlashVariantRe.MatchString(bare) {
		add("gemini-3.5-flash")
	}
	if mapped, ok := antigravityModelAliases[bare]; ok {
		add(mapped)
	}
	stripped := agSuffixRe.ReplaceAllString(bare, "")
	if stripped == "gemini-3-flash" {
		add("gemini-3-flash-preview")
	}
	add(stripped)
	if mapped, ok := antigravityModelAliases[stripped]; ok {
		add(mapped)
	}
	for _, base := range []string{bare, stripped} {
		if base == "" {
			continue
		}
		if dotted := dashVersionRe.ReplaceAllString(base, "$1.$2"); dotted != base {
			add(dotted)
		}
		if dashed := dotVersionRe.ReplaceAllString(base, "$1-$2"); dashed != base {
			add(dashed)
		}
	}
	return out
}

func (p *codingPricer) lookup(model string) (modelPrice, bool) {
	candidates := rateLookupCandidates(model)
	if len(candidates) == 0 {
		return modelPrice{}, false
	}
	if p != nil {
		p.mu.Lock()
		fileRates := p.fileRates
		onlineRates := p.onlineRates
		p.mu.Unlock()
		for _, table := range []map[string]modelPrice{fileRates, onlineRates} {
			if len(table) == 0 {
				continue
			}
			for _, cand := range candidates {
				if price, ok := table[cand]; ok {
					return price, true
				}
			}
		}
	}
	for _, cand := range candidates {
		if price, ok := fallbackModelPrices[cand]; ok {
			return price, true
		}
	}
	return modelPrice{}, false
}

func (p *codingPricer) estimateFloat(model string, input, output, cacheRead, cacheWrite float64, useTiers bool) (float64, bool, bool) {
	if input < 0 || output < 0 || cacheRead < 0 || cacheWrite < 0 {
		return 0, false, false
	}
	price, ok := p.lookup(model)
	if !ok {
		return 0, false, false
	}
	prompt := input + cacheRead + cacheWrite
	r := price.base
	tierAmbiguous := false
	if useTiers {
		for _, tier := range price.tiers {
			if prompt > float64(tier.threshold) {
				r = tier.rates
				break
			}
		}
	} else if len(price.tiers) > 0 {
		minThreshold := price.tiers[len(price.tiers)-1].threshold
		if prompt > float64(minThreshold) {
			tierAmbiguous = true
		}
	}
	total := input*r.input + output*r.output + cacheRead*r.cacheRead + cacheWrite*r.cacheWrite
	if math.IsNaN(total) || math.IsInf(total, 0) || total < 0 {
		return 0, false, false
	}
	return total, true, tierAmbiguous
}

func (p *codingPricer) estimate(model string, input, output, cacheRead, cacheWrite int64) (float64, bool) {
	cost, ok, _ := p.estimateFloat(model, float64(input), float64(output), float64(cacheRead), float64(cacheWrite), true)
	return cost, ok
}

// estimateDayRow backfills cost for a persisted session day whose source transcript
// has already been deleted from disk, prorating token buckets across its recorded models.
// Because daily aggregates lack per-request prompt lengths, base rates are used rather
// than applying per-request long-context tiers to the daily sum.
func (p *codingPricer) estimateDayRow(sd *persistedSessionDay) (float64, bool) {
	if sd == nil || sd.TotalTokens <= 0 || len(sd.Models) == 0 {
		return 0, false
	}
	var sumModels int64
	dominantModel := ""
	var dominantTokens int64
	for m, tok := range sd.Models {
		if tok <= 0 {
			continue
		}
		sumModels += tok
		if m != overflowModelName && (tok > dominantTokens || (tok == dominantTokens && (dominantModel == "" || m < dominantModel))) {
			dominantModel = m
			dominantTokens = tok
		}
	}
	if sumModels <= 0 {
		return 0, false
	}
	var totalCost float64
	allPriced := true
	for m, tok := range sd.Models {
		if tok <= 0 {
			continue
		}
		effModel := m
		if effModel == overflowModelName && dominantModel != "" {
			effModel = dominantModel
		}
		frac := float64(tok) / float64(sumModels)
		c, ok, tierAmbiguous := p.estimateFloat(
			effModel,
			float64(sd.InputTokens)*frac,
			float64(sd.OutputTokens)*frac,
			float64(sd.CacheReadTokens)*frac,
			float64(sd.CacheCreationTokens)*frac,
			false,
		)
		if !ok {
			allPriced = false
			continue
		}
		if tierAmbiguous {
			allPriced = false
		}
		totalCost += c
	}
	return totalCost, allPriced
}
