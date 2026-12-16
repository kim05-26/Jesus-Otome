/* Claude와 주고받기 — 어디서 열렸는지에 따라 길이 셋입니다.
 *  · claude.ai 안(아티팩트)에서 열리면 → 내 Claude 계정의 사용량으로 직접 호출 (local-claude.js)
 *  · '예수님과 대화하기.bat'(tools/local-server.mjs)로 열리면 → 내 컴퓨터의 Claude Code로 호출 (같은 주소의 /api)
 *  · GitHub Pages 같은 일반 웹에서 열리면 → 중계 서버(Cloudflare Worker)를 거쳐 API로 호출 */
import { CONFIG } from './config.js';
import { ApiError } from './errors.js';

export { ApiError };

export function backend() {
  if (typeof window !== 'undefined' && window.claude && typeof window.claude.use === 'function') return 'claude.ai';
  if (typeof document !== 'undefined' && document.querySelector('meta[name="jesus-vn-backend"][content="local"]')) return 'local';
  return 'worker';
}

let localModule = null;
const local = () => (localModule ||= import('./local-claude.js'));

export function workerConfigured() {
  const u = String(CONFIG.WORKER_URL || '');
  return /^https?:\/\//.test(u) && !u.includes('여기에');
}

async function post(body, timeoutMs) {
  const isLocal = backend() === 'local';
  if (!isLocal && !workerConfigured()) {
    throw new ApiError('setup', 'js/config.js의 WORKER_URL에 중계 서버 주소를 넣어 주세요.');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(isLocal ? 'api' : CONFIG.WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new ApiError('timeout', '응답이 너무 늦어요.');
    const message = isLocal
      ? "내 컴퓨터의 연결 창이 꺼져 있어요.\n'예수님과 대화하기.bat'을 다시 실행해 주세요."
      : '중계 서버에 연결하지 못했어요.';
    throw new ApiError('network', message, String((e && e.message) || e));
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.error) {
    const er = (data && data.error) || {};
    throw new ApiError(er.code || `http_${res.status}`, er.message || `서버 오류 (${res.status})`, er.detail, res.status);
  }
  return data;
}

// 내 컴퓨터 모드는 Claude Code를 켜는 시간까지 있어 기다리는 시간을 넉넉히 둡니다. (서버 쪽 제한보다 조금 길게)
export const chat = async (payload) => {
  const b = backend();
  if (b === 'claude.ai') return (await local()).chat(payload);
  return post({ type: 'chat', ...payload }, b === 'local' ? 300000 : 90000);
};

export const summarize = async (payload) => {
  const b = backend();
  if (b === 'claude.ai') return (await local()).summarize(payload);
  return post({ type: 'summary', ...payload }, b === 'local' ? 330000 : 120000);
};
