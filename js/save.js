/* 진행 상황 저장 — 브라우저 저장소(localStorage)에만 둡니다.
 * 브라우저에서 '쿠키 및 사이트 데이터'를 지우면 진행 상황과 기억도 함께 지워집니다.
 * 기억(30턴 요약)은 중계 서버가 암호화한 값이라 여기서도 내용을 읽을 수 없습니다. */

const VERSION = 1;

export function fresh() {
  return {
    v: VERSION,
    id: Math.random().toString(36).slice(2) + Date.now().toString(36),
    turn: 0, // 플레이어가 말한 횟수(완료된 턴)
    history: [], // 아직 요약되지 않은 대화 원문 {t, role, content}
    memories: [], // 암호화된 요약 목록
    summarizedUpTo: 0, // 몇 턴까지 요약했는지
    scene: null, // 지금 화면 {background, emotion, lines, index, choices, phase}
    pending: null, // 보냈지만 아직 답을 못 받은 플레이어 입력
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export function load(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || s.v !== VERSION || !Array.isArray(s.history) || !Array.isArray(s.memories)) return null;
    return s;
  } catch {
    return null;
  }
}

export function save(key, state) {
  try {
    state.updatedAt = Date.now();
    localStorage.setItem(key, JSON.stringify(state));
    return true;
  } catch (e) {
    console.warn('[저장 실패]', e);
    return false;
  }
}

export function clear(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* 저장소를 못 쓰는 환경 */
  }
}
