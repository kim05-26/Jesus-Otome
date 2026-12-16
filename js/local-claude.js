/* claude.ai 안(아티팩트)에서 열렸을 때: 내 Claude 계정(Pro 등)의 사용량으로 Claude를 직접 부릅니다.
 * API 키·크레딧·중계 서버 없이 혼자 플레이해 보는 용도입니다.
 * 규칙 문구와 응답 해석은 worker/worker.js와 같은 코드를 그대로 씁니다. */
import { CONFIG } from './config.js';
import { ApiError } from './errors.js';
import { _internal as E } from '../worker/worker.js';

const MAX_BYTES = 230 * 1024; // 한 번에 보낼 수 있는 글자 양(256KiB)보다 조금 작게

let samplePromise = null;
function getSample() {
  if (!samplePromise) {
    samplePromise = Promise.resolve()
      .then(() => window.claude.use('sample'))
      .catch(() => null);
  }
  return samplePromise;
}

async function requireSample() {
  const sample = await getSample();
  if (!sample) {
    throw new ApiError('unavailable', '이 화면에서는 Claude를 부를 수 없어요.\nclaude.ai에 로그인한 상태에서 열어 주세요.', null, undefined, true);
  }
  return sample;
}

const stories = new Map();
async function loadStory(name) {
  if (stories.has(name)) return stories.get(name);
  let entry = { text: E.FALLBACK_STORY[name], ok: false };
  try {
    const res = await fetch(`story/${name}.txt`, { cache: 'no-cache' });
    const text = res.ok ? (await res.text()).trim() : '';
    if (text) entry = { text, ok: true };
  } catch {
    /* 기본 설정으로 진행 */
  }
  if (entry.ok) stories.set(name, entry);
  return entry;
}

function options() {
  const o = { cache: false, modelTier: CONFIG.LOCAL_MODEL_TIER || 'complex' };
  if (CONFIG.LOCAL_MODEL) o.model = CONFIG.LOCAL_MODEL;
  if (CONFIG.LOCAL_EFFORT) o.effort = CONFIG.LOCAL_EFFORT;
  return o;
}

/* ── 대화 ── */
export async function chat({ characterName, assets, memories, messages }) {
  const sample = await requireSample();
  const name = E.cleanName(characterName) || '예수';
  const emotions = E.cleanList(assets && assets.emotions).filter((e) => e !== E.NO_FACE);
  const backgrounds = E.cleanList(assets && assets.backgrounds);
  const story = await loadStory('character');
  const mems = openMemories(memories);

  let rules = `${story.text}\n\n${E.engineRules(name, emotions, backgrounds)}\n\n${E.formatExample(name)}`;
  if (mems.length) rules += `\n\n${E.memoryBlock(mems)}`;
  const turns = fitBytes(E.cleanConversation(messages), byteLength(rules));
  const input = [{ role: 'user', content: rules }, ...turns];

  let result;
  try {
    result = await sample(input, options());
  } catch (e) {
    if (e && e.code === 'refused') return { scene: E.refusalScene(), assistant: null, meta: meta(story) };
    throw toApiError(e);
  }
  const scene = E.normalizeScene(E.parseScene(result.text), { characterName: name, emotions, backgrounds });
  return { scene, assistant: E.toModelJson(scene), meta: meta(story, result) };
}

