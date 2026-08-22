# Local Ollama evaluation

`npm run eval:ollama` performs an explicit, opt-in calibration observation with
five sequential runs of each synthetic HOT, WARM, and COLD fixture. It is not
part of `npm test` and must never use OpenAI.

The runner writes a single local artifact to
`tests/evaluation/results/ollama-qwen3.5-9b.json`. Concrete results are ignored
because they depend on the local Ollama version, model build, and hardware. The
versioned runner and unit tests define the reproducible method.

Per-run data is allowlisted to scores, qualitative components, confidence,
category, validation/policy status, and latency. It excludes names, email,
message, rationale, prompts, headers, and provider response bodies. Summary
standard deviation is the population standard deviation of the observed runs.

The run stops early only after three consecutive `provider_error` outcomes.
No fixture, rubric, threshold, scoring rule, or production behavior is adjusted
from these observations.
