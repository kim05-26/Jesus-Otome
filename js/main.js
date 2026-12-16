/* 게임 진행: 도입부, 턴, 선택지(1·2 Claude가 만듦 + 3 직접 입력), 엔딩, 30턴 요약(기억), 저장·이어하기 */
import { CONFIG } from './config.js';
import * as UI from './ui.js';
import * as Save from './save.js';
import { discoverImages, assetLists } from './assets.js';
import { chat, summarize, backend } from './api.js';
import { loadIntro, startMessage } from './intro.js';

// 확인 모드: 주소 뒤에 ?debug=1 또는 #debug (claude.ai에서는 #debug)
const DEBUG = new URLSearchParams(location.search).has('debug') || location.hash === '#debug';
const NO_FACE = '없음';

let assets = { sprites: new Map(), backgrounds: new Map(), source: 'none' };
let assetsReady = Promise.resolve(assets);
let state = null; // 저장 데이터 (save.js의 fresh() 모양)
let mode = 'title'; // 'title' | 'game'
let phase = 'idle'; // 'intro' | 'loading' | 'reading' | 'choice' | 'error' | 'ended'
let inflight = null; // 답을 기다리는 중인 게임(state)
let summarizing = false;
let lastMeta = null;
let introReady = Promise.resolve([]); // story/intro.txt (도입부)
let introError = null; // 도입부를 읽는 동안 난 오류 — 다 읽은 뒤에 보여 줌

UI.init({ advance, submit, choose, continueGame, newGame, toTitle });
boot();

// 이어서 할 수 있는 저장이 있는지 (엔딩을 본 저장은 이어하기 대신 '새로 시작')
function canContinue() {
  const s = Save.load(CONFIG.SAVE_KEY);
  return Boolean(s && !s.ended);
}

function boot() {
  UI.showTitle(canContinue());
  assetsReady = discoverImages()
    .catch(() => assets)
    .then((a) => {
      assets = a;
      UI.preload([...a.sprites.values()]);
      setTimeout(() => UI.preload([...a.backgrounds.values()]), 1500);
      if (DEBUG) console.info('[이미지]', a.source, '표정:', [...a.sprites.keys()], '배경:', [...a.backgrounds.keys()]);
      updateDebug();
      return a;
    });
  introReady = loadIntro().catch(() => []);
}

/* ───────── 타이틀 ───────── */

async function newGame() {
  const saved = Save.load(CONFIG.SAVE_KEY);
  if (saved && !saved.ended) {
    const ok = await UI.confirm('지금까지의 진행 상황과 기억이 모두 지워집니다.\n처음부터 시작할까요?', '처음부터');
    if (!ok) return;
  }
  await assetsReady;
  const intro = await introReady;
  Save.clear(CONFIG.SAVE_KEY);
  state = Save.fresh();
  state.pending = { content: startMessage(intro), display: '', turn: 0 };
  // 도입부는 저장해 두어, 읽는 도중에 나갔다 와도 같은 글의 같은 칸부터 이어 읽음
  state.intro = intro.length ? { lines: intro, at: 0, done: false } : null;
  persist();
  enterGame();
  UI.setBackground(null);
  UI.setSprite(null);
  requestReply(); // 도입부를 읽는 동안 Claude가 첫 장면을 만듦
  if (introActive()) showIntro(0);
}

async function continueGame() {
  const saved = Save.load(CONFIG.SAVE_KEY);
  if (!saved || saved.ended) {
    UI.showTitle(false);
    return;
  }
  await assetsReady;
  if (!(state && state.id === saved.id)) state = saved; // 진행 중이던 요청이 있으면 그대로 이어 받음
  enterGame();

  if (introActive()) {
    // 도입부를 읽던 중이면 그 칸부터 (첫 장면은 뒤에서 계속 만들거나, 이미 받아 둠)
    showIntro(state.intro.at, { instant: true });
    if (state.pending && inflight !== state) requestReply();
    return;
  }

  const sc = state.scene;
  applyBackground(sc ? sc.background : '');
  UI.setSprite(null);
  if (sc && sc.emotion) applyEmotion(sc.emotion);

  if (state.pending) {
    if (inflight === state) showWaiting(state.pending);
    else requestReply();
    return;
  }
  if (!sc || !Array.isArray(sc.lines) || !sc.lines.length) {
    state.pending = { content: startMessage(state.intro ? state.intro.lines : []), display: '', turn: 0 };
    persist();
    requestReply();
    return;
  }
  if (sc.phase === 'choice') {
    enterChoice();
  } else {
    phase = 'reading';
    showLine(Math.min(sc.index || 0, sc.lines.length - 1), { instant: true });
  }
  maybeSummarize();
}