/* ── 30턴 요약 ── */
export async function summarize({ characterName, messages, memories, fromTurn, toTurn }) {
  const sample = await requireSample();
  const name = E.cleanName(characterName) || '예수';
  const msgs = (Array.isArray(messages) ? messages : []).filter(
    (m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string',
  );
  if (!msgs.length) throw new ApiError('bad_request', '요약할 대화가 없습니다.');
  const range = Number.isInteger(fromTurn) && Number.isInteger(toTurn) ? `${fromTurn}~${toTurn}턴` : '';
  const story = await loadStory('summary');
  const prev = openMemories(memories);
  const previous = prev.length ? '[이전 기억]\n' + prev.map((m) => `(${m.range || '이전'}) ${m.text}`).join('\n\n') + '\n\n' : '';
  const prompt =
    `${story.text}\n\n${previous}[이번 대화${range ? ` (${range})` : ''}]\n${E.renderTranscript(msgs, name)}\n\n` +
    '위 [이번 대화]를 지침대로 요약하세요. 요약문만 출력합니다.';

  let result;
  try {
    result = await sample(prompt, options());
  } catch (e) {
    throw toApiError(e);
  }
  const text = String(result.text || '').trim().slice(0, 6000);
  if (!text) throw new ApiError('empty_completion', '요약 결과가 비어 있습니다.');
  return { memory: sealLocal({ r: range, s: text, at: Date.now() }), meta: meta(story, result) };
}

/* ── 기억: 화면에 보이지 않게, 브라우저에는 알아보기 어려운 형태로 저장 (진짜 암호화는 공개용 서버 버전에서) ── */
const enc = new TextEncoder();
const dec = new TextDecoder();
const MASK = 0x5a;

function sealLocal(obj) {
  const bytes = enc.encode(JSON.stringify(obj));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b ^ MASK);
  return 'l1.' + btoa(bin);
}

function openMemories(tokens) {
  const out = [];
  for (const t of Array.isArray(tokens) ? tokens : []) {
    if (typeof t !== 'string' || !t.startsWith('l1.')) continue;
    try {
      const bin = atob(t.slice(3));
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0) ^ MASK);
      const m = JSON.parse(dec.decode(bytes));
      if (m && typeof m.s === 'string' && m.s.trim()) out.push({ range: String(m.r || ''), text: m.s.trim() });
    } catch {
      /* 깨진 기억은 건너뜀 */
    }
  }
  return out;
}

/* ── 도구 ── */
function byteLength(s) {
  return enc.encode(s).length;
}

function fitBytes(turns, reserved) {
  let list = turns.slice();
  let total = reserved + list.reduce((n, m) => n + byteLength(m.content), 0);
  while (total > MAX_BYTES && list.length > 2) {
    total -= byteLength(list[0].content) + byteLength(list[1].content);
    list = list.slice(2); // 가장 오래된 한 턴(플레이어+Claude)씩 덜어냄
  }
  return list;
}

function meta(story, result) {
  return {
    backend: 'claude.ai',
    prompt: story.ok ? 'site' : 'fallback',
    model: (result && result.modelApplied) || null,
    tier: (result && result.modelTierApplied) || null,
    truncated: Boolean(result && result.truncated),
  };
}

function toApiError(e) {
  const code = (e && e.code) || 'upstream_error';
  const usageLimit = code === 'rate_limited' && e.reason === 'usage_limit';
  const table = {
    not_granted: ['Claude 사용을 허락해야 대화할 수 있어요.\n새로고침한 뒤 다시 시작하면 다시 물어봐요.', true],
    sampling_disabled: ['이 계정에서는 여기서 Claude를 쓸 수 없어요.', true],
    capability_disabled: ['이 화면에서는 Claude를 쓸 수 없어요. claude.ai에서 열어 주세요.', true],
    not_declared: ['이 화면에서는 Claude를 쓸 수 없어요. claude.ai에서 열어 주세요.', true],
    capability_removed: ['Claude 앱을 최신 버전으로 업데이트해 주세요.', true],
    session_expired: ['claude.ai 로그인이 풀렸어요. 다시 로그인해 주세요.', false],
    rate_limited: usageLimit
      ? ['Claude 사용 한도에 도달했어요. 한도가 다시 채워진 뒤에 이어서 해 주세요.\n(진행 상황은 저장돼 있어요)', false]
      : ['요청이 몰렸어요. 잠시 뒤에 다시 시도해 주세요.', false],
    prompt_too_large: ['대화가 너무 길어서 보낼 수 없어요.', false],
    empty_completion: ['답이 비어 있었어요.', false],
    upstream_error: ['Claude 연결이 잠시 끊겼어요.', false],
  };
  const [message, permanent] = table[code] || ['알 수 없는 오류가 생겼어요.', false];
  return new ApiError(code, message, e && e.message, undefined, permanent);
}
