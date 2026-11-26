import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LISTEN_PROHIBITED_TRANSCRIPTION_MODELS,
  LISTEN_TRANSCRIPTION_MODEL,
  LISTEN_TRANSCRIPTION_TPM_LIMIT,
  assertListenStatusTransition,
  buildInitialListenSessionTitle,
  canTransitionListenStatus,
  canTransitionListenTaskStatus,
  createListenDeterministicId,
  createListenId,
  deriveListenSessionStatus,
  isValidListenId,
  sanitizeSpeakerLabel,
  validateContextSegmentationProposal,
  validateSessionSynthesisProposal,
  validateStructuredChunkProposal,
} from './contracts';
import {
  LISTEN_PROMPT_FILES,
  LISTEN_PROMPT_VERSIONS,
  clearListenPromptCache,
  loadListenPrompt,
} from './prompts';

test('model policy locks transcription exclusively to gemini-3.5-transcribe-live at 20K TPM', () => {
  assert.equal(LISTEN_TRANSCRIPTION_MODEL, 'gemini-3.5-transcribe-live');
  assert.equal(LISTEN_TRANSCRIPTION_TPM_LIMIT, 20_000);
  assert.ok(LISTEN_PROHIBITED_TRANSCRIPTION_MODELS.includes('gemini-3.5-transcribe'));
});

test('deterministic Listen IDs produce stable prefixed identifiers and reject empty seeds', () => {
  const sess1 = createListenDeterministicId('session', 'user-1:2026-11-25T10:00:00Z');
  const sess2 = createListenDeterministicId('session', 'user-1:2026-11-25T10:00:00Z');
  const seg = createListenDeterministicId('segment', `${sess1}:0`);
  const pas = createListenDeterministicId('passage', `${seg}:0:1500`);
  const chk = createListenDeterministicId('chunk', `${sess1}:0`);
  const bm = createListenDeterministicId('bookmark', `${sess1}:12000`);
  const ann = createListenDeterministicId('annotation', `${sess1}:note-1`);

  assert.equal(sess1, sess2);
  assert.ok(sess1.startsWith('lsn_sess_'));
  assert.ok(seg.startsWith('lsn_seg_'));
  assert.ok(pas.startsWith('lsn_pas_'));
  assert.ok(chk.startsWith('lsn_chk_'));
  assert.ok(bm.startsWith('lsn_bm_'));
  assert.ok(ann.startsWith('lsn_ann_'));

  assert.equal(isValidListenId(sess1, 'session'), true);
  assert.equal(isValidListenId(sess1, 'chunk'), false);
  assert.equal(isValidListenId(createListenId('chunk')), true);
  assert.throws(() => createListenDeterministicId('session', '   '), /empty seed/);
});

test('status state machine guards transitions and distinguishes recording completion from ready state', () => {
  assert.equal(canTransitionListenStatus('recording', 'transcribing'), true);
  assert.equal(canTransitionListenStatus('recording', 'ready'), false);
  assert.throws(
    () => assertListenStatusTransition('recording', 'ready'),
    /Invalid Listen processing status transition/,
  );

  assert.equal(canTransitionListenTaskStatus('pending', 'running'), true);
  assert.equal(canTransitionListenTaskStatus('completed', 'failed'), false);

  assert.equal(
    deriveListenSessionStatus({
      isRecording: true,
      pendingTranscriptionCount: 2,
      failedTranscriptionCount: 0,
      pendingChunkCount: 1,
      failedChunkCount: 0,
      hasCompletedSynthesis: false,
    }),
    'recording',
  );

  assert.equal(
    deriveListenSessionStatus({
      isRecording: false,
      pendingTranscriptionCount: 0,
      failedTranscriptionCount: 0,
      pendingChunkCount: 2,
      failedChunkCount: 0,
      hasCompletedSynthesis: false,
    }),
    'structuring',
  );

  assert.equal(
    deriveListenSessionStatus({
      isRecording: false,
      pendingTranscriptionCount: 0,
      failedTranscriptionCount: 1,
      pendingChunkCount: 0,
      failedChunkCount: 0,
      hasCompletedSynthesis: true,
    }),
    'partial',
  );

  assert.equal(
    deriveListenSessionStatus({
      isRecording: false,
      pendingTranscriptionCount: 0,
      failedTranscriptionCount: 0,
      pendingChunkCount: 0,
      failedChunkCount: 0,
      hasCompletedSynthesis: true,
    }),
    'ready',
  );
});

