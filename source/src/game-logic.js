// منطق اللعبة النقي — قابل للاختبار من غير متصفح ولا قاعدة بيانات
import { BANK, SURPRISE_CARDS } from './content.js';

export const ROUND_PLAN = [
  'contradiction', 'mcq', 'noideal', 'fastest', 'truefalse',
  'contradiction', 'defense', 'decision', 'timetravel', 'final',
];
export const ROUND_NAMES = {
  contradiction: 'أسئلة تكشف التناقض', mcq: 'افهم نفسك', noideal: 'موقف بلا إجابة مثالية',
  fastest: 'أسرع رد صحي', truefalse: 'خرافة ولا حقيقة؟', defense: 'مواجهة: دافع عن قرارك',
  decision: 'هتعمل إيه؟', timetravel: 'لو رجع بيك الزمن', final: 'قرار الحسم المضاعف',
  riddle: 'لغز البصيرة', odd_one: 'اكتشف فخ التفكير', memory: 'ذاكرة المشاعر',
  voting: 'صوّت للأحكم', surprise: 'تحدي مفاجئ',
};
export const ROUND_SECONDS = { defense: 60, noideal: 45, timetravel: 30, final: 30, default: 25 };

function shuffle(arr, rand = Math.random) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// بناء مباراة: زوج تناقض واحد (أ في الجولة ١ وبعد ٥ جولات)، من غير تكرار،
// ولو رجع بيك الزمن مربوط بقرار حقيقي من أول جولة.
export function buildMatch({ usedIds = [], rand = Math.random } = {}) {
  const used = new Set(usedIds);
  const pick = (type) => {
    const pool = BANK.filter(i => i.type === type && !used.has(i.id));
    const item = shuffle(pool.length ? pool : BANK.filter(i => i.type === type), rand)[0];
    used.add(item.id);
    return item;
  };
  const pairs = [...new Set(BANK.filter(i => i.type === 'contradiction').map(i => i.pairId))];
  const freshPairs = pairs.filter(p => !BANK.some(i => i.pairId === p && used.has(i.id)));
  const pairId = shuffle(freshPairs.length ? freshPairs : pairs, rand)[0];
  const pairA = BANK.find(i => i.pairId === pairId && i.pairSide === 'a');
  const pairB = BANK.find(i => i.pairId === pairId && i.pairSide === 'b');
  used.add(pairA.id); used.add(pairB.id);

  const surpriseCard = shuffle(SURPRISE_CARDS, rand)[0];
  const rounds = ROUND_PLAN.map((type, idx) => {
    let item;
    if (idx === 0) item = pairA;
    else if (idx === 5) item = pairB;
    else item = pick(type);
    const round = {
      type, itemId: item.id, name: ROUND_NAMES[type], prompt: item.prompt,
      choices: item.choices, category: item.category, difficulty: item.difficulty,
      seconds: ROUND_SECONDS[type] || ROUND_SECONDS.default,
    };
    if (type === 'decision') round.surprise = surpriseCard; // كارت المفاجأة يغيّر قواعد الجولة
    if (type === 'timetravel') round.sourceRound = 0; // قرار اللاعب الحقيقي في أول جولة
    return round;
  });
  return { rounds, usedIds: [...used] };
}

export function initialState() {
  return {
    phase: 'lobby', roundIndex: -1, rounds: [], usedIds: [],
    scores: {}, answeredIds: [], defenses: [], votes: [], votedIds: [],
    history: [], reveal: null, notice: null, deadline: null,
    matchNo: 0, finishedAt: null, rev: 0, scoredRounds: [],
  };
}

// حساب نقاط جولة اختيار. answers: [{playerId, choice, at}] مرتبة بوقت الوصول
export function scoreChoiceRound(round, item, answers) {
  const points = {};
  const mult = round.type === 'final' ? 2 : 1;
  const surpriseDouble = round.surprise && ['double', 'half_time_double'].includes(round.surprise.effect) ? 2 : 1;
  if (item.correct === undefined) {
    // جولة بلا إجابة نموذجية: كل اللي جاوب ياخد نقاط مشاركة وتفكير
    for (const a of answers) points[a.playerId] = 10 * mult;
    return points;
  }
  let fastestGiven = false;
  for (const a of [...answers].sort((x, y) => x.at - y.at)) {
    if (a.choice === item.correct) {
      let p = 10 * mult * surpriseDouble;
      if (!fastestGiven && round.surprise?.effect !== 'no_speed') { p += 5; fastestGiven = true; }
      points[a.playerId] = p;
    } else {
      points[a.playerId] = 0;
    }
  }
  return points;
}

// تصويت النقاش/الدفاع: الفائز بالأصوات ياخد ٢٠ (تحدي)، والباقي حسب أصواتهم.
// التعادل: كل المتعادلين في المركز الأول ياخدوا ٢٠.
// مهم: أي لاعب وصله صوت بيتحسب حتى لو قائمة المشاركين وصلت ناقصة
// (مثلًا دفاع اتبعت في آخر لحظة ولسه ما ظهرش في نسخة المشرف من الحالة)،
// عشان صوت التصويت ما يضيعش والنقط ما تفضلش ثابتة. الدفاع النصي والصوتي
// بيعدوا هنا بنفس الطريقة بالظبط، لأن التصويت على اللاعب مش على نوع الدفاع.
export function scoreVoteRound(votes, participantIds) {
  const tally = {};
  for (const v of votes) tally[v.targetId] = (tally[v.targetId] || 0) + 1;
  const max = Math.max(0, ...Object.values(tally));
  const ids = [...new Set([...participantIds, ...Object.keys(tally)])];
  const points = {};
  for (const id of ids) {
    const c = tally[id] || 0;
    points[id] = c === 0 ? 5 : (c === max ? 20 : 10 + c * 2);
  }
  return { points, tally };
}

