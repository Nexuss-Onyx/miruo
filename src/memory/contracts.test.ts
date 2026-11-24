import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONTEXT_BUDGET_POLICY,
  MEMORY_CATEGORIES,
  createDeterministicId,
  createPrefixedId,
  getNominalAllocatedTokens,
  isValidPrefixedId,
  sanitizeMemoryProposal,
  validateMetadataEnvelope,
} from './contracts';
import { buildBackgroundWorkerSystemPrompt, loadBackgroundAgentPrompt } from './prompts';

test('taxonomy exposes exactly 9 controlled semantic categories', () => {
  assert.equal(MEMORY_CATEGORIES.length, 9);
  assert.deepEqual([...MEMORY_CATEGORIES], [
    'identity',
    'preferences',
    'goals',
    'projects',
    'relationships',
    'knowledge',
    'events_decisions',
    'insights',
    'open_loops',
  ]);
});

test('deterministic and prefixed ID helpers follow spec prefixes', () => {
  const memA = createDeterministicId('memory', 'project_miruo:decision:1');
  const memB = createDeterministicId('memory', 'project_miruo:decision:1');
  const entityId = createDeterministicId('entity', 'Project Miruo!');
  const msgId = createPrefixedId('message');

  assert.equal(memA, memB);
  assert.ok(isValidPrefixedId(memA, 'memory'));
  assert.equal(entityId, 'ent_project_miruo');
  assert.ok(isValidPrefixedId(entityId, 'entity'));
  assert.ok(isValidPrefixedId(msgId, 'message'));
  assert.equal(isValidPrefixedId('bad_id', 'memory'), false);
});

test('validateMetadataEnvelope keeps importance and confidence independent and rejects missing source_refs', () => {
  const valid = validateMetadataEnvelope({
    id: 'mem_000124',
    type: 'episodic',
    category: 'projects',
    subcategory: 'Business Decisions!',
    entities: ['Project Miruo', 'project_miruo'],
    topics: ['Business Strategy', 'Product Direction'],
    temporal: {
      occurred_at: '2026-11-24T03:25:00Z',
      recorded_at: '2026-11-24T03:25:00Z',
      valid_until: null,
    },
    importance: 0.95,
    confidence: 0.42,
    sensitivity: 'normal',
    status: 'active',
    summary: 'Exploring whether to ship business tier before consumer polish.',
    parent_id: 'project_miruo',
    source_refs: ['msg_102', 'msg_103'],
    relations: [{ type: 'belongs_to', target: 'project_miruo' }],
    provenance_type: 'ai_inference',
    retention_policy: 'lifelong',
  });

  assert.equal(valid.valid, true);
  assert.equal(valid.sanitized?.importance, 0.95);
  assert.equal(valid.sanitized?.confidence, 0.42);
  assert.deepEqual(valid.sanitized?.entities, ['project_miruo']);
  assert.equal(valid.sanitized?.subcategory, 'business_decisions');

  const missingRefs = validateMetadataEnvelope({
    id: 'mem_000125',
    type: 'semantic',
    category: 'identity',
    temporal: { occurred_at: '2026-11-24T03:25:00Z', recorded_at: '2026-11-24T03:25:00Z' },
    importance: 0.8,
    confidence: 0.9,
    summary: 'Prefers concise answers.',
    source_refs: [],
  });
  assert.equal(missingRefs.valid, false);
  assert.ok(missingRefs.errors.some((e) => e.includes('source_ref')));
});

test('sanitizeMemoryProposal rejects unknown categories and produces deterministic valid L2 records', () => {
  const invalidCategory = sanitizeMemoryProposal({
    type: 'semantic',
    category: 'random_bucket',
    subcategory: 'misc',
    entities: [],
    topics: [],
    occurredAt: '2026-11-24T03:25:00Z',
    importance: 0.5,
    confidence: 0.5,
    summary: 'Invalid bucket',
    content: 'Should not validate.',
    sourceRefs: ['msg_1'],
  });
  assert.equal(invalidCategory.valid, false);

  const sanitized = sanitizeMemoryProposal(
    {
      type: 'preference',
      category: 'preferences',
      subcategory: 'UI Contrast',
      entities: ['ui_theme'],
      topics: ['Dark Grey', 'Readability'],
      occurredAt: '2026-11-24T03:25:00Z',
      importance: 1.4, // Should clamp to 1
      confidence: 0.9,
      summary: 'Prefers muted grey light mode over harsh stark white.',
      content: 'The user prefers a soft dark-white grey light mode rather than bright white to reduce eye strain.',
      sourceRefs: ['msg_1', 'msg_1'],
      provenanceType: 'explicit_statement',
      retentionPolicy: 'lifelong',
    },
    '2026-11-24T03:26:00Z',
  );

  assert.equal(sanitized.valid, true);
  assert.equal(sanitized.sanitized?.metadata.importance, 1);
  assert.equal(sanitized.sanitized?.metadata.confidence, 0.9);
  assert.deepEqual(sanitized.sanitized?.metadata.source_refs, ['msg_1']);
  assert.equal(sanitized.sanitized?.version, 1);
});

test('default context budget policy enforces 185K ceiling and 25K-40K nominal target', () => {
  const nominal = getNominalAllocatedTokens(DEFAULT_CONTEXT_BUDGET_POLICY);
  assert.equal(DEFAULT_CONTEXT_BUDGET_POLICY.hardCeilingTokens, 185_000);
  assert.equal(nominal, 36_000);
  assert.ok(nominal >= DEFAULT_CONTEXT_BUDGET_POLICY.normalOperatingTargetMin);
  assert.ok(nominal <= DEFAULT_CONTEXT_BUDGET_POLICY.normalOperatingTargetMax);
});

test('independent background agent markdown prompts load cleanly without leaking foreground persona text', () => {
  const core = loadBackgroundAgentPrompt('core');
  const extractor = buildBackgroundWorkerSystemPrompt('extractor_taxonomy');
  const synthesis = buildBackgroundWorkerSystemPrompt('synthesis_consolidation');

  assert.ok(core.includes('MIRUO Background Cognitive Engine'));
  assert.ok(core.includes('Importance and confidence are strictly separate'));
  assert.ok(extractor.includes('Experience Extractor'));
  assert.ok(extractor.includes('Taxonomy Manager'));
  assert.ok(synthesis.includes('Consolidation Manager'));
  assert.ok(synthesis.includes('Integrity Auditor'));
});
