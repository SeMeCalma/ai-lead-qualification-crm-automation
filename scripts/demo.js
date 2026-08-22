const fs = require('node:fs');
const path = require('node:path');

const { qualifyLead } = require('../src/pipeline');

const root = path.join(__dirname, '..');
const readLead = (name) =>
  JSON.parse(
    fs.readFileSync(path.join(root, 'examples', `lead-${name}.json`), 'utf8'),
  );

const scenarios = [
  {
    lead: readLead('hot'),
    aiOutput: {
      purchase_intent: 10,
      problem_fit: 8,
      clarity: 4,
      urgency_evidence: 3,
      confidence: 1,
      rationale: 'Simulación máxima para el camino HOT.',
    },
  },
  {
    lead: readLead('warm'),
    aiOutput: {
      purchase_intent: 7,
      problem_fit: 6,
      clarity: 3,
      urgency_evidence: 2,
      confidence: 0.9,
      rationale: 'Simulación de dieciocho puntos para el camino WARM.',
    },
  },
  {
    lead: readLead('cold'),
    aiOutput: {
      purchase_intent: 0,
      problem_fit: 0,
      clarity: 0,
      urgency_evidence: 0,
      confidence: 0.9,
      rationale: 'Simulación sin puntos para el camino COLD.',
    },
  },
];

const rows = scenarios.map(({ lead, aiOutput }) => {
  const result = qualifyLead(lead, aiOutput);
  return [
    result.external_lead_id,
    result.deterministic_score,
    result.ai_score,
    result.effective_ai_score,
    result.total_score,
    result.lead_category,
    result.processing_status,
  ];
});

const headers = [
  'Lead ID',
  'Deterministic',
  'AI',
  'Effective AI',
  'Total',
  'Category',
  'Status',
];
const widths = headers.map((header, index) =>
  Math.max(header.length, ...rows.map((row) => String(row[index]).length)),
);
const formatRow = (row) =>
  row.map((value, index) => String(value).padEnd(widths[index])).join(' | ');

console.log('Local qualification demo — synthetic data only');
console.log(formatRow(headers));
console.log(widths.map((width) => '-'.repeat(width)).join('-+-'));
for (const row of rows) console.log(formatRow(row));

