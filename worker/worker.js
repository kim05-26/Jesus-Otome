/**
 * ─────────────────────────────────────────────────────────────────────────
 *  두근두근 예수님 · OpenRouter 중계 서버 (Cloudflare Worker)
 * ─────────────────────────────────────────────────────────────────────────
 *  이 파일 전체를 Cloudflare Worker 편집기에 붙여넣고 배포하세요.
 *
 *  · Claude는 OpenRouter(openrouter.ai)를 거쳐 부릅니다.
 *  · API 키는 여기(서버)에만 있고 브라우저에는 절대 보내지 않습니다.
 *  · 캐릭터 설정(story/character.txt, story/summary.txt)은 GitHub Pages에서
 *    서버가 직접 읽어 옵니다. 그래서 플레이어가 설정을 바꿔치기할 수 없습니다.
 *  · 30턴마다 만드는 요약(기억)은 암호화해서 플레이어 브라우저에 맡깁니다.
 *    플레이어는 그 내용을 읽을 수도, 고칠 수도 없습니다.
 *
 *  [Settings → Variables and Secrets 에 넣을 값]
 *   OPENROUTER_API_KEY  Secret  필수  OpenRouter에서 만든 API 키 (sk-or-v1-…)
 *   SITE_URL            Text    필수  게임 주소. 예) https://아이디.github.io/저장소이름/
 *   MEMORY_SECRET       Secret  권장  아무 긴 문자열(기억 암호화 열쇠). 없으면 API 키로 대신 만듭니다.
 *   MODEL               Text    선택  OpenRouter 모델 이름. 기본 anthropic/claude-opus-5.5
 *                                     더 싸고 빠르게: anthropic/claude-sonnet-5.5, anthropic/claude-haiku-5.5
 *   EFFORT              Text    선택  medium(기본) | low | high
 *   MAX_TOKENS          Text    선택  한 번 응답의 최대 토큰 수
 *   EXTRA_ORIGINS       Text    선택  추가로 허용할 주소(쉼표 구분). 예) http://localhost:8000
 *   RATE_LIMIT_PER_MIN  Text    선택  IP 하나당 1분 요청 수 제한(기본 40, 0이면 끔)
 *   DEBUG_LOG           Text    선택  1이면 요약 내용을 Worker 로그에 남김(개발 확인용)
 */

const VERSION = '1.0.0';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_MODEL = 'anthropic/claude-opus-5.5';
const DEFAULT_EFFORT = 'medium';
const NO_FACE = '없음'; // 캐릭터가 화면에 없을 때 쓰는 표정 이름

const LIMIT = {
  bodyBytes: 512 * 1024,
  messages: 140,
  messageChars: 8000,
  totalChars: 200000,
  memories: 100,
  memoryChars: 16000,
  assetItems: 100,
  assetChars: 40,
};

const STORY_TTL_MS = 60 * 1000;
const FALLBACK_STORY = {
  character:
    "당신은 웹 미연시 게임 속 '예수'를 연기합니다. 다정하고 지혜로우며 유머가 있습니다. " +
    '플레이어와 천천히 가까워지는 이야기를 만들어 주세요.',
  summary:
    '플레이어와 예수님의 대화를 읽고, 다음 대화와 엔딩에 쓸 기억을 300~500자로 정리하세요. ' +
    '주요 사건, 플레이어의 성격과 선택, 두 사람의 관계 변화, 남은 약속을 적습니다.',
};

const enc = new TextEncoder();
const dec = new TextDecoder();

export default {
  async fetch(request, env) {
    const origins = allowedOrigins(env);
    const origin = request.headers.get('Origin') || '';
    const originOk = origins.has(origin);
    const cors = originOk ? corsHeaders(origin) : {};

    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: originOk ? 204 : 403, headers: cors });
      }
      if (request.method === 'GET') {
        return json(await healthCheck(env, origins), 200, cors);
      }
      if (request.method !== 'POST') throw new HttpError(405, 'method', 'POST 요청만 받습니다.');
      if (!env.SITE_URL) throw new HttpError(500, 'config', 'SITE_URL 환경 변수가 없습니다.');
      if (!originOk) {
        throw new HttpError(403, 'origin', '허용되지 않은 주소에서 온 요청입니다. SITE_URL을 확인하세요.');
      }
      if (!env.OPENROUTER_API_KEY) {
        throw new HttpError(500, 'config', 'OPENROUTER_API_KEY 비밀 값이 없습니다.');
      }

      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (isRateLimited(ip, env)) {
        throw new HttpError(429, 'rate_limited', '요청이 너무 많아요. 잠시 후 다시 시도해 주세요.');
      }

      const body = await readJson(request);
      if (body.type === 'chat') return json(await handleChat(body, env), 200, cors);
      if (body.type === 'summary') return json(await handleSummary(body, env), 200, cors);
      throw new HttpError(400, 'bad_request', '알 수 없는 요청 종류입니다.');
    } catch (e) {
      const err = e instanceof HttpError ? e : new HttpError(500, 'internal', '서버 내부 오류가 발생했습니다.');
      if (!(e instanceof HttpError)) console.error(e);
      return json({ error: { code: err.code, message: err.message, detail: err.detail || undefined } }, err.status, cors);
    }
  },
};