function enterGame() {
  mode = 'game';
  UI.showGame();
  updateDebug();
}

/* ───────── 대사 진행 ───────── */

function advance() {
  if (mode !== 'game') return;
  if (phase === 'intro') {
    if (UI.isTyping()) {
      UI.finishTyping();
      return;
    }
    nextIntro();
    return;
  }
  if (phase === 'reading') {
    if (UI.isTyping()) {
      UI.finishTyping();
      return;
    }
    const sc = state.scene;
    if (sc.index < sc.lines.length - 1) {
      showLine(sc.index + 1);
      persist();
    } else {
      enterChoice(); // 마지막 대사 다음은 선택지 (엔딩이면 엔딩 화면)
    }
  } else if (phase === 'error') {
    if (state && state.pending && inflight !== state) requestReply();
  }
}

async function showLine(index, { instant = false } = {}) {
  const sc = state.scene;
  sc.index = index;
  const line = sc.lines[index];
  applyEmotion(line.emotion, { hidden: isOtherSpeaker(line.speaker) });
  UI.showChoices(null);
  UI.showNext(false);
  const done = await UI.say(line.speaker || '', line.text, { instant });
  if (!done || state.scene !== sc || mode !== 'game') return;
  UI.showNext(true);
}

/* ───────── 도입부 (story/intro.txt) ─────────
 * '새로 시작' 직후 게임이 바로 보여 주는 고정 지문. 그동안 Claude는 뒤에서 첫 장면을 만들고,
 * 다 읽으면 받아 둔 첫 장면으로 이어집니다. (아직이면 기다리는 점이 나옴) */

function introActive() {
  const it = state && state.intro;
  return Boolean(it && !it.done && Array.isArray(it.lines) && it.lines.length);
}

/** 도입부의 마지막 칸 — 첫 장면이 배경·표정을 비워 두면 이어서 씀 */
function introLast() {
  const it = state && state.intro;
  return (it && Array.isArray(it.lines) && it.lines[it.lines.length - 1]) || null;
}

async function showIntro(index, { instant = false } = {}) {
  const st = state;
  const line = st.intro.lines[index];
  phase = 'intro';
  UI.showChoices(null);
  UI.showNext(false);
  UI.setLoading(false);
  const bg = String(line.background || '').normalize('NFC');
  UI.setBackground(bg && bg !== NO_FACE ? assets.backgrounds.get(bg) || null : null);
  const face = String(line.emotion || '').normalize('NFC');
  UI.setSprite(face && face !== NO_FACE ? assets.sprites.get(face) || null : null);
  updateDebug();
  const done = await UI.say('', line.text, { instant });
  if (!done || state !== st || mode !== 'game' || phase !== 'intro' || st.intro.at !== index) return;
  UI.showNext(true);
}

function nextIntro() {
  const it = state.intro;
  if (it.at < it.lines.length - 1) {
    it.at += 1;
    persist();
    showIntro(it.at);
    return;
  }
  it.done = true;
  persist();
  finishIntro();
}

function finishIntro() {
  UI.showNext(false);
  if (introError) {
    const e = introError;
    introError = null;
    showError(e);
    return;
  }
  if (state.pending) {
    // 첫 장면을 아직 만드는 중
    if (inflight === state) showWaiting(state.pending);
    else requestReply();
    return;
  }
  const sc = state.scene;
  if (!sc || !Array.isArray(sc.lines) || !sc.lines.length) return;
  applyBackground(sc.background);
  if (sc.phase === 'choice') {
    enterChoice();
    return;
  }
  phase = 'reading';
  showLine(Math.min(sc.index || 0, sc.lines.length - 1));
}

