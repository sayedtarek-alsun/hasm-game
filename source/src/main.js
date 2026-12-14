import { createClient } from '@supabase/supabase-js';
import './style.css';
import { BANK_STATS } from './content.js';
import {
  buildMatch, initialState, scoreChoiceRound, scoreVoteRound, phaseAfterTimeout,
  applyRoundPoints, isPhaseComplete, leaderboard, thinkingStyle, itemById, ROUND_NAMES,
} from './game-logic.js';

const cfg = window.GAME_CONFIG || {};
const SUPABASE_URL = cfg.supabaseUrl || import.meta.env.VITE_SUPABASE_URL || '';
const SUPABASE_KEY = cfg.supabaseAnonKey || import.meta.env.VITE_SUPABASE_ANON_KEY || '';
const app = document.getElementById('app');
const AVATARS = ['🦁','🦊','🐺','🦅','🐬','🦉','🐴','🦋','⭐','🔥'];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

if (!SUPABASE_URL || !SUPABASE_KEY) {
  app.innerHTML = `
    <h1>مين يقدر <span class="gold">يحسم؟</span></h1>
    <p class="slogan">افهم نفسك.. واحسم قرارك!</p>
    <div class="card">
      <h2>⚙️ اللعبة محتاجة إعداد بسيط الأول</h2>
      <p>النسخة دي بتشتغل على قاعدة بيانات Supabase بتاعتك إنت، عشان الغرف والمباريات تتحفظ عندك وصحابك يدخلوا من موبايلاتهم بلينك عام.</p>
      <ol>
        <li>اعمل مشروع مجاني على <b>supabase.com</b></li>
        <li>شغّل ملف <b>supabase/schema.sql</b> في SQL Editor</li>
        <li>افتح ملف <b>config.js</b> اللي جنب الصفحة دي وحط فيه رابط المشروع ومفتاح <b>anon</b></li>
        <li>حدّث الصفحة، واللعبة هتشتغل على طول</li>
      </ol>
      <p class="small">الخطوات بالتفصيل في ملف README اللي مع اللعبة. ما تحطش مفتاح service_role في أي ملف بيتنشر، ده سري.</p>
    </div>`;
  throw new Error('missing supabase config');
}

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
let session = JSON.parse(localStorage.getItem('hsm-session') || 'null');
let room = null, players = [], myAnswer = null, myVote = null, pickedAvatar = AVATARS[0];
let recorder = null, recordedBlob = null, recordTimer = null, lastReactionAt = new Date().toISOString();
const isHost = () => !!(session && session.hostToken);
const state = () => room?.state || initialState();
const me = () => players.find(p => p.id === session?.playerId);

function saveSession(s) { session = s; localStorage.setItem('hsm-session', JSON.stringify(s)); }

async function fetchRoom() {
  if (!session) return;
  const { data } = await sb.from('rooms').select('id,code,host_player_id,state,updated_at').eq('code', session.code).single();
  if (!data) return;
  // طلب قديم وصل متأخر ما يرجعش بالحالة لورا ويمسح دفاعات أو نقط اتحسبت
  if (room && (data.state?.rev || 0) < (room.state?.rev || 0)) return;
  room = data;
  const { data: ps } = await sb.from('players').select('id,name,avatar,is_host,joined_at').eq('room_id', room.id).order('joined_at');
  players = ps || [];
  render();
}

function subscribe() {
  sb.channel('room-' + session.code)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'rooms', filter: `code=eq.${session.code}` }, fetchRoom)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'players', filter: `room_id=eq.${session.roomId}` }, fetchRoom)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'reactions', filter: `room_id=eq.${session.roomId}` },
      payload => floatEmoji(payload.new.emoji))
    .subscribe();
  setInterval(fetchRoom, 2500); // بديل احتياطي لو الـ realtime وقع
  setInterval(tick, 1000);
}

function floatEmoji(e) {
  const el = document.createElement('div');
  el.className = 'float'; el.textContent = e;
  el.style.left = (20 + Math.random() * 60) + '%';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2500);
}

