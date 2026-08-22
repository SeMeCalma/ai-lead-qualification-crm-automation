# AI Lead Qualification & CRM Automation

An end-to-end sales automation case study for receiving inbound B2B leads,
validating their data, applying explainable qualification rules, and preparing
them for later CRM and communication workflows.

## Sprint 0 status

This repository currently contains the base structure, the inbound lead data
contract, deterministic lead scoring, a safe future-provider input builder, and
a validated qualitative contract for simulated future AI output. It now runs a
complete local fixture-based qualification pipeline. It does not call n8n,
OpenAI, HubSpot, Slack, Gmail, or any external API.

Current deliverables:

- JSON Schema for the inbound lead payload;
- concise contract documentation;
- synthetic fixtures for the initial scenarios;
- standalone deterministic scoring with a 75-point maximum;
- code-derived qualitative AI scoring, fail-closed validation, and confidence handling;
- versioned prompt templates with an explicit prompt-injection boundary;
- executable input validation and a canonical normalized lead contract;
- Draft 2020-12 runtime validation with schemas as the structural source of truth;
- local end-to-end qualification with auditable fallback states;
- automated tests for every scoring threshold and category boundary;
- placeholder-only environment configuration;
- empty directories reserved for later Sprint 0 artifacts.

## Repository structure

```text
.
|-- README.md
|-- .env.example
|-- .gitignore
|-- package.json
|-- package-lock.json
|-- assets/
|   |-- demo/
|   `-- screenshots/
|-- docs/
|   |-- ai-output-contract.md
|   |-- architecture.md
|   |-- data-contract.md
|   |-- normalized-lead-contract.md
|   `-- scoring.md
|-- examples/
|   |-- lead-cold.json
|   |-- lead-duplicate.json
|   |-- lead-hot.json
|   |-- lead-invalid.json
|   `-- lead-warm.json
|-- schemas/
|   |-- ai-output.schema.json
|   |-- lead-input.schema.json
|   `-- normalized-lead.schema.json
|-- prompts/
|   |-- lead-qualification.system.md
|   `-- lead-qualification.user.md
|-- src/
|   |-- ai-input.js
|   |-- ai-output.js
|   |-- ai-prompt.js
|   |-- lead-input.js
|   |-- pipeline.js
|   |-- qualification.js
|   |-- schema-validation.js
|   |-- structured-input.js
|   `-- scoring.js
|-- scripts/
|   `-- demo.js
|-- tests/
|   |-- fixtures/ai/
|   |-- fixtures/leads/
|   |-- ai-input.test.js
|   |-- ai-output.test.js
|   |-- ai-scoring-integration.test.js
|   |-- demo.test.js
|   |-- lead-input.test.js
|   |-- pipeline.test.js
|   |-- prompts.test.js
|   |-- schema-parity.test.js
|   |-- scoring-cases.json
|   `-- scoring.test.js
`-- workflows/
```

## Local verification

Run the complete local test suite with:

```powershell
npm test
```

Run the synthetic local pipeline demo with:

```powershell
npm run demo
```

The demo prints only the lead ID, deterministic score, derived AI scores, total,
category, and processing status. It does not print names, email addresses, phone
numbers, company names, or messages.

## Safety and scope

All examples are synthetic and use the reserved `.example` top-level domain.
Never commit API keys, OAuth credentials, access or refresh tokens, Slack
webhook URLs, or real customer data.

The n8n workflows, provider-specific prompt wiring, CRM mappings, and integration
behavior belong to later iterations. The current AI boundary operates on local
simulated outputs only. A future model can evaluate components but cannot provide
an aggregate score or select a lead category.

`ajv` and `ajv-formats` are the only runtime dependencies. They compile the
versioned Draft 2020-12 schemas and validate RFC formats locally; they perform no
network calls.