/* 대화창에는 "어떻게 할까?", 위에는 선택지 1·2(Claude가 만든 것) + 3(직접 입력)
 * 엔딩 속 정해진 행동(fixed)이면 선택지 1개만, 직접 입력칸 없이 */
function enterChoice() {
  const sc = state.scene;
  if (sc.ending) {
    endGame();
    return;
  }
  phase = 'choice';
  sc.phase = 'choice';
  persist();
  UI.showNext(false);
  UI.say('', CONFIG.CHOICE_PROMPT, { instant: true });
  UI.showChoices(sc.choices || [], { custom: !(sc.fixed && sc.choices && sc.choices.length) });
  updateDebug();
}

/* 엔딩의 마지막 대사가 끝나면: 엔딩 타이틀 → '처음으로' */
function endGame() {
  phase = 'ended';
  state.scene.phase = 'ended';
  state.ended = state.scene.ending;
  persist();
  UI.showNext(false);
  UI.showChoices(null);
  UI.showEnding(state.scene.ending);
  updateDebug();
}

function toTitle() {
  mode = 'title';
  phase = 'idle';
  UI.showTitle(canContinue());
}

/* ───────── 플레이어 입력 → Claude ───────── */

function submit(text) {
  if (mode !== 'game' || phase !== 'choice' || state.scene.fixed) return;
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, CONFIG.INPUT_MAX_LENGTH);
  if (!t) {
    UI.focusCustom();
    return;
  }
  sendPlayer(t, 'input');
}

function choose(i) {
  if (mode !== 'game' || phase !== 'choice') return;
  const c = state.scene.choices[i];
  if (c) sendPlayer(c, 'choice');
}

function sendPlayer(text, kind) {
  const n = state.turn + 1;
  const content = kind === 'choice' ? `[턴 ${n}] 플레이어의 선택: ${text}` : `[턴 ${n}] 플레이어: ${text}`;
  state.pending = { content, display: text, turn: n };
  persist();
  requestReply();
}

function showWaiting(p) {
  phase = 'loading';
  UI.showChoices(null);
  UI.showNext(false);
  // 첫 장면을 기다릴 때는 도입부의 마지막 칸을 그대로 둔 채 기다리는 점만 띄움
  const last = !p.display && p.turn === 0 ? introLast() : null;
  UI.say(p.display ? CONFIG.PLAYER_NAME : '', p.display || (last ? last.text : ''), { instant: true });
  UI.setLoading(true);
  updateDebug();
}

async function requestReply() {
  const st = state;
  const p = st && st.pending;
  if (!p || inflight === st) return;
  inflight = st;
  introError = null; // 다시 요청하면 지난 오류는 잊음
  if (!introActive()) showWaiting(p); // 도입부를 읽는 중이면 화면은 그대로 두고 뒤에서 요청
  try {
    const res = await chat({
      characterName: CONFIG.CHARACTER_NAME,
      assets: assetLists(assets),
      memories: st.memories,
      messages: [...contextMessages(st), { role: 'user', content: p.content }],
    });
    if (inflight === st) inflight = null;
    if (state !== st) return; // 그 사이 새 게임이 시작됨
    lastMeta = res.meta || null;
    if (DEBUG && lastMeta && lastMeta.prompt !== 'site') {
      console.warn('[설정] story/character.txt를 읽지 못해 기본 설정으로 진행 중입니다. Worker의 SITE_URL을 확인하세요.');
    }
    const scene = res.scene || {};
    if (res.assistant) {
      st.history.push({ t: p.turn, role: 'user', content: p.content }, { t: p.turn, role: 'assistant', content: res.assistant });
      st.turn = p.turn;
    } else if (!(scene.choices && scene.choices.length) && st.scene) {
      scene.choices = st.scene.choices || []; // 답을 거절당하면 기록 없이, 직전 선택지를 다시 보여 줌
      scene.fixed = Boolean(st.scene.fixed);
    }
    st.pending = null;
    UI.setLoading(false);
    startScene(scene);
    maybeSummarize();
  } catch (e) {
    if (inflight === st) inflight = null;
    if (state !== st) return;
    if (introActive()) {
      introError = e; // 도입부를 다 읽은 뒤에 보여 줌
      return;
    }
    UI.setLoading(false);
    showError(e);
  }
}