/* ───────────────────────── 대화(chat) ───────────────────────── */

async function handleChat(body, env) {
  const characterName = cleanName(body.characterName) || '예수';
  const emotions = cleanList(body.assets && body.assets.emotions).filter((e) => e !== NO_FACE);
  const backgrounds = cleanList(body.assets && body.assets.backgrounds);
  const messages = cleanConversation(body.messages);
  const memories = await openMemories(body.memories, env);
  const story = await loadStory(env, 'character');

  const model = modelOf(env);
  const system = [
    {
      type: 'text',
      // 출력 예시까지 넣어 두면, OpenRouter가 JSON 스키마를 지원하지 않는 곳으로 보내도 같은 모양으로 답합니다.
      text: story.text.trim() + '\n\n' + engineRules(characterName, emotions, backgrounds) + '\n\n' + formatExample(characterName),
      cache_control: { type: 'ephemeral' }, // 모든 플레이어가 공유하는 부분 → 따로 캐시
    },
  ];
  if (memories.length) system.push({ type: 'text', text: memoryBlock(memories) });

  const payload = {
    model,
    max_tokens: maxTokensOf(env, model),
    system,
    messages,
    cache_control: { type: 'ephemeral' }, // 대화가 길어져도 앞부분은 캐시에서 싸게 읽음
    output_config: {
      format: { type: 'json_schema', schema: sceneSchema(emotions, backgrounds) },
      effort: effortOf(env),
    },
  };
  const thinking = thinkingOff(model);
  if (thinking) payload.thinking = thinking;

  const data = await callClaude(env, payload);

  if (data.stop_reason === 'refusal') {
    // 이 턴은 기록하지 않고, 플레이어가 다른 말을 할 수 있게 돌려보냅니다.
    return { scene: refusalScene(), assistant: null, meta: meta(story, data) };
  }

  const scene = normalizeScene(parseScene(textOf(data)), { characterName, emotions, backgrounds });
  return { scene, assistant: toModelJson(scene), meta: meta(story, data) };
}

function engineRules(name, emotions, backgrounds) {
  const emo = emotions.length
    ? `${emotions.join(', ')}, ${NO_FACE}`
    : `(아직 표정 이미지가 없습니다. 장면에 맞는 표정을 한 단어로 자유롭게 쓰세요. 예: 미소, 놀람, 진지 / 장면에 없으면 ${NO_FACE})`;
  const bg = backgrounds.length
    ? `${backgrounds.join(', ')}, ${NO_FACE}`
    : `(아직 배경 이미지가 없습니다. 장소 이름을 짧게 자유롭게 쓰세요. 예: 호숫가, 성전 뜰)`;

  return `────────────────────────
[게임 엔진 규칙] 화면 연출을 위한 규칙입니다. 위 설정보다 우선하며 항상 지킵니다.

이 게임은 플레이어('나')가 '${name}'와 함께 이야기를 지나가는 미연시입니다. 당신은 '${name}'와 지문, 그리고 장면 속 다른 인물을 맡습니다.
플레이어의 대사·행동·생각은 절대 대신 쓰지 않습니다.

■ 진행 — RP가 먼저, 시나리오는 참고
· 응답은 플레이어가 방금 한 말이나 행동에 대한 반응으로 시작합니다. 질문에는 답하고, 플레이어가 꺼낸 이야기와 하려는 행동을 받아 함께 이어 갑니다.
· 위 설정의 시나리오(장면과 턴 수)는 참고용입니다. 플레이어의 이야기를 끊고 다음 사건으로 끌고 가지 않습니다.
  대화가 잦아들거나 플레이어가 다음으로 가고 싶어 할 때 다음 사건으로 넘어가고, 플레이어가 더 이야기하고 싶어 하면 그 장면에 머뭅니다.
  턴은 플레이어 입력 앞의 [턴 n]으로 셉니다.

■ 응답은 JSON 하나
· background — 장소가 바뀔 때만 배경 이름을 씁니다. 그대로면 "". 바뀐 장소에 맞는 배경이 목록에 없으면 "${NO_FACE}"(기본 배경).
· lines — 대화창에 한 칸씩 띄울 문단 목록. 한 칸이 한 문단입니다: 지문 한 덩어리, 또는 한 인물의 대사 한 덩어리(1~3문장).
   한 응답은 많아야 10칸입니다. (엔딩, 그리고 [도입부] 없이 [게임 시작]의 도입을 직접 쓸 때는 예외)
   - speaker: 말하는 인물의 이름표. ${name}의 대사는 "${name}", 다른 인물은 그 이름(예: 마르다, 제자들, 마을 사람), 지문은 "".
     다른 인물의 말도 지문 속 큰따옴표로 넣지 않고 그 인물의 이름표를 단 칸으로 냅니다.
   - text: 내용만 씁니다. 따옴표나 이름표를 붙이지 않습니다.
   - emotion: 이 칸이 보이는 동안 화면에 보일 ${name}의 표정. 지문이나 다른 인물의 대사일 때도 그 순간 ${name}의 표정을 씁니다.
     ${name}가 그 자리에 없으면 "${NO_FACE}"(화면에서 숨김).
· choice1, choice2 — 플레이어가 다음에 할 행동이나 질문 두 가지. 매 응답마다 씁니다.
   주어 없이 '~한다', '~라고 묻는다' 꼴로 짧게(30자 안팎, 따옴표 없이) 쓰고, 서로 다른 쪽으로 씁니다.
   예: 두레박으로 물을 길어 건넨다 / 유대 사람이 왜 내게 물을 달라고 하는지 묻는다
   세 번째 칸은 플레이어가 직접 입력하는 곳이라 쓰지 않습니다.
· fixed — 보통은 false. 엔딩에서 플레이어의 행동이 사실상 정해진 순간에만 true로 하고, 그 행동 하나를 choice1에 씁니다(choice2는 "").
   이때 화면에는 선택지 1개만 나오고 직접 입력칸은 없습니다.
· ending — 보통은 "". 엔딩의 마지막 응답에만 엔딩 타이틀을 씁니다(choice1·choice2는 ""). 그 응답의 마지막 칸이 끝나면 게임이 끝납니다.

■ 쓸 수 있는 표정: ${emo}
■ 쓸 수 있는 배경: ${bg}
   목록에 없는 이름은 쓰지 않습니다. 딱 맞는 것이 없으면 가장 가까운 이름을 고릅니다.

■ 플레이어 입력 읽는 법
· [게임 시작] → 첫 장면을 열고, ${name}의 첫마디로 플레이어에게 말을 겁니다.
  함께 온 [도입부]는 게임이 이미 플레이어에게 보여 준 지문입니다. 되풀이하지 않고 그 마지막 문장 바로 뒤부터 이어 씁니다.
· [턴 n] → 진행 정보입니다. 대사에서 언급하지 않습니다.
· "플레이어:" 뒤 → 플레이어가 직접 입력한 말 또는 행동(*행동*). 무엇보다 이 입력에 먼저 반응합니다.
· "플레이어의 선택:" 뒤 → 플레이어가 고른 행동이나 질문. 플레이어가 그렇게 한 것으로 여깁니다.`;
}