test('sanitizeSpeakerLabel permits non-identifying labels and blocks voice identity guessing', () => {
  assert.equal(sanitizeSpeakerLabel('Speaker 1'), 'Speaker 1');
  assert.equal(sanitizeSpeakerLabel('speaker b'), 'Speaker B');
  assert.equal(sanitizeSpeakerLabel('2'), 'Speaker 2');
  assert.equal(sanitizeSpeakerLabel('Alice Johnson'), undefined);
});

test('buildInitialListenSessionTitle formats readable default titles', () => {
  const title = buildInitialListenSessionTitle(
    'lecture',
    '2026-11-25T15:00:00.000Z',
    'Memory Consolidation',
  );
  assert.match(title, /^Lecture: Memory Consolidation \(Nov 25\)$/);
});

test('validateContextSegmentationProposal accepts valid semantic boundaries and rejects malformed payloads', () => {
  const validPassages = new Set(['lsn_pas_1', 'lsn_pas_2', 'lsn_pas_3']);
  const okRes = validateContextSegmentationProposal(
    {
      boundaries: [
        {
          title: 'Project Scope Alignment',
          passageIds: ['lsn_pas_1', 'lsn_pas_2'],
          overlapPassageIds: [],
          boundaryReason: 'Topic shifted from architecture to timeline',
          startMs: 0,
          endMs: 32_000,
        },
        {
          title: 'Release Timeline',
          passageIds: ['lsn_pas_3'],
          overlapPassageIds: ['lsn_pas_2'],
          boundaryReason: 'New section with 1.8s pause',
          startMs: 32_000,
          endMs: 58_000,
        },
      ],
    },
    validPassages,
  );

  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.value.boundaries.length, 2);
    assert.deepEqual(okRes.value.boundaries[1].overlapPassageIds, ['lsn_pas_2']);
  }

  const bad1 = validateContextSegmentationProposal('not an object', validPassages);
  assert.equal(bad1.ok, false);

  const bad2 = validateContextSegmentationProposal(
    {
      boundaries: [
        {
          title: 'Invalid timestamps',
          passageIds: ['lsn_pas_1'],
          startMs: 5000,
          endMs: 1000,
        },
      ],
    },
    validPassages,
  );
  assert.equal(bad2.ok, false);

  const bad3 = validateContextSegmentationProposal(
    {
      boundaries: [
        {
          title: 'Unknown passages only',
          passageIds: ['lsn_pas_unknown'],
          startMs: 0,
          endMs: 1000,
        },
      ],
    },
    validPassages,
  );
  assert.equal(bad3.ok, false);
});

