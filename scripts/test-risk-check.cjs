const { readFileSync } = require('node:fs');
const { relative, resolve } = require('node:path');
const matrix = require('./test-risk-matrix.json');

const limit = 100;
const budgets = {
  auth: 6,
  delivery: 19,
  intake: 13,
  migration: 7,
  pricing: 23,
  recovery: 12,
  search: 10,
  tez: 10,
};

const critical = {
  auth: ['Mini App validates Telegram signature', 'authorization enforces private sender ownership'],
  delivery: ['one coalesced send after restart', 'digest handles 429 across reopen'],
  intake: ['atomic page failure, restart and live overlap', 'five distinct travel offers in one live post'],
  migration: ['migration rolls back DDL and data'],
  pricing: ['a quote for two cannot price the whole family', 'Pattaya cards, details, comparison and digest'],
  recovery: ['whole-post primary retries durably', 'denied budget parks raw'],
  search: ['Mini App HTTP assets and APIs', 'natural search saves only resolved route', 'SQLite evaluates geography'],
  tez: ['TEZ differentiates tour scope', 'TEZ consent, DOB and single-room fences'],
};

function verifyRiskMatrix(path) {
  const problems = [];
  const mapped = new Map();
  const key = (file, name) => `${file} :: ${name}`;
  for (const [category, { risk, tests }] of Object.entries(matrix)) {
    if (!Object.hasOwn(budgets, category)) throw new Error(`Unknown risk category: ${category}`);
    if (typeof risk !== 'string' || !risk.trim()) problems.push(`${category}: missing risk description`);
    for (const [file, name] of tests) {
      const id = key(file, name);
      if (mapped.has(id)) problems.push(`Duplicate matrix entry: ${id}`);
      mapped.set(id, category);
    }
  }

  const observed = new Set();
  const actual = Object.fromEntries(Object.keys(budgets).map(category => [category, 0]));
  let summary;
  for (const line of readFileSync(path, 'utf8').trim().split('\n')) {
    const { type, data } = JSON.parse(line);
    if (type === 'test:summary' && !data.file) summary = data.counts;
    if (type !== 'test:complete' || data.details.type !== 'test') continue;
    // Node emits a subprocess wrapper per entry file in addition to its real tests.
    if (!data.entryFile && !data.nesting && data.file && resolve(data.name) === data.file) continue;
    const id = key(relative(process.cwd(), data.file), data.name);
    if (observed.has(id)) problems.push(`Duplicate executed test: ${id}`);
    observed.add(id);
    const category = mapped.get(id);
    if (!category) problems.push(`Unmapped test: ${id}`);
    else actual[category]++;
  }
  if (!summary || summary.tests !== observed.size) problems.push('Node test count does not match reported scenario identities');
  if (summary?.skipped || summary?.todo) problems.push('Offline scenarios cannot be skipped or marked TODO');
  if (observed.size > limit) problems.push(`Offline suite over budget: ${observed.size}/${limit}`);
  for (const id of mapped.keys()) if (!observed.has(id)) problems.push(`Mapped test did not run: ${id}`);
  for (const [category, budget] of Object.entries(budgets)) {
    if (actual[category] > budget) problems.push(`${category} over budget: ${actual[category]}/${budget}`);
    for (const fragment of critical[category]) {
      if (![...observed].some(id => mapped.get(id) === category && id.includes(fragment))) {
        problems.push(`${category}: missing critical scenario "${fragment}"`);
      }
    }
  }
  if (problems.length) throw new Error('Offline test risk matrix:\n' + problems.join('\n'));
  console.log(`Offline risk matrix: ${observed.size}/${limit} (${Object.entries(actual)
    .map(([category, count]) => `${category} ${count}/${budgets[category]}`).join(', ')})`);
}

module.exports = { verifyRiskMatrix };