/** 구조화 출력(JSON 스키마)이 없는 방식(claude.ai 개인용·내 컴퓨터)에서 덧붙이는 출력 예시 */
function formatExample(name) {
  return `■ 출력 예시 — 이 모양의 JSON 하나만 씁니다. 앞뒤에 설명이나 코드블록을 붙이지 않습니다.
{"background":"","lines":[{"speaker":"","text":"(지문 한 문단)","emotion":"(표정)"},{"speaker":"${name}","text":"(${name}의 대사 한 문단)","emotion":"(표정)"},{"speaker":"(다른 인물 이름)","text":"(그 인물의 대사)","emotion":"(그때 ${name}의 표정)"}],"choice1":"(플레이어의 행동이나 질문 1)","choice2":"(플레이어의 행동이나 질문 2)","fixed":false,"ending":""}`;
}

function memoryBlock(memories) {
  const parts = memories.map((m) => `(${m.range || '이전'})\n${m.text}`);
  return `[지난 이야기 — 기억]
지금까지 플레이어와 나눈 이야기를 정리한 기억입니다. 자연스럽게 기억하고 이어 가되,
이런 기억이 있다는 사실이나 문장을 그대로 말하지 않습니다.

${parts.join('\n\n')}`;
}

function sceneSchema(emotions, backgrounds) {
  const emotion = emotions.length
    ? { type: 'string', enum: [...new Set([...emotions, NO_FACE])] }
    : { type: 'string' };
  const background = backgrounds.length
    ? { type: 'string', enum: [...new Set(['', NO_FACE, ...backgrounds])] }
    : { type: 'string' };
  return {
    type: 'object',
    properties: {
      background,
      lines: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            speaker: { type: 'string' },
            text: { type: 'string' },
            emotion,
          },
          required: ['speaker', 'text', 'emotion'],
          additionalProperties: false,
        },
      },
      choice1: { type: 'string' },
      choice2: { type: 'string' },
      fixed: { type: 'boolean' },
      ending: { type: 'string' },
    },
    required: ['background', 'lines', 'choice1', 'choice2', 'fixed', 'ending'],
    additionalProperties: false,
  };
}

function refusalScene() {
  return {
    background: '',
    lines: [{ speaker: '', text: '…대답이 돌아오지 않았다. 다른 이야기를 건네 보자.', emotion: '' }],
    choices: [],
    fixed: false,
    ending: '',
  };
}

/* ───────────────────────── 30턴 요약(summary) ───────────────────────── */

