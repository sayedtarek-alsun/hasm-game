import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BANK, BANK_STATS, SURPRISE_CARDS } from '../src/content.js';
import {
  buildMatch, initialState, scoreChoiceRound, scoreVoteRound,
  phaseAfterTimeout, thinkingStyle, itemById,
} from '../src/game-logic.js';

test('bank size and structure', () => {
  assert.equal(BANK_STATS.total, 244);
  assert.equal(BANK_STATS.contradictionPairs, 30);
  assert.equal(BANK_STATS.noideal, 40);
  assert.equal(BANK_STATS.defense, 18);
  assert.equal(SURPRISE_CARDS.length, 24);
  assert.equal(new Set(BANK.map(i => i.id)).size, BANK.length, 'ids unique');
  assert.equal(new Set(BANK.map(i => i.prompt)).size, BANK.length, 'prompts unique');
  for (const i of BANK) {
    assert.ok(i.choices.length >= 2, i.id);
    assert.ok(i.category && i.difficulty && i.insight, i.id);
  }
});

test('match plan: contradiction pair split across rounds, timetravel sourced', () => {
  const { rounds } = buildMatch();
  assert.equal(rounds.length, 10);
  assert.equal(rounds[0].type, 'contradiction');
  assert.equal(rounds[5].type, 'contradiction');
  const a = itemById(rounds[0].itemId), b = itemById(rounds[5].itemId);
  assert.equal(a.pairId, b.pairId);
  assert.notEqual(a.id, b.id);
  assert.equal(rounds[8].type, 'timetravel');
  assert.equal(rounds[8].sourceRound, 0);
  assert.ok(rounds[7].surprise, 'surprise card on decision round');
  assert.equal(new Set(rounds.map(r => r.itemId)).size, 10, 'no repeats in match');
});

test('scoring: correct 10, fastest +5, final doubled', () => {
  const item = BANK.find(i => i.type === 'mcq');
  const round = { type: 'mcq' };
  const pts = scoreChoiceRound(round, item, [
    { playerId: 'p2', choice: item.correct, at: 200 },
    { playerId: 'p1', choice: item.correct, at: 100 },
    { playerId: 'p3', choice: (item.correct + 1) % item.choices.length, at: 50 },
  ]);
  assert.equal(pts.p1, 15);
  assert.equal(pts.p2, 10);
  assert.equal(pts.p3, 0);
  const fin = scoreChoiceRound({ type: 'final' }, item, [{ playerId: 'p1', choice: item.correct, at: 1 }]);
  assert.equal(fin.p1, 25); // 10*2 + 5 fastest
});

test('vote scoring: winner gets challenge 20', () => {
  const { points } = scoreVoteRound(
    [{ targetId: 'a' }, { targetId: 'a' }, { targetId: 'b' }], ['a', 'b', 'c']);
  assert.equal(points.a, 20);
  assert.ok(points.b >= 10);
  assert.equal(points.c, 5);
});

test('zero-answer round advances without repeating', () => {
  const { rounds } = buildMatch();
  const s = { ...initialState(), phase: 'question', roundIndex: 2, rounds };
  const next = phaseAfterTimeout(s, 0);
  assert.equal(next.action, 'next_round');
  assert.equal(next.nextIndex, 3);
  assert.equal(next.noAnswer, true);
  const last = { ...s, roundIndex: 9 };
  assert.deepEqual(phaseAfterTimeout(last, 0), { action: 'finish', noAnswer: true });
  const defenseEmpty = { ...s, phase: 'defense', roundIndex: 6 };
  assert.equal(phaseAfterTimeout(defenseEmpty, 0).action, 'next_round');
});

test('answered rounds go to reveal or vote', () => {
  const { rounds } = buildMatch();
  const s = { ...initialState(), phase: 'question', roundIndex: 1, rounds };
  assert.equal(phaseAfterTimeout(s, 3).action, 'reveal');
  assert.equal(phaseAfterTimeout({ ...s, roundIndex: 2 }, 3).action, 'to_vote'); // noideal
  assert.equal(phaseAfterTimeout({ ...s, phase: 'defense', roundIndex: 6 }, 2).action, 'to_vote');
  assert.equal(phaseAfterTimeout({ ...s, phase: 'reveal', roundIndex: 9 }, 0).action, 'finish');
});

test('thinking style analysis has disclaimer', () => {
  const style = thinkingStyle([{ tag: 'bold' }, { tag: 'bold' }, { tag: 'heart' }]);
  assert.ok(style.title.length > 0);
  assert.match(style.disclaimer, /مش تشخيص/);
});

test('simplicity limits: prompt <=12 words, choices 4 (true/false 2), each <=4 words', () => {
  const w = s => s.trim().split(/\s+/).length;
  let maxPrompt = 0, maxChoice = 0;
  for (const i of BANK) {
    maxPrompt = Math.max(maxPrompt, w(i.prompt));
    assert.ok(w(i.prompt) <= 12, `${i.id} prompt ${w(i.prompt)} words: ${i.prompt}`);
    assert.equal(i.choices.length, i.type === 'truefalse' ? 2 : 4, `${i.id} choice count`);
    for (const c of i.choices) {
      maxChoice = Math.max(maxChoice, w(c.t));
      assert.ok(w(c.t) <= 4, `${i.id} choice ${w(c.t)} words: ${c.t}`);
    }
    assert.ok(!/[.؟!].*[.؟!]/.test(i.insight.replace(/[!]$/, '')), `${i.id} insight one sentence`);
  }
  console.log(`maxPromptWords=${maxPrompt} maxChoiceWords=${maxChoice} overLimit=0`);
});