function startScene(scene) {
  const prev = state.scene || {};
  const lines = scene && Array.isArray(scene.lines) && scene.lines.length ? scene.lines : [{ speaker: '', text: '…', emotion: '' }];
  const last = state.scene ? null : introLast(); // 첫 장면은 도입부의 배경·표정에서 이어짐
  state.scene = {
    background: prev.background || (last && last.background) || '',
    emotion: prev.emotion || (last && last.emotion) || '',
    lines,
    choices: scene && Array.isArray(scene.choices) ? scene.choices : [],
    fixed: Boolean(scene && scene.fixed),
    ending: (scene && typeof scene.ending === 'string' && scene.ending) || '',
    index: 0,
    phase: 'reading',
  };
  if (scene && scene.background) {
    if (introActive()) state.scene.background = String(scene.background).normalize('NFC'); // 화면은 도입부를 다 읽은 뒤에 바꿈
    else applyBackground(scene.background);
  }
  persist();
  if (mode !== 'game') return; // 타이틀에 나가 있으면 저장만 해 두고, 이어하기 때 보여줌
  if (introActive()) return; // 도입부를 다 읽으면 finishIntro()가 이어서 보여 줌
  phase = 'reading';
  showLine(0);
}

function contextMessages(st) {
  const maxTurns = CONFIG.SUMMARY_EVERY + CONFIG.KEEP_RECENT_TURNS + 12;
  const minT = st.turn - maxTurns;
  return st.history.filter((m) => m.t > minT).map(({ role, content }) => ({ role, content }));
}

/* ───────── 30턴마다 요약 → 암호화된 기억으로 보관 ───────── */

function maybeSummarize() {
  const st = state;
  const every = Math.max(5, CONFIG.SUMMARY_EVERY | 0);
  if (summarizing || !st || st.turn - st.summarizedUpTo < every) return;

  const target = st.summarizedUpTo + every;
  const from = st.summarizedUpTo === 0 ? -1 : st.summarizedUpTo; // 첫 묶음은 시작 장면(0턴)까지 포함
  const block = st.history.filter((m) => m.t > from && m.t <= target);
  if (!block.length) {
    st.summarizedUpTo = target;
    persist();
    return;
  }

  summarizing = true;
  summarize({
    characterName: CONFIG.CHARACTER_NAME,
    messages: block.map(({ role, content }) => ({ role, content })),
    memories: st.memories,
    fromTurn: st.summarizedUpTo + 1,
    toTurn: target,
  })
    .then((res) => {
      if (state !== st || st.summarizedUpTo >= target || !res || !res.memory) return;
      st.memories.push(res.memory);
      st.summarizedUpTo = target;
      const keepFrom = target - Math.max(0, CONFIG.KEEP_RECENT_TURNS | 0);
      st.history = st.history.filter((m) => m.t > keepFrom);
      persist();
      updateDebug();
      if (DEBUG) console.info(`[기억] ${target}턴까지 요약해 저장했습니다. (내용은 암호화되어 있어 볼 수 없습니다)`);
    })
    .catch((e) => console.warn('[기억] 요약 실패 — 다음 턴에 다시 시도합니다.', e))
    .finally(() => {
      summarizing = false;
    });
}

/* ───────── 화면 상태 반영 ───────── */

function applyBackground(name) {
  const n = String(name || '').normalize('NFC');
  if (state && state.scene) state.scene.background = n;
  const urls = n ? assets.backgrounds.get(n) : null;
  UI.setBackground(urls || null);
  updateDebug();
}

/* 예수님이 아닌 다른 인물(제자, 마리아 등)의 대사인지 — 그때는 예수님 그림을 숨깁니다. (지문·예수님 대사는 그대로) */
function isOtherSpeaker(speaker) {
  const s = String(speaker || '').normalize('NFC').trim();
  return Boolean(s) && s !== String(CONFIG.CHARACTER_NAME || '').normalize('NFC').trim();
}