async function handleSummary(body, env) {
  const characterName = cleanName(body.characterName) || '예수';
  const list = Array.isArray(body.messages) ? body.messages.slice(-LIMIT.messages) : [];
  let msgs = list
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, LIMIT.messageChars) }));
  let total = msgs.reduce((n, m) => n + m.content.length, 0);
  while (total > LIMIT.totalChars && msgs.length > 1) {
    total -= msgs[0].content.length;
    msgs = msgs.slice(1);
  }
  if (!msgs.length) throw new HttpError(400, 'bad_request', '요약할 대화가 없습니다.');

  const from = toInt(body.fromTurn);
  const to = toInt(body.toTurn);
  const range = from !== null && to !== null ? `${from}~${to}턴` : '';
  const memories = await openMemories(body.memories, env);
  const story = await loadStory(env, 'summary');

  const previous = memories.length
    ? '[이전 기억]\n' + memories.map((m) => `(${m.range || '이전'}) ${m.text}`).join('\n\n') + '\n\n'
    : '';
  const prompt =
    `${previous}[이번 대화${range ? ` (${range})` : ''}]\n${renderTranscript(msgs, characterName)}\n\n` +
    '위 [이번 대화]를 지침대로 요약하세요. 요약문만 출력합니다.';

  const data = await callClaude(env, {
    model: modelOf(env),
    max_tokens: 8000,
    system: story.text,
    messages: [{ role: 'user', content: prompt }],
    output_config: { effort: 'medium' },
  });

  const text = textOf(data).trim().slice(0, 6000);
  if (!text) throw new HttpError(502, 'upstream', '요약 결과가 비어 있습니다.');
  if (String(env.DEBUG_LOG || '') === '1') console.log(`[요약 ${range}]\n${text}`);

  const memory = await seal({ r: range, s: text, at: Date.now() }, env);
  return { memory, meta: meta(story, data) };
}

function renderTranscript(msgs, name) {
  const out = [];
  for (const m of msgs) {
    if (m.role === 'user') {
      out.push(m.content.trim());
      continue;
    }
    const sc = parseScene(m.content);
    if (sc.background) out.push(`(배경: ${sc.background})`);
    for (const l of Array.isArray(sc.lines) ? sc.lines : []) {
      if (!l || typeof l.text !== 'string') continue;
      const who = l.speaker ? l.speaker : '지문';
      const face = l.speaker === name && l.emotion && l.emotion !== NO_FACE ? `(${l.emotion})` : '';
      out.push(`${who}${face}: ${l.text}`);
    }
    if (typeof sc.ending === 'string' && sc.ending.trim()) {
      out.push(`(엔딩: ${sc.ending.trim()})`);
      continue;
    }
    const named = [sc.choice1, sc.choice2].filter((c) => typeof c === 'string' && c);
    const opts = named.length ? named : Array.isArray(sc.choices) ? sc.choices : [];
    if (opts.length) out.push(isTrue(sc.fixed) ? `(선택지 하나: ${opts[0]})` : `(선택지: ${opts.join(' / ')} / 직접 입력)`);
  }
  return out.join('\n');
}

/* ───────────────────────── 응답 정리 ───────────────────────── */

const NARRATOR = /^(지문|나레이션|내레이션|해설|narration|narrator|system)$/i;
const PLAYER = /^(나|플레이어|player|user)$/i; // 플레이어의 말은 Claude가 대신 쓰지 않음 → 이런 줄은 버림
const MAX_LINES = 12; // 한 응답의 칸 수 상한 (규칙은 10칸 — 조금 넘쳐도 마지막 대사가 잘리지 않게 여유)
const MAX_LINES_ENDING = 40; // 엔딩은 문단 수 제한 없음
const NOT_ENDING = /^(false|true|null|none|no|아님|없음|-)$/i;

function parseScene(text) {
  const t = String(text || '').trim();
  const direct = tryJson(t);
  if (direct && typeof direct === 'object') return direct;

  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) {
    const inner = tryJson(t.slice(a, b + 1));
    if (inner && typeof inner === 'object') return inner;
  }

  // 응답이 중간에 잘린 경우: 완성된 줄만 건져 냅니다.
  const S = '"(?:[^"\\\\]|\\\\.)*"';
  const lineRe = new RegExp(
    `\\{\\s*"speaker"\\s*:\\s*(${S})\\s*,\\s*"text"\\s*:\\s*(${S})\\s*,\\s*"emotion"\\s*:\\s*(${S})\\s*\\}`,
    'g',
  );
  const lines = [];
  for (const m of t.matchAll(lineRe)) {
    const speaker = tryJson(m[1]);
    const txt = tryJson(m[2]);
    const emotion = tryJson(m[3]);
    if (typeof txt === 'string') lines.push({ speaker: speaker || '', text: txt, emotion: emotion || '' });
  }
  const pick = (key) => {
    const m = t.match(new RegExp(`"${key}"\\s*:\\s*(${S})`));
    return m ? tryJson(m[1]) || '' : '';
  };
  if (lines.length) {
    return {
      background: pick('background'),
      lines,
      choice1: pick('choice1'),
      choice2: pick('choice2'),
      fixed: /"fixed"\s*:\s*true/.test(t),
      ending: pick('ending'),
    };
  }

  const plain = t.replace(/[{}\[\]"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  return { background: '', lines: [{ speaker: '', text: plain || '…', emotion: '' }], choices: [] };
}

function normalizeScene(raw, { characterName, emotions, backgrounds }) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const emoSet = new Set(emotions);
  const bgSet = new Set(backgrounds);

  // 배경: '""'(따옴표만)이라고 쓴 경우도 '그대로'로. '없음' = 기본 배경(장소에 맞는 그림이 없을 때)
  let background = stripQuotes(str(obj.background, LIMIT.assetChars));
  if (background !== NO_FACE && bgSet.size && !bgSet.has(background)) background = '';

  let ending = stripQuotes(str(obj.ending, 60));
  if (NOT_ENDING.test(ending)) ending = '';
  const wantsFixed = !ending && isTrue(obj.fixed);
  const maxLines = ending || wantsFixed ? MAX_LINES_ENDING : MAX_LINES;

  const lines = [];
  for (const l of Array.isArray(obj.lines) ? obj.lines : []) {
    if (!l || typeof l !== 'object') continue;
    const text = stripQuotes(str(l.text, 600));
    if (!text) continue;
    let speaker = str(l.speaker, 20);
    if (NARRATOR.test(speaker)) speaker = '';
    if (PLAYER.test(speaker)) continue;
    if (speaker === characterName + '님' || speaker.toLowerCase() === 'jesus') speaker = characterName;
    let emotion = str(l.emotion, 20);
    if (emotion && emotion !== NO_FACE && emoSet.size && !emoSet.has(emotion)) emotion = '';
    lines.push({ speaker, text, emotion });
    if (lines.length >= maxLines) break;
  }
  if (!lines.length) lines.push({ speaker: '', text: '…', emotion: '' });

  const rawChoices =
    typeof obj.choice1 === 'string' || typeof obj.choice2 === 'string'
      ? [obj.choice1, obj.choice2]
      : Array.isArray(obj.choices)
        ? obj.choices
        : [];
  let choices = rawChoices
    .map((c) => stripQuotes(str(c, 80)))
    .filter(Boolean)
    .slice(0, 2);
  if (ending) choices = []; // 엔딩 마지막 화면에는 선택지가 없음
  const fixed = wantsFixed && choices.length > 0;
  if (fixed) choices = choices.slice(0, 1); // 선택지 1개, 직접 입력칸 없음

  return { background, lines, choices, fixed, ending };
}

