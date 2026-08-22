# Deterministic lead scoring

## Current scoring model

The deterministic component remains unchanged. Simulated qualitative AI
components can be validated and combined locally, but no model or external API
is called:

```text
deterministic_score = budget + timeframe + monthly volume + role + company size
ai_score = purchase_intent + problem_fit + clarity + urgency_evidence
effective_ai_score = derived ai_score when confidence >= 0.60, otherwise 0
total_score = min(100, deterministic_score + effective_ai_score)
```

The deterministic maximum is 75 and the code-derived AI maximum is 25. The AI
call itself is not implemented. Lead category is calculated exclusively by
JavaScript from `total_score`; no textual output or external classification is
accepted.

## Weights

### Budget — maximum 25

| `budget_usd` | Points |
| --- | ---: |
| missing or below 500 | 0 |
| 500–1,499.99 | 8 |
| 1,500–2,999.99 | 16 |
| 3,000–4,999.99 | 22 |
| 5,000 or more | 25 |

### Timeframe — maximum 20

| `timeframe` | Points |
| --- | ---: |
| `immediate` | 20 |
| `30_days` | 15 |
| `90_days` | 8 |
| `exploring` | 2 |

### Monthly leads — maximum 15

| `monthly_leads` | Points |
| --- | ---: |
| missing | 0 |
| 0–19 | 2 |
| 20–99 | 6 |
| 100–299 | 10 |
| 300 or more | 15 |

### Decision role — maximum 10

| `decision_role` | Points |
| --- | ---: |
| `decision_maker` | 10 |
| `influencer` | 6 |
| `researcher` | 2 |
| `unknown` or missing | 0 |

### Company size — maximum 5

| `company_size` | Points |
| --- | ---: |
| `1-10` | 1 |
| `11-50` | 3 |
| `51-200` | 5 |
| `201+` | 5 |
| `unknown` or missing | 0 |

## Classification

| `total_score` | Category |
| --- | --- |
| 0–49 | `cold` |
| 50–74 | `warm` |
| 75–100 | `hot` |

The boundary cases 49, 50, 74, and 75 are stored in
[`../tests/scoring-cases.json`](../tests/scoring-cases.json) and exercised by the
automated suite.

## Fixture results in this iteration

| Fixture | Deterministic | AI | Total | Category |
| --- | ---: | ---: | ---: | --- |
| `lead-hot.json` | 75 | 0 | 75 | `hot` |
| `lead-warm.json` | 56 | 0 | 56 | `warm` |
| `lead-cold.json` | 7 | 0 | 7 | `cold` |

## AI-assisted boundary examples

| Deterministic | Derived AI | Effective AI | Total | Category |
| ---: | ---: | ---: | ---: | --- |
| 56 | 18 | 18 | 74 | `warm` |
| 56 | 19 | 19 | 75 | `hot` |

The AI changes the result only through validated points. The existing
`classifyTotalScore` function remains the sole category decision point.

## Deterministic-only helper

`scoreLeadDeterministically` is the explicit API for scoring without AI. It does
not return an `ai_score`. The older `scoreLead` export remains only as a
backward-compatible alias for that same deterministic-only behavior; new callers
must use the explicit name. The complete path is `qualifyLead`.