async function hostSetState(newState) {
  const withRev = { ...newState, rev: Math.max(state().rev || 0, newState.rev || 0) + 1 };
  const { error } = await sb.rpc('host_update_state', { p_code: session.code, p_host_token: session.hostToken, p_state: withRev });
  if (error) {
    // ما نعرضش حالة ما اتحفظتش في السيرفر، عشان النقط ما تظهرش وبعدين ترجع
    console.error(error);
    await fetchRoom();
    return false;
  }
  room.state = withRev; render();
  return true;
}

// أحدث حالة من السيرفر قبل أي انتقال، عشان دفاع أو صوت وصل في آخر لحظة
// ما يتمسحش لما المشرف يكتب الحالة اللي عنده فوق حالة السيرفر.
async function freshState() {
  const { data } = await sb.from('rooms').select('id,code,host_player_id,state,updated_at').eq('code', session.code).single();
  if (data && (data.state?.rev || 0) >= (room?.state?.rev || 0)) room = data;
  return state();
}

// ---------- سير المباراة (المشرف هو اللي بيحرك المراحل، والحالة في السيرفر) ----------
async function startMatch() {
  const prev = state();
  const { rounds, usedIds } = buildMatch({ usedIds: prev.usedIds || [] });
  const s = {
    ...initialState(), phase: 'question', roundIndex: 0, rounds, usedIds,
    matchNo: (prev.matchNo || 0) + 1, deadline: Date.now() + rounds[0].seconds * 1000,
    notice: null,
  };
  myAnswer = null; myVote = null;
  await hostSetState(s);
}

async function goNextRound(s, nextIndex, notice) {
  const round = s.rounds[nextIndex];
  await hostSetState({
    ...s, phase: round.type === 'defense' ? 'defense' : 'question',
    roundIndex: nextIndex, answeredIds: [], votedIds: [], defenses: [], reveal: null,
    deadline: Date.now() + round.seconds * 1000, notice: notice || null,
  });
  myAnswer = null; myVote = null;
}

async function finishMatch(s, notice) {
  // مسح تسجيلات الدفاع من التخزين عند انتهاء المباراة
  const paths = (s.clipPaths || []);
  if (paths.length) await sb.storage.from('defense-clips').remove(paths);
  await hostSetState({ ...s, phase: 'finished', deadline: null, finishedAt: Date.now(), notice: notice || null, clipPaths: [] });
}

async function revealRound(s) {
  const round = s.rounds[s.roundIndex];
  const item = itemById(round.itemId);
  let points = {}, reveal = { insight: item.insight, points };
  let historyAdd = [];

  if (s.phase === 'vote') {
    const { data: votes } = await sb.rpc('reveal_votes', {
      p_code: session.code, p_host_token: session.hostToken, p_match_no: s.matchNo, p_round_index: s.roundIndex });
    const participants = round.type === 'defense'
      ? s.defenses.map(d => d.playerId)
      : (s.reveal?.entries || []).map(e => e.playerId);
    const res = scoreVoteRound(votes || [], participants);
    points = res.points; reveal = { ...reveal, tally: res.tally, points };
    historyAdd = Object.keys(points).map(id => ({ playerId: id, round: s.roundIndex, type: round.type, challengeWin: points[id] >= 20 }));
  } else {
    const { data: answers } = await sb.rpc('reveal_answers', {
      p_code: session.code, p_host_token: session.hostToken, p_match_no: s.matchNo, p_round_index: s.roundIndex });
    const ans = answers || [];
    if (round.type === 'contradiction' || round.type === 'timetravel') {
      for (const a of ans) points[a.playerId] = 15; // الثبات وتغيير الرأي الاتنين بياخدوا نفس النقط
    } else {
      points = scoreChoiceRound(round, item, ans);
    }
    reveal = { ...reveal, correct: item.correct, answers: ans, points };
    if (round.type === 'contradiction' && s.roundIndex > 0) {
      const first = s.history.filter(h => h.round === 0);
      reveal.consistency = ans.map(a => {
        const before = first.find(h => h.playerId === a.playerId);
        const tagNow = round.choices[a.choice]?.tag;
        return { playerId: a.playerId, changed: !!before && before.tag !== tagNow };
      });
    }
    historyAdd = ans.map(a => ({
      playerId: a.playerId, round: s.roundIndex, type: round.type, choice: a.choice,
      choiceText: round.choices[a.choice]?.t, tag: round.choices[a.choice]?.tag,
      correct: item.correct !== undefined && a.choice === item.correct,
    }));
  }
  const applied = applyRoundPoints(s, points);
  await hostSetState({
    ...s, phase: 'reveal', reveal, scores: applied.scores, scoredRounds: applied.scoredRounds,
    history: applied.applied ? [...s.history, ...historyAdd] : s.history,
    deadline: Date.now() + 14000, notice: null,
  });
}