/** 대화 기록에 남기는 모양 = Claude가 쓰는 응답 형식 그대로 (다음 턴에 형식이 흔들리지 않게) */
function toModelJson(scene) {
  return JSON.stringify({
    background: scene.background,
    lines: scene.lines,
    choice1: scene.choices[0] || '',
    choice2: scene.fixed ? '' : scene.choices[1] || '',
    fixed: Boolean(scene.fixed),
    ending: scene.ending || '',
  });
}

function isTrue(v) {
  return v === true || v === 'true';
}

function stripQuotes(s) {
  const pairs = [['"', '"'], ['“', '”'], ["'", "'"], ['‘', '’'], ['「', '」'], ['『', '』']];
  for (const [l, r] of pairs) {
    if (s.length >= 2 && s.startsWith(l) && s.endsWith(r)) {
      const inner = s.slice(l.length, s.length - r.length);
      if (!inner.includes(l) && !inner.includes(r)) return inner.trim();
    }
  }
  return s;
}

function textOf(data) {
  return (Array.isArray(data && data.content) ? data.content : [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

function meta(story, data) {
  return {
    prompt: story.ok ? 'site' : story.stale ? 'site-stale' : 'fallback',
    stop: data && data.stop_reason,
    usage: data && data.usage,
  };
}

/* ───────────────────────── 기억 암호화 ───────────────────────── */

let keyCache = { secret: null, key: null };

async function memoryKey(env) {
  const secret = String(env.MEMORY_SECRET || env.OPENROUTER_API_KEY || '');
  if (!secret) throw new HttpError(500, 'config', '기억 암호화 열쇠가 없습니다.');
  if (keyCache.secret !== secret) {
    const raw = await crypto.subtle.digest('SHA-256', enc.encode('jesus-vn/memory/v1|' + secret));
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    keyCache = { secret, key };
  }
  return keyCache.key;
}

async function seal(obj, env) {
  const key = await memoryKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
  const all = new Uint8Array(iv.length + ct.length);
  all.set(iv, 0);
  all.set(ct, iv.length);
  return 'm1.' + b64urlEncode(all);
}

async function unseal(token, env) {
  if (typeof token !== 'string' || !token.startsWith('m1.')) throw new Error('형식이 다름');
  const all = b64urlDecode(token.slice(3));
  if (all.length < 12 + 16 + 2) throw new Error('너무 짧음');
  const key = await memoryKey(env);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, key, all.slice(12));
  return JSON.parse(dec.decode(pt));
}

async function openMemories(tokens, env) {
  if (!Array.isArray(tokens)) return [];
  const out = [];
  for (const t of tokens.slice(-LIMIT.memories)) {
    if (typeof t !== 'string' || t.length > LIMIT.memoryChars) continue;
    try {
      const m = await unseal(t, env);
      if (m && typeof m.s === 'string' && m.s.trim()) out.push({ range: str(m.r, 30), text: m.s.trim() });
    } catch {
      // 위조되었거나 열쇠가 바뀐 기억은 조용히 건너뜁니다.
    }
  }
  return out;
}

function b64urlEncode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ───────────────────────── Claude 호출 (OpenRouter) ─────────────────────────
 * 요청은 Claude(Anthropic) 모양으로 만들고, 보낼 때 OpenRouter 모양(chat/completions)으로 바꿉니다.
 * 받은 답도 Claude 모양으로 되돌려서 나머지 코드는 그대로 씁니다. */

async function callClaude(env, payload) {
  let body = payload;
  let transientRetried = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    let res;
    try {
      res = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${String(env.OPENROUTER_API_KEY).trim()}`,
          'HTTP-Referer': refererOf(env), // OpenRouter 통계에 표시될 사이트 주소(선택)
        },
        body: JSON.stringify(toOpenRouter(body)),
      });
    } catch {
      if (!transientRetried) {
        transientRetried = true;
        await sleep(700);
        continue;
      }
      throw new HttpError(502, 'network', 'OpenRouter 서버에 연결하지 못했습니다.');
    }

    const info = await res.json().catch(() => ({}));
    const err = info && info.error;
    // 답을 만드는 도중에 난 오류는 200 응답 안에 error로 옵니다.
    const status = res.ok ? (err ? Number(err.code) || 502 : 200) : res.status;
    if (status === 200) return fromOpenRouter(info);

    const msg = String((err && err.message) || '') + (err && err.metadata ? ' ' + safeJson(err.metadata) : '');

    // OpenRouter 검열(moderation)에 걸린 입력 → '대답 거절'로 처리합니다.
    // (오류로 두면 같은 입력만 다시 보내게 되어 막히므로, 선택지를 다시 보여 주고 다른 말을 고르게 함)
    if (status === 403 && !/limit/i.test(msg) && /flagged|moderation|content_policy|refusal/i.test(msg)) {
      console.warn('[검열로 거절됨]', msg);
      return { content: [], stop_reason: 'refusal', usage: {} };
    }

    // 다른 모델로 바꿔서 생각(reasoning)·effort 설정이 안 맞으면, 그 설정을 빼고 다시 시도
    if (status === 400 && /reasoning|thinking|effort/i.test(msg) && hasTuning(body)) {
      body = withoutTuning(body);
      continue;
    }
    // JSON 스키마(구조화 출력)를 거절하면 스키마 없이 다시 — 규칙 프롬프트와 관대한 해석기로 처리
    if ((status === 400 || status === 503) && /schema|response_format|structured|json/i.test(msg) && body.output_config && body.output_config.format) {
      console.warn('[구조화 출력 거절 → 스키마 없이 재시도]', msg);
      body = withoutFormat(body);
      continue;
    }
    if ([408, 429, 500, 502, 503, 504, 529].includes(status) && !transientRetried) {
      transientRetried = true;
      await sleep(status === 429 ? 1500 : 800);
      continue;
    }
    throw upstreamError(status, msg);
  }
  throw new HttpError(503, 'busy', 'Claude가 바쁜 것 같아요. 잠시 후 다시 시도해 주세요.');
}

/** Claude 모양 요청 → OpenRouter chat/completions 요청 */
function toOpenRouter(body) {
  const messages = [];
  const system = typeof body.system === 'string' ? [{ type: 'text', text: body.system }] : body.system;
  if (Array.isArray(system) && system.length) {
    messages.push({ role: 'system', content: system.map((b) => ({ ...b, type: 'text' })) }); // cache_control 그대로 전달
  }
  for (const m of body.messages || []) messages.push({ role: m.role, content: m.content });

  const out = { model: body.model, max_tokens: body.max_tokens, messages };
  if (body.cache_control) out.cache_control = body.cache_control; // 대화 앞부분 자동 캐시
  const oc = body.output_config || {};
  if (oc.format && oc.format.type === 'json_schema') {
    out.response_format = { type: 'json_schema', json_schema: { name: 'scene', strict: true, schema: oc.format.schema } };
  }
  if (body.thinking && body.thinking.type === 'disabled') out.reasoning = { enabled: false, exclude: true };
  else if (oc.effort) out.reasoning = { effort: oc.effort, exclude: true }; // 생각 내용은 돌려받지 않음
  return out;
}

/** OpenRouter 응답 → Claude 모양 응답 ({content, stop_reason, usage}) */
function fromOpenRouter(data) {
  const choice = (data && Array.isArray(data.choices) && data.choices[0]) || {};
  const message = choice.message || {};
  const text = typeof message.content === 'string' ? message.content : textOf({ content: message.content });
  const refused = Boolean(message.refusal) || choice.finish_reason === 'content_filter' || choice.native_finish_reason === 'refusal';
  const u = (data && data.usage) || {};
  const pd = u.prompt_tokens_details || {};
  const cached = pd.cached_tokens || 0;
  const written = pd.cache_write_tokens || 0;
  return {
    model: data && data.model,
    content: [{ type: 'text', text: text || '' }],
    stop_reason: refused ? 'refusal' : choice.finish_reason === 'length' ? 'max_tokens' : choice.finish_reason || null,
    usage: {
      input_tokens: Math.max(0, (u.prompt_tokens || 0) - cached - written),
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: written,
      output_tokens: u.completion_tokens || 0,
      cost: u.cost, // OpenRouter 크레딧 기준 이번 요청 비용
    },
  };
}

function refererOf(env) {
  try {
    return siteBase(env);
  } catch {
    return '';
  }
}

function safeJson(v) {
  try {
    return JSON.stringify(v).slice(0, 500);
  } catch {
    return '';
  }
}

function hasTuning(body) {
  return Boolean(body.thinking || (body.output_config && body.output_config.effort));
}

function withoutTuning(body) {
  const copy = { ...body };
  delete copy.thinking;
  if (copy.output_config) {
    const oc = { ...copy.output_config };
    delete oc.effort;
    if (Object.keys(oc).length) copy.output_config = oc;
    else delete copy.output_config;
  }
  return copy;
}

function withoutFormat(body) {
  const copy = { ...body, output_config: { ...body.output_config } };
  delete copy.output_config.format;
  if (!Object.keys(copy.output_config).length) delete copy.output_config;
  return copy;
}

function upstreamError(status, msg) {
  // 402 = 크레딧 부족, 403 + key_limit = 키에 걸어 둔 사용 한도 초과
  if (status === 402 || /credit|insufficient|payment_required|key_limit|limit_source|spend limit|usage limit/i.test(msg)) {
    return new HttpError(503, 'no_credit', '운영자의 API 사용 한도(크레딧)가 부족합니다.', msg);
  }
  if (status === 401) {
    return new HttpError(500, 'config', 'API 키가 올바르지 않거나 꺼져 있습니다. OPENROUTER_API_KEY를 확인하세요.', msg);
  }
  if (status === 403) return new HttpError(502, 'upstream', '이 요청은 거절되었습니다. 다른 말로 다시 시도해 주세요.', msg);
  if (status === 404) return new HttpError(500, 'config', '모델을 찾을 수 없습니다. MODEL 값을 확인하세요.', msg);
  if (status === 429) return new HttpError(429, 'busy', '지금은 요청이 많아요. 잠시 후 다시 시도해 주세요.', msg);
  if (status >= 500) return new HttpError(503, 'busy', 'Claude가 바쁜 것 같아요. 잠시 후 다시 시도해 주세요.', msg);
  return new HttpError(502, 'upstream', 'Claude 요청이 거절되었습니다.', msg);
}

function modelOf(env) {
  return String(env.MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
}

function effortOf(env) {
  const e = String(env.EFFORT || DEFAULT_EFFORT).trim().toLowerCase();
  return ['low', 'medium', 'high', 'xhigh', 'max'].includes(e) ? e : DEFAULT_EFFORT;
}

/** 대화에는 '생각' 단계가 필요 없으니 끌 수 있는 모델에서는 끕니다(더 빠르고 저렴).
 *  OpenRouter 이름(anthropic/claude-haiku-5.5)과 Claude 이름(claude-haiku-5-5) 모두 알아봅니다. */
function thinkingOff(model) {
  const m = String(model || '').replace(/^anthropic\//, '').replace(/\./g, '-');
  if (/^claude-haiku-5/.test(m)) return { type: 'disabled' };
  if (/^claude-sonnet-5-5/.test(m)) return { type: 'between_tools' }; // OpenRouter에서는 effort만 적용
  return null; // Opus/Fable 등은 끌 수 없음
}

function maxTokensOf(env, model) {
  const n = parseInt(env.MAX_TOKENS, 10);
  if (Number.isFinite(n) && n >= 256 && n <= 32000) return n;
  return thinkingOff(model) ? 1500 : 8000; // Opus는 '생각'을 끌 수 없어 여유를 둠
}

/* ───────────────────────── 캐릭터 설정 파일 읽기 ───────────────────────── */

const storyCache = new Map();

function siteBase(env) {
  const u = new URL(String(env.SITE_URL).trim());
  if (/\/[^/]+\.[a-z0-9]+$/i.test(u.pathname)) u.pathname = u.pathname.replace(/[^/]+$/, '');
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  u.search = '';
  u.hash = '';
  return u.href;
}

async function loadStory(env, name) {
  let url;
  try {
    url = new URL(`story/${name}.txt`, siteBase(env)).href;
  } catch {
    return { text: FALLBACK_STORY[name], ok: false, stale: false, error: 'SITE_URL 형식이 잘못됨', at: Date.now() };
  }
  const hit = storyCache.get(url);
  if (hit && Date.now() - hit.at < STORY_TTL_MS) return hit;
  let entry;
  try {
    const res = await fetch(url, { headers: { accept: 'text/plain' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = (await res.text()).trim();
    if (!text) throw new Error('빈 파일');
    entry = { text, ok: true, at: Date.now() };
  } catch (e) {
    const keep = hit && (hit.ok || hit.stale);
    entry = {
      text: keep ? hit.text : FALLBACK_STORY[name],
      ok: false,
      stale: Boolean(keep),
      error: String((e && e.message) || e),
      at: Date.now(),
    };
  }
  storyCache.set(url, entry);
  return entry;
}

function storyStatus(s) {
  if (!s) return '확인 불가 (SITE_URL 필요)';
  if (s.ok) return `불러옴 (${s.text.length}자)`;
  return `불러오기 실패: ${s.error}${s.stale ? ' — 직전에 읽은 내용으로 대신함' : ' — 기본 설정으로 대신함'}`;
}

async function healthCheck(env, origins) {
  let character = null;
  let summary = null;
  if (env.SITE_URL) [character, summary] = await Promise.all([loadStory(env, 'character'), loadStory(env, 'summary')]);
  return {
    ok: Boolean(env.OPENROUTER_API_KEY && env.SITE_URL && character && character.ok),
    service: '두근두근 예수님 중계 서버',
    version: VERSION,
    checks: {
      apiKey: env.OPENROUTER_API_KEY ? '설정됨 (OpenRouter)' : '없음 — OPENROUTER_API_KEY를 추가하세요',
      siteUrl: env.SITE_URL || '없음 — SITE_URL을 추가하세요',
      allowedOrigins: [...origins],
      model: modelOf(env),
      effort: effortOf(env),
      memorySecret: env.MEMORY_SECRET ? '설정됨' : 'API 키에서 자동 생성 (MEMORY_SECRET 설정 권장)',
      characterPrompt: storyStatus(character),
      summaryPrompt: storyStatus(summary),
    },
  };
}

/* ───────────────────────── 입력 검사 / 공통 도구 ───────────────────────── */

async function readJson(request) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > LIMIT.bodyBytes) throw new HttpError(413, 'too_large', '요청이 너무 큽니다.');
  const text = await request.text();
  if (text.length > LIMIT.bodyBytes) throw new HttpError(413, 'too_large', '요청이 너무 큽니다.');
  const body = tryJson(text);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'JSON 형식이 아닙니다.');
  }
  return body;
}

function cleanConversation(list) {
  if (!Array.isArray(list)) throw new HttpError(400, 'bad_request', 'messages 형식이 잘못되었습니다.');
  let out = [];
  for (const m of list.slice(-LIMIT.messages)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const content = typeof m.content === 'string' ? m.content.slice(0, LIMIT.messageChars) : '';
    if (!content.trim()) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) prev.content += '\n' + content;
    else out.push({ role: m.role, content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  let total = out.reduce((n, m) => n + m.content.length, 0);
  while (total > LIMIT.totalChars && out.length > 2) {
    total -= out[0].content.length + out[1].content.length;
    out = out.slice(2);
  }
  if (!out.length || out[out.length - 1].role !== 'user') {
    throw new HttpError(400, 'bad_request', '마지막 메시지는 플레이어 입력이어야 합니다.');
  }
  return out;
}

function cleanList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = new Set();
  for (const v of arr.slice(0, LIMIT.assetItems)) {
    if (typeof v !== 'string') continue;
    const s = v.normalize('NFC').trim();
    if (s && s.length <= LIMIT.assetChars && /^[\p{L}\p{N}][\p{L}\p{N} _\-·().,&']*$/u.test(s)) out.add(s);
  }
  return [...out].sort();
}

function cleanName(v) {
  if (typeof v !== 'string') return '';
  const s = v.normalize('NFC').trim().slice(0, 12);
  return /^[\p{L}\p{N} ]+$/u.test(s) ? s : '';
}

function str(v, max) {
  return typeof v === 'string' ? v.normalize('NFC').trim().slice(0, max) : '';
}

function toInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n < 1e7 ? n : null;
}

function tryJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function allowedOrigins(env) {
  const set = new Set();
  const add = (u) => {
    try {
      set.add(new URL(String(u).trim()).origin);
    } catch {
      /* 잘못된 주소는 무시 */
    }
  };
  if (env.SITE_URL) add(env.SITE_URL);
  for (const u of String(env.EXTRA_ORIGINS || '').split(',')) if (u.trim()) add(u);
  return set;
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj, null, status === 200 && obj && obj.checks ? 2 : 0), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

/* 간단한 IP별 요청 제한 (서버 인스턴스마다 따로 세는 가벼운 방어막) */
const buckets = new Map();
function isRateLimited(ip, env) {
  const raw = env.RATE_LIMIT_PER_MIN;
  const perMin = raw === undefined || raw === '' ? 40 : parseInt(raw, 10);
  if (!Number.isFinite(perMin) || perMin <= 0) return false;
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now - b.start >= 60000) {
    b = { start: now, n: 0 };
    buckets.set(ip, b);
  }
  b.n += 1;
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (now - v.start >= 60000) buckets.delete(k);
  }
  return b.n > perMin;
}

class HttpError extends Error {
  constructor(status, code, message, detail) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/* 함께 쓰는 함수들 — claude.ai 개인용 모드(js/local-claude.js), 내 컴퓨터 모드(tools/local-server.mjs),
 * 테스트 페이지(tools/fake-claude.js)가 이 코드를 그대로 가져다 씁니다.
 * (Cloudflare에서는 쓰이지 않음. 규칙 문구를 고치면 모든 모드에 함께 반영됩니다) */
export const _internal = {
  NO_FACE,
  FALLBACK_STORY,
  memoryBlock,
  refusalScene,
  cleanName,
  parseScene,
  normalizeScene,
  sceneSchema,
  engineRules,
  formatExample,
  renderTranscript,
  cleanConversation,
  cleanList,
  seal,
  unseal,
  openMemories,
  siteBase,
  thinkingOff,
  toModelJson,
};