/* hidden: 다른 인물이 말하는 동안 — 표정은 기억만 해 두고 그림은 숨김. 다음 지문·예수님 대사에서 다시 보입니다. */
function applyEmotion(emotion, { hidden = false } = {}) {
  if (!state || !state.scene) return;
  const e = String(emotion || '').normalize('NFC') || state.scene.emotion || ''; // 빈 값이면 지금 표정 유지
  if (!e && !hidden) return;
  state.scene.emotion = e;
  if (hidden || e === NO_FACE) UI.setSprite(null);
  else if (assets.sprites.has(e)) UI.setSprite(assets.sprites.get(e));
  else if (!assets.sprites.size) UI.setSprite(null);
  updateDebug();
}

function showError(e) {
  phase = 'error';
  UI.showChoices(null);
  UI.showNext(false);
  const code = e && e.code;
  let msg = (e && e.message) || '알 수 없는 오류가 생겼어요.';
  if (code === 'setup') msg = '아직 중계 서버 주소가 설정되지 않았어요.\n(js/config.js의 WORKER_URL)';
  const tail = e && e.permanent ? '' : '\n화면을 누르면 다시 시도합니다.';
  UI.say('', `⚠ ${msg}${tail}`, { instant: true });
  if (DEBUG) console.warn('[오류]', code, e && e.message, e && e.detail);
  updateDebug(e);
}

function persist() {
  if (state) Save.save(CONFIG.SAVE_KEY, state);
}

function updateDebug(err) {
  if (!DEBUG) return;
  const s = state;
  const out = [];
  if (s) {
    out.push(`턴 ${s.turn} · 기억 ${s.memories.length}개 · 다음 요약 ${s.summarizedUpTo + CONFIG.SUMMARY_EVERY}턴 · 원문 ${s.history.length}개 보관`);
    if (s.intro && !s.intro.done) {
      out.push(`도입부 ${s.intro.at + 1}/${s.intro.lines.length}칸 · 첫 장면 ${s.pending ? '만드는 중' : '받아 둠'}`);
    }
    if (s.scene) {
      const extra = s.ended ? ` · 엔딩 '${s.ended}'` : s.scene.fixed ? ' · 정해진 선택지 1개' : '';
      out.push(`표정 ${s.scene.emotion || '-'} · 배경 ${s.scene.background || '-'}${extra}`);
    }
  }
  out.push(`연결 ${backend()} · 이미지(${assets.source}) 표정 ${assets.sprites.size}개 · 배경 ${assets.backgrounds.size}개`);
  if (lastMeta && lastMeta.backend === 'claude.ai') {
    const who = lastMeta.model || `${lastMeta.tier || '?'} 등급 모델`;
    out.push(`답한 모델 ${who} · 설정 ${lastMeta.prompt}${lastMeta.truncated ? ' · 답이 잘림' : ''}`);
  } else if (lastMeta && lastMeta.backend === 'local') {
    const u = lastMeta.usage || {};
    out.push(
      `답한 모델 ${lastMeta.model || '-'} · ${((lastMeta.ms || 0) / 1000).toFixed(1)}초 · 설정 ${lastMeta.prompt} · 입력 ${u.input_tokens ?? '-'} · 캐시읽기 ${u.cache_read_input_tokens ?? '-'} · 출력 ${u.output_tokens ?? '-'}`,
    );
  } else if (lastMeta) {
    const u = lastMeta.usage || {};
    out.push(
      `설정 ${lastMeta.prompt} · 입력 ${u.input_tokens ?? '-'} · 캐시읽기 ${u.cache_read_input_tokens ?? '-'} · 캐시쓰기 ${u.cache_creation_input_tokens ?? '-'} · 출력 ${u.output_tokens ?? '-'}`,
    );
  }
  if (err) {
    out.push(`오류 ${err.code}: ${err.detail || err.message}`);
    if (err.code === 'network' && backend() === 'local') out.push("→ '예수님과 대화하기.bat' 창이 켜져 있는지 확인");
    else if (err.code === 'network') out.push('→ Worker 주소, Worker의 SITE_URL(또는 EXTRA_ORIGINS)이 이 페이지 주소와 맞는지 확인');
  }
  UI.setDebug(out.join('\n'));
}