async function toVotePhase(s) {
  const round = s.rounds[s.roundIndex];
  let reveal = s.reveal;
  if (round.type === 'noideal') {
    const { data: answers } = await sb.rpc('reveal_answers', {
      p_code: session.code, p_host_token: session.hostToken, p_match_no: s.matchNo, p_round_index: s.roundIndex });
    reveal = { entries: (answers || []).map(a => ({ playerId: a.playerId, choice: a.choice, reason: a.reason })) };
    const item = itemById(round.itemId);
    const hist = (answers || []).map(a => ({
      playerId: a.playerId, round: s.roundIndex, type: round.type, choice: a.choice,
      choiceText: round.choices[a.choice]?.t, tag: round.choices[a.choice]?.tag }));
    s = { ...s, history: [...s.history, ...hist] };
    void item;
  }
  await hostSetState({ ...s, phase: 'vote', reveal, votedIds: [], deadline: Date.now() + 45000, notice: null });
  myVote = null;
}

let handlingTimeout = false;
async function tick() {
  const t = document.getElementById('timer');
  const s = state();
  if (t && s.deadline) t.textContent = Math.max(0, Math.ceil((s.deadline - Date.now()) / 1000));
  if (!isHost() || !room || handlingTimeout) return;
  if (['lobby', 'finished'].includes(s.phase)) return;
  const timedOut = s.deadline && Date.now() >= s.deadline;
  if (!timedOut && !isPhaseComplete(s, players.length)) return;
  handlingTimeout = true;
  try {
    const s = await freshState();
    if (['lobby', 'finished'].includes(s.phase)) return;
    if (!(s.deadline && Date.now() >= s.deadline) && !isPhaseComplete(s, players.length)) return;
    const round = s.rounds[s.roundIndex];
    const count = s.phase === 'defense' ? (s.defenses || []).length
      : s.phase === 'vote' ? (s.votedIds || []).length
      : (s.answeredIds || []).length;
    const next = phaseAfterTimeout(s, count);
    if (next.action === 'next_round') {
      await goNextRound(s, next.nextIndex, next.noAnswer ? 'محدش جاوب في الجولة دي، فكمّلنا على طول من غير ما نعيدها.' : null);
    } else if (next.action === 'finish') {
      if (s.phase === 'reveal' || next.noAnswer) await finishMatch(s, next.noAnswer ? 'آخر جولة عدت من غير إجابات، وخلصت المباراة.' : null);
      else await revealRound(s);
    } else if (next.action === 'to_vote') {
      await toVotePhase(s);
    } else if (next.action === 'reveal') {
      await revealRound(s);
    }
    void round;
  } finally { handlingTimeout = false; }
}

// ---------- أفعال اللاعب ----------
async function answer(choice) {
  const s = state(); const round = s.rounds[s.roundIndex];
  const reason = document.getElementById('reason')?.value || '';
  myAnswer = choice; render();
  await sb.rpc('submit_answer', {
    p_code: session.code, p_player_id: session.playerId, p_token: session.playerToken,
    p_match_no: s.matchNo, p_round_index: s.roundIndex, p_choice: choice, p_reason: reason });
  void round; fetchRoom();
}
async function vote(targetId) {
  const s = state(); myVote = targetId; render();
  await sb.rpc('submit_vote', {
    p_code: session.code, p_player_id: session.playerId, p_token: session.playerToken,
    p_match_no: s.matchNo, p_round_index: s.roundIndex, p_target_id: targetId });
  fetchRoom();
}
async function react(emoji) {
  floatEmoji(emoji);
  await sb.from('reactions').insert({ room_id: session.roomId, player_id: session.playerId, emoji });
}