test('validateStructuredChunkProposal preserves explicit vs unresolved attribution and blocks uncertain elevation', () => {
  const chunkMeta = {
    chunkId: 'lsn_chk_abc123',
    sessionId: 'lsn_sess_xyz789',
    startMs: 10_000,
    endMs: 45_000,
    passageIds: ['lsn_pas_1', 'lsn_pas_2'],
  };

  const result = validateStructuredChunkProposal(
    {
      title: 'Q4 Budget Review',
      summary: 'Speakers reviewed cloud spend and flagged an unconfirmed vendor quote.',
      keyPoints: ['Cloud bill dropped 12% month-over-month'],
      topics: ['Budget', 'Infrastructure'],
      entities: ['Cloud Run'],
      facts: [
        {
          text: 'Vendor quote was around $4,200 (unclear audio)',
          attribution: 'explicit',
          confidence: 'uncertain',
          references: [{ passageId: 'lsn_pas_2', startMs: 28_000, endMs: 34_000 }],
        },
      ],
      decisions: [
        {
          text: 'Keep weekly spending cap active',
          attribution: 'explicit',
          confidence: 'high',
          references: [{ passageId: 'lsn_pas_1', startMs: 12_000, endMs: 18_000 }],
        },
      ],
      actionItems: [
        {
          description: 'Confirm invoice breakdown',
          ownerLabel: 'Speaker 1',
          attribution: 'explicit',
          confidence: 'medium',
          references: [{ passageId: 'lsn_pas_2', startMs: 35_000, endMs: 41_000 }],
        },
      ],
      questions: ['Does the quote include annual support?'],
      highlights: [
        {
          label: 'Savings milestone',
          quote: 'Our compute spend dropped twelve percent.',
          attribution: 'explicit',
          confidence: 'high',
          references: [{ passageId: 'lsn_pas_1', startMs: 10_500, endMs: 14_000 }],
        },
      ],
    },
    chunkMeta,
    { hasUncertainPassages: false },
  );

  assert.equal(result.ok, true);
  if (result.ok) {
    // Uncertain confidence must downgrade explicit -> unresolved
    assert.equal(result.value.facts[0].confidence, 'uncertain');
    assert.equal(result.value.facts[0].attribution, 'unresolved');
    // High-confidence explicit decision remains explicit
    assert.equal(result.value.decisions[0].attribution, 'explicit');
    assert.equal(result.value.actionItems[0].ownerLabel, 'Speaker 1');
    assert.equal(result.value.explicitVsInferred.length, 2);
  }

  // If chunk contains uncertain passages, high confidence claims cannot silently stay high/explicit
  const guarded = validateStructuredChunkProposal(
    {
      title: 'Noisy Segment',
      summary: 'Partial audio discussion.',
      facts: [
        {
          text: 'Unclear number stated',
          attribution: 'explicit',
          confidence: 'high',
          references: [{ passageId: 'lsn_pas_1', startMs: 10_000, endMs: 12_000 }],
        },
      ],
    },
    chunkMeta,
    { hasUncertainPassages: true },
  );
  assert.equal(guarded.ok, true);
  if (guarded.ok) {
    assert.equal(guarded.value.facts[0].confidence, 'uncertain');
    assert.equal(guarded.value.facts[0].attribution, 'unresolved');
  }

  const malformed = validateStructuredChunkProposal({ title: 'Only title' }, chunkMeta);
  assert.equal(malformed.ok, false);
});

test('validateSessionSynthesisProposal validates completed chunk synthesis and filters invalid chunk IDs', () => {
  const validChunks = new Set(['lsn_chk_1', 'lsn_chk_2']);
  const valid = validateSessionSynthesisProposal(
    {
      suggestedTitle: 'Product Roadmap Sync',
      overview: 'Aligned on Listen v1 architecture and timeline.',
      summary: 'Detailed summary of architectural milestones.',
      mainTopics: ['Architecture', 'Milestones'],
      importantDiscussions: ['Audio preservation guarantees'],
      findings: ['20K TPM pacing keeps live streaming reliable'],
      decisions: [],
      actionItems: [],
      questions: ['Which retention default should ship first?'],
      referencedChunkIds: ['lsn_chk_1', 'lsn_chk_invalid'],
    },
    'lsn_sess_1',
    validChunks,
  );

  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.deepEqual(valid.value.referencedChunkIds, ['lsn_chk_1']);
    assert.equal(valid.value.suggestedTitle, 'Product Roadmap Sync');
  }

  const invalid = validateSessionSynthesisProposal({ overview: 'Missing summary' }, 'lsn_sess_1');
  assert.equal(invalid.ok, false);
});

test('Listen prompt assets load cleanly from system-prompts/listen/LISTEN_*.md and contracts.ts stays browser-safe', () => {
  clearListenPromptCache();
  const segmenter = loadListenPrompt('context_segmenter');
  const structurer = loadListenPrompt('chunk_structurer');
  const synthesizer = loadListenPrompt('session_synthesizer');

  assert.ok(segmenter.includes(LISTEN_PROMPT_VERSIONS.context_segmenter));
  assert.ok(structurer.includes(LISTEN_PROMPT_VERSIONS.chunk_structurer));
  assert.ok(synthesizer.includes(LISTEN_PROMPT_VERSIONS.session_synthesizer));

  for (const file of Object.values(LISTEN_PROMPT_FILES)) {
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'system-prompts', 'listen', file)), true);
  }

  const contractsSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/listen/contracts.ts'),
    'utf8',
  );
  assert.doesNotMatch(contractsSource, /from ['"](node:)?(fs|path|url)['"]/);
});
