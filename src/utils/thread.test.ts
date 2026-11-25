import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContextPayload,
  formatDayLabel,
  getTimeAwareGreeting,
  groupMessagesByDay,
  mergeTranscriptText,
  parseStoredThread,
  resolveThemePreference,
  searchMessages,
  type ChatMessage,
} from './thread';

function makeMsg(
  id: string,
  role: 'user' | 'assistant',
  content: string,
  createdAt: number,
  isError = false,
): ChatMessage {
  return { id, role, content, createdAt, isError };
}

test('groupMessagesByDay groups consecutive messages by calendar day and labels Today/Yesterday', () => {
  const now = new Date(2026, 10, 23, 14, 0, 0).getTime(); // Nov 23, 2026
  const yesterday = new Date(2026, 10, 22, 21, 15, 0).getTime();
  const earlier = new Date(2026, 10, 18, 9, 30, 0).getTime();

  const messages: ChatMessage[] = [
    makeMsg('1', 'user', 'First note', earlier),
    makeMsg('2', 'assistant', 'Noted.', earlier + 1000),
    makeMsg('3', 'user', 'Checking in', yesterday),
    makeMsg('4', 'user', 'Morning thought', now - 3600_000),
    makeMsg('5', 'assistant', 'Right here.', now - 3500_000),
  ];

  const groups = groupMessagesByDay(messages, now);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].label, 'Nov 18');
  assert.equal(groups[0].messages.length, 2);
  assert.equal(groups[1].label, 'Yesterday');
  assert.equal(groups[1].messages.length, 1);
  assert.equal(groups[2].label, 'Today');
  assert.equal(groups[2].messages.length, 2);
});

test('formatDayLabel includes year when message is from a different year', () => {
  const now = new Date(2026, 10, 23, 14, 0, 0).getTime();
  const lastYear = new Date(2025, 4, 10, 10, 0, 0).getTime();
  assert.equal(formatDayLabel(lastYear, now), 'May 10, 2025');
});

test('buildContextPayload preserves recent turns and silently condenses older turns while excluding errors', () => {
  const base = 1700000000000;
  const messages: ChatMessage[] = [
    makeMsg('1', 'user', 'I prefer minimal black and white interfaces.', base),
    makeMsg('2', 'assistant', 'Got it. Crisp monochrome only.', base + 1000),
    makeMsg('3', 'assistant', 'Network hiccup', base + 2000, true),
    makeMsg('4', 'user', 'Let us plan Tuesday.', base + 3000),
    makeMsg('5', 'assistant', 'Three priorities work best.', base + 4000),
  ];

  const payload = buildContextPayload(messages, 2);
  assert.equal(payload.messages.length, 2);
  assert.equal(payload.messages[0].content, 'Let us plan Tuesday.');
  assert.equal(payload.messages[1].content, 'Three priorities work best.');
  assert.match(payload.contextSummary, /User: I prefer minimal black and white interfaces\./);
  assert.match(payload.contextSummary, /Miruo: Got it\. Crisp monochrome only\./);
  assert.doesNotMatch(payload.contextSummary, /Network hiccup/);
});

test('searchMessages filters case-insensitively and returns all when blank', () => {
  const base = 1700000000000;
  const messages: ChatMessage[] = [
    makeMsg('1', 'user', 'Tokyo coffee shops in Shibuya', base),
    makeMsg('2', 'assistant', 'Koffee Mameya is worth a stop.', base + 1000),
    makeMsg('3', 'user', 'Remind me about the architecture essay', base + 2000),
  ];

  assert.equal(searchMessages(messages, '').length, 3);
  assert.equal(searchMessages(messages, '   ').length, 3);

  const hits = searchMessages(messages, 'SHIBUYA');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, '1');
});

test('parseStoredThread handles null, malformed JSON, and invalid items safely', () => {
  assert.deepEqual(parseStoredThread(null), []);
  assert.deepEqual(parseStoredThread('{bad json'), []);
  assert.deepEqual(parseStoredThread('{"not":"array"}'), []);

  const mixed = JSON.stringify([
    { id: 'a', role: 'user', content: 'Hello', createdAt: 1000 },
    { id: 'b', role: 'system', content: 'Invalid role', createdAt: 2000 },
    { role: 'assistant', content: 'Missing id', createdAt: 3000 },
  ]);
  const parsed = parseStoredThread(mixed);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'a');
});

test('getTimeAwareGreeting adapts cleanly across day parts', () => {
  assert.match(getTimeAwareGreeting(8), /Morning/);
  assert.match(getTimeAwareGreeting(14), /mind/);
  assert.match(getTimeAwareGreeting(20), /Evening/);
  assert.match(getTimeAwareGreeting(1), /Late night/);
});

test('mergeTranscriptText composes spoken segments naturally with spacing and punctuation', () => {
  assert.equal(mergeTranscriptText('', 'hello world'), 'hello world');
  assert.equal(mergeTranscriptText('hello', ''), 'hello');
  assert.equal(mergeTranscriptText('hello', 'world'), 'hello world');
  assert.equal(mergeTranscriptText('hello ', 'world'), 'hello world');
  assert.equal(mergeTranscriptText('hello', ', miruo'), 'hello, miruo');
});

test('resolveThemePreference follows system theme unless an explicit override is saved', () => {
  assert.equal(resolveThemePreference({ savedTheme: null, systemPrefersDark: true }), 'dark');
  assert.equal(resolveThemePreference({ savedTheme: null, systemPrefersDark: false }), 'light');
  assert.equal(resolveThemePreference({ savedTheme: 'unknown', systemPrefersDark: false }), 'light');
  assert.equal(resolveThemePreference({ savedTheme: 'light', systemPrefersDark: true }), 'light');
  assert.equal(resolveThemePreference({ savedTheme: 'dark', systemPrefersDark: false }), 'dark');
});