// ---------- الدفاع الصوتي ----------
async function startRecording() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = e => chunks.push(e.data);
    recorder.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      recordedBlob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      render();
    };
    recorder.start();
    render();
    let left = 30;
    recordTimer = setInterval(() => {
      left -= 1;
      const el = document.getElementById('rec-left'); if (el) el.textContent = left;
      if (left <= 0) stopRecording();
    }, 1000);
  } catch {
    alert('الميكروفون مش متاح أو الإذن اترفض. تقدر تكتب دفاعك نصيًا وهتاخد نفس النقط.');
  }
}
function stopRecording() {
  clearInterval(recordTimer);
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  recorder = null;
}
async function submitDefense() {
  const s = state();
  const text = document.getElementById('defense-text')?.value?.trim();
  let entry;
  if (recordedBlob) {
    const path = `${session.code}/${s.matchNo}-${s.roundIndex}-${session.playerId}.webm`;
    const { error } = await sb.storage.from('defense-clips').upload(path, recordedBlob, { upsert: true });
    if (error) { alert('حصلت مشكلة في رفع التسجيل، جرّب النص بدل الصوت.'); return; }
    const { data } = sb.storage.from('defense-clips').getPublicUrl(path);
    entry = { playerId: session.playerId, name: me()?.name, kind: 'audio', url: data.publicUrl, path };
    if (isHost()) { /* المشرف بيجمع المسارات للمسح في الآخر */ }
  } else if (text) {
    entry = { playerId: session.playerId, name: me()?.name, kind: 'text', text };
  } else { alert('سجّل دفاعك أو اكتبه الأول.'); return; }
  await sb.rpc('submit_defense', { p_code: session.code, p_player_id: session.playerId, p_token: session.playerToken, p_entry: entry });
  recordedBlob = null;
  fetchRoom();
}

// ---------- الواجهة ----------
function header() {
  return `<h1>مين يقدر <span class="gold">يحسم؟</span></h1><p class="slogan">افهم نفسك.. واحسم قرارك! 🔥</p>`;
}
function leaderboardHtml(s) {
  const rows = leaderboard(players, s.scores, s.history);
  return `<div class="card"><h3>🏆 الترتيب الحي</h3><table>
    <tr><th>#</th><th>اللاعب</th><th>النقط</th><th>إجابات صح</th><th>تحديات</th></tr>
    ${rows.map((p, i) => `<tr class="${i === 0 && p.score > 0 ? 'first' : ''}"><td>${i + 1}</td><td>${esc(p.avatar)} ${esc(p.name)}${p.is_host ? ' 👑' : ''}</td><td>${p.score}</td><td>${p.correct}</td><td>${p.challenges}</td></tr>`).join('')}
  </table></div>`;
}
function reactionsHtml() {
  return `<div class="reactions">${['👏','🔥','🤔','😂','❤️'].map(e => `<button onclick="window.__react('${e}')">${e}</button>`).join('')}</div>`;
}