// تطبيق نقط جولة مرة واحدة بس: لو الجولة اتحسبت قبل كده (ريفريش، كشف
// متكرر، أو تبويبين للمشرف) النقط ما تتضافش تاني.
export function applyRoundPoints(state, points) {
  const key = `${state.matchNo}:${state.roundIndex}`;
  const scoredRounds = state.scoredRounds || [];
  if (scoredRounds.includes(key)) {
    return { scores: state.scores || {}, scoredRounds, applied: false };
  }
  return {
    scores: applyPoints(state.scores || {}, points),
    scoredRounds: [...scoredRounds, key],
    applied: true,
  };
}

// عدد اللي يقدروا يصوتوا فعلًا: محدش بيصوت لنفسه، فلو مشارك واحد بس
// هو الوحيد اللي مش هيصوت، ولو اتنين أو أكتر الكل يقدر يصوت لغيره.
export function eligibleVoterCount(playersCount, participantCount) {
  if (playersCount <= 0 || participantCount <= 0) return 0;
  return participantCount === 1 ? playersCount - 1 : playersCount;
}

// هل المرحلة اكتملت وينفع ننتقل فورًا من غير ما نستنى المؤقت؟
// ده اللي بيخلي النقط تتغير على طول بعد ما الكل يصوت، بدل انتظار ٤٥ ثانية.
export function isPhaseComplete(state, playersCount) {
  if (!playersCount) return false;
  if (state.phase === 'question') return (state.answeredIds || []).length >= playersCount;
  if (state.phase === 'defense') return (state.defenses || []).length >= playersCount;
  if (state.phase === 'vote') {
    const round = state.rounds[state.roundIndex];
    const participants = round?.type === 'defense'
      ? (state.defenses || []).length
      : (state.reveal?.entries || []).length;
    const eligible = eligibleVoterCount(playersCount, participants);
    return eligible > 0 && (state.votedIds || []).length >= eligible;
  }
  return false;
}

// قرار الانتقال بعد انتهاء وقت الجولة — قلب قاعدة «محدش جاوب؟ كمّل، ما تعيدش»
export function phaseAfterTimeout(state, answersCount) {
  const round = state.rounds[state.roundIndex];
  if (!round) return { action: 'finish' };
  if (state.phase === 'question' || state.phase === 'defense') {
    if (answersCount === 0) {
      // جولة فاضية: صفر نقاط للكل، ونكمل للجولة اللي بعدها على طول
      return state.roundIndex + 1 >= state.rounds.length
        ? { action: 'finish', noAnswer: true }
        : { action: 'next_round', noAnswer: true, nextIndex: state.roundIndex + 1 };
    }
    if (round.type === 'noideal') return { action: 'to_vote' };
    if (round.type === 'defense') return { action: 'to_vote' };
    return { action: 'reveal' };
  }
  if (state.phase === 'vote') return { action: 'reveal' };
  if (state.phase === 'reveal') {
    return state.roundIndex + 1 >= state.rounds.length
      ? { action: 'finish' }
      : { action: 'next_round', nextIndex: state.roundIndex + 1 };
  }
  return { action: 'none' };
}

export function applyPoints(scores, points) {
  const next = { ...scores };
  for (const [id, p] of Object.entries(points)) next[id] = (next[id] || 0) + p;
  return next;
}

export function leaderboard(players, scores, history = []) {
  return players
    .map(p => ({
      ...p,
      score: scores[p.id] || 0,
      correct: history.filter(h => h.playerId === p.id && h.correct).length,
      challenges: history.filter(h => h.playerId === p.id && h.challengeWin).length,
    }))
    .sort((a, b) => b.score - a.score);
}

const TRAITS = {
  bold: ['الحاسم الجريء', 'بتاخد قرارك بسرعة وبتتحمل نتيجته'],
  cautious: ['الحذر المتأني', 'بتوزن الخطوة قبل ما تخطيها'],
  heart: ['القلب الحاضر', 'مشاعرك وقيمك بيقودوا قراراتك'],
  logic: ['العقل المنظم', 'بتحلل وتقارن قبل ما تحسم'],
  social: ['ابن اللمة', 'الناس والعلاقات في قلب قرارك'],
  solo: ['المستقل الهادي', 'بتحب مساحتك وبتفكر على مهلك'],
};

// تحليل ترفيهي لأسلوب التفكير من اختيارات اللاعب الفعلية — مش تشخيص
export function thinkingStyle(playerHistory) {
  const counts = {};
  for (const h of playerHistory) if (h.tag) counts[h.tag] = (counts[h.tag] || 0) + 1;
  const total = Object.values(counts).reduce((a, b) => a + b, 0) || 1;
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const top = sorted[0]?.[0] || 'logic';
  const second = sorted[1]?.[0];
  return {
    title: TRAITS[top][0],
    description: TRAITS[top][1] + (second ? `، ولمسة من «${TRAITS[second][0]}» بتظهر وقت الزنقة.` : '.'),
    mix: sorted.map(([tag, c]) => ({ tag, label: TRAITS[tag][0], pct: Math.round((c / total) * 100) })),
    disclaimer: 'ده تحليل ترفيهي لأسلوب تفكيرك في اللعبة دي بس، مش تشخيص نفسي ولا بديل عن متخصص.',
  };
}

export function itemById(id) { return BANK.find(i => i.id === id); }