function render() {
  if (!session || !room) return renderHome();
  const s = state();
  const round = s.rounds[s.roundIndex];
  let body = header();
  if (s.notice) body += `<div class="notice">${esc(s.notice)}</div>`;

  if (s.phase === 'lobby') {
    const link = `${location.origin}${location.pathname}?room=${session.code}`;
    body += `<div class="card"><p class="meta">كود الغرفة — ابعته لصحابك يدخلوا بيه من موبايلاتهم</p>
      <div class="code">${esc(session.code)}</div>
      <button class="ghost" onclick="navigator.clipboard.writeText('${link}');this.textContent='اتنسخ اللينك ✅'">انسخ لينك الدعوة</button>
      <h3>اللاعبين (${players.length})</h3>
      <div class="players">${players.map(p => `<span class="player ${p.is_host ? 'host' : ''}">${esc(p.avatar)} ${esc(p.name)}${p.is_host ? ' 👑 المشرف' : ''}</span>`).join('')}</div>
      ${isHost()
        ? `<button class="gold" onclick="window.__start()">ابدأ المباراة 🔥</button><p class="small">١٠ جولات: تناقض، مواقف بلا إجابة مثالية، دفاع صوتي، كارت مفاجأة، لو رجع بيك الزمن، وقرار الحسم. بنك الأسئلة ${BANK_STATS.total} موقف مصري.</p>`
        : '<p class="meta">مستني المشرف يبدأ المباراة…</p>'}
    </div>`;
  } else if (s.phase === 'finished') {
    const rows = leaderboard(players, s.scores, s.history);
    const mine = thinkingStyle(s.history.filter(h => h.playerId === session.playerId));
    body += `<div class="card"><h2 style="text-align:center">🎉 خلصت المباراة!</h2>
      <p style="text-align:center;font-size:1.3rem">الفائز: <b style="color:var(--gold)">${esc(rows[0]?.avatar || '')} ${esc(rows[0]?.name || '')}</b> بـ ${rows[0]?.score || 0} نقطة</p>
      <h3>تحليل أسلوب تفكيرك (ترفيهي)</h3>
      <p><b>${esc(mine.title)}</b> — ${esc(mine.description)}</p>
      ${mine.mix.map(m => `<p class="small">${esc(m.label)}: ${m.pct}٪</p>`).join('')}
      <p class="small">${esc(mine.disclaimer)}</p>
      ${isHost() ? '<button class="gold" onclick="window.__start()">العب تاني بنفس اللاعبين 🔁</button>' : '<p class="meta">المشرف يقدر يبدأ مباراة جديدة بنفس اللاعبين.</p>'}
    </div>` + leaderboardHtml(s);
  } else if (round) {
    body += `<div class="card">
      <p class="meta">الجولة ${s.roundIndex + 1} من ${s.rounds.length} — ${esc(round.name)} · ${esc(round.category)} · ${esc(round.difficulty)}</p>
      <div class="timer" id="timer">--</div>
      ${round.surprise ? `<div class="surprise">🎴 <b>${esc(round.surprise.t)}</b><br>${esc(round.surprise.d)}</div>` : ''}
      <h2>${esc(round.prompt)}</h2>
      ${round.type === 'timetravel' ? timetravelHtml(s) : ''}
      ${phaseHtml(s, round)}
      ${reactionsHtml()}
      ${isHost() ? `<button class="ghost" onclick="window.__skip()">تخطي المرحلة (مشرف) ⏭️</button>` : ''}
    </div>` + leaderboardHtml(s);
  }
  body += `<p class="small" style="text-align:center">لعبة تأمل وترفيه، مش تشخيص نفسي ولا بديل عن متخصص. · <a href="#" onclick="localStorage.removeItem('hsm-session');location.reload();return false">اخرج من الغرفة</a></p>`;
  app.innerHTML = body;
  tick();
}

function timetravelHtml(s) {
  const mine = s.history.find(h => h.round === 0 && h.playerId === session.playerId);
  return mine
    ? `<div class="notice">قرارك اللي خدته في أول جولة كان: <b>«${esc(mine.choiceText)}»</b></div>`
    : '<div class="notice">ما جاوبتش في أول جولة، اختار دلوقتي كأن الزمن رجع بيك.</div>';
}

function phaseHtml(s, round) {
  if (s.phase === 'question') {
    const answered = (s.answeredIds || []).length;
    return `
      ${round.type === 'noideal' ? '<p class="meta">مفيش إجابة مثالية هنا، اختار واكتب سببك، وبعدين هنصوت على أحكم تعليل.</p>' : ''}
      ${round.choices.map((c, i) => `<button class="choice ${myAnswer === i ? 'picked' : ''}" ${myAnswer !== null ? 'disabled' : ''} onclick="window.__answer(${i})">${esc(c.t)}</button>`).join('')}
      ${round.type === 'noideal' && myAnswer === null ? '<textarea id="reason" placeholder="سبب اختيارك في سطر أو اتنين…" maxlength="500"></textarea><p class="small">اكتب السبب الأول وبعدين اختار.</p>' : ''}
      <p class="meta">${myAnswer !== null ? 'اتسجلت إجابتك ✅ مستني باقي اللاعبين…' : ''} جاوب ${answered} من ${players.length}</p>`;
  }
  if (s.phase === 'defense') {
    const mine = (s.defenses || []).some(d => d.playerId === session.playerId);
    if (mine) return `<p class="meta">اتسجل دفاعك ✅ مستني باقي اللاعبين… (${(s.defenses || []).length} من ${players.length})</p>`;
    return `
      <p class="meta">دافع عن قرارك في ٣٠ ثانية بصوتك. التسجيل بيظهر للغرفة دي في المباراة دي بس، وبيتمسح لما المباراة تخلص.</p>
      ${recorder
        ? `<p class="timer">🔴 بيسجل… باقي <span id="rec-left">30</span> ثانية</p><button onclick="window.__stopRec()">وقف التسجيل</button>`
        : recordedBlob
          ? `<audio controls src="${URL.createObjectURL(recordedBlob)}"></audio>
             <div class="row"><button class="ghost" onclick="window.__discardRec()">سجّل من جديد</button>
             <button class="gold" onclick="window.__submitDefense()">ابعت الدفاع 🎙️</button></div>`
          : `<button onclick="window.__startRec()">🎙️ ابدأ التسجيل (٣٠ ثانية)</button>`}
      <textarea id="defense-text" placeholder="أو اكتب دفاعك هنا لو الميكروفون مش متاح — نفس النقط بالظبط" maxlength="500"></textarea>
      ${!recordedBlob ? '<button class="ghost" onclick="window.__submitDefense()">ابعت الدفاع النصي</button>' : ''}`;
  }
  if (s.phase === 'vote') {
    if (round.type === 'defense') {
      return `<p class="meta">اسمع الدفاعات وصوّت للأقنع (مش لنفسك):</p>` +
        (s.defenses || []).map(d => `
          <div class="card" style="margin:10px 0">
            <b>${esc(d.name || 'لاعب')}</b>
            ${d.kind === 'audio' ? `<audio controls src="${esc(d.url)}"></audio>` : `<p>${esc(d.text)}</p>`}
            ${d.playerId !== session.playerId
              ? `<button class="choice ${myVote === d.playerId ? 'picked' : ''}" ${myVote ? 'disabled' : ''} onclick="window.__vote('${d.playerId}')">ده الأقنع 👏</button>`
              : '<p class="small">ده دفاعك إنت</p>'}
            ${isHost() ? `<button class="ghost" onclick="window.__removeDefense('${d.playerId}')">حذف الدفاع (مشرف)</button>` : ''}
          </div>`).join('') +
        `<p class="meta">صوّت ${(s.votedIds || []).length} من ${players.length}</p>`;
    }
    const entries = s.reveal?.entries || [];
    return `<p class="meta">دي تعليلات اللاعبين من غير أسماء. صوّت لأحكم تعليل:</p>` +
      entries.map((e, i) => `
        <button class="choice ${myVote === e.playerId ? 'picked' : ''}" ${myVote || e.playerId === session.playerId ? 'disabled' : ''} onclick="window.__vote('${e.playerId}')">
          تعليل ${i + 1}: «${esc(e.reason || round.choices[e.choice]?.t || '')}»${e.playerId === session.playerId ? ' (بتاعك)' : ''}
        </button>`).join('') +
      `<p class="meta">صوّت ${(s.votedIds || []).length} من ${players.length}</p>`;
  }
  if (s.phase === 'reveal') {
    const r = s.reveal || {};
    let extra = '';
    if (r.answers) {
      extra = r.answers.map(a => {
        const p = players.find(x => x.id === a.playerId);
        return `<p>${esc(p?.avatar || '')} ${esc(p?.name || 'لاعب')}: «${esc(round.choices[a.choice]?.t || '')}» <b>+${r.points?.[a.playerId] || 0}</b></p>`;
      }).join('');
    }
    if (r.consistency) {
      extra += r.consistency.map(c => {
        const p = players.find(x => x.id === c.playerId);
        return `<p>${esc(p?.name || 'لاعب')}: ${c.changed ? 'قراره اتغير حسب الموقف 🔄' : 'قراره ثابت على نفس المبدأ ✅'}</p>`;
      }).join('');
    }
    if (r.tally) {
      extra += Object.entries(r.tally).map(([id, c]) => {
        const p = players.find(x => x.id === id);
        return `<p>${esc(p?.avatar || '')} ${esc(p?.name || 'لاعب')}: ${c} صوت <b>+${r.points?.[id] || 0}</b></p>`;
      }).join('');
    }
    return `
      ${round.choices.map((c, i) => `<button class="choice ${r.correct === i ? 'correct' : ''}" disabled>${esc(c.t)}${r.correct === i ? ' ✅' : ''}</button>`).join('')}
      ${extra}
      <div class="notice">💡 ${esc(r.insight || '')}</div>
      <p class="meta">الجولة الجاية بعد ثواني…</p>`;
  }
  return '';
}

function renderHome() {
  const prefill = new URLSearchParams(location.search).get('room') || '';
  app.innerHTML = header() + `
    <div class="card">
      <h2>العب مع صحابك من موبايلاتهم 📱</h2>
      <p class="meta">لعبة علم نفس وقرارات حياتية بالعامية المصرية — ${BANK_STATS.total} موقف، دفاع صوتي، أسئلة تكشف التناقض، وجولة «لو رجع بيك الزمن».</p>
      <input id="name" placeholder="اسمك في اللعبة" maxlength="30" />
      <div class="avatars">${AVATARS.map(a => `<button class="${a === pickedAvatar ? 'picked' : ''}" onclick="window.__avatar('${a}')">${a}</button>`).join('')}</div>
      <button class="gold" onclick="window.__create()">اعمل غرفة جديدة 👑</button>
      <div class="row">
        <input id="code" placeholder="كود الغرفة" maxlength="6" value="${esc(prefill)}" style="text-transform:uppercase;text-align:center;letter-spacing:.3em" />
      </div>
      <button onclick="window.__join()">ادخل بالكود 🚪</button>
      <p class="small">من غير حسابات ولا تسجيل: اسمك وكود الغرفة بس.</p>
    </div>`;
}

window.__avatar = a => { pickedAvatar = a; renderHome(); };
window.__create = async () => {
  const name = document.getElementById('name').value.trim();
  if (!name) return alert('اكتب اسمك الأول');
  const { data, error } = await sb.rpc('create_room', { p_name: name, p_avatar: pickedAvatar, p_state: initialState() });
  if (error) return alert('حصلت مشكلة: ' + error.message);
  saveSession(data); subscribe(); fetchRoom();
};
window.__join = async () => {
  const name = document.getElementById('name').value.trim();
  const code = document.getElementById('code').value.trim().toUpperCase();
  if (!name || code.length !== 6) return alert('اكتب اسمك وكود الغرفة (٦ حروف)');
  const { data, error } = await sb.rpc('join_room', { p_code: code, p_name: name, p_avatar: pickedAvatar });
  if (error) return alert(error.message.includes('room_not_found') ? 'الكود ده مش موجود، اتأكد منه' : 'حصلت مشكلة: ' + error.message);
  saveSession(data); subscribe(); fetchRoom();
};
window.__start = startMatch;
window.__answer = answer;
window.__vote = vote;
window.__react = react;
window.__startRec = startRecording;
window.__stopRec = stopRecording;
window.__discardRec = () => { recordedBlob = null; render(); };
window.__submitDefense = submitDefense;
window.__removeDefense = async (playerId) => {
  const s = state();
  await hostSetState({ ...s, defenses: (s.defenses || []).filter(d => d.playerId !== playerId) });
};
window.__skip = async () => {
  const s = state();
  await hostSetState({ ...s, deadline: Date.now() - 1 });
  tick();
};

// الرجوع للمباراة بعد تحديث الصفحة أو نشر نسخة جديدة: الحالة في السيرفر
(async () => {
  if (session) {
    const { error } = await sb.rpc('rejoin_room', { p_code: session.code, p_player_id: session.playerId, p_token: session.playerToken });
    if (!error) { subscribe(); await fetchRoom(); return; }
    localStorage.removeItem('hsm-session'); session = null;
  }
  renderHome();
})();
