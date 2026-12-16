/* ─────────────────────────────────────────────────────────────
 *  게임 설정 — 보통은 이 파일만 고치면 됩니다.
 * ───────────────────────────────────────────────────────────── */
export const CONFIG = {
  // ① 중계 서버(Cloudflare Worker) 주소 — README 3단계에서 복사해 넣으세요.
  WORKER_URL: 'https://jesus-vn.jesus-otome.workers.dev',

  // ② 화면에 보이는 글자
  GAME_TITLE: '두근두근 예수님',
  CHARACTER_NAME: '예수', // 대화창 위 이름표
  PLAYER_NAME: '나', // 플레이어가 말할 때 이름표
  CHOICE_PROMPT: '어떻게 할까?', // 선택지가 나올 때 대화창 문구
  CUSTOM_PLACEHOLDER: '직접 입력하기', // 세 번째 선택지(직접 입력) 칸의 안내 문구

  // ③ 이미지 규칙 (images 폴더)
  //   예수님_기쁨.png → 표정 '기쁨' / 그 밖의 이미지는 파일 이름이 곧 배경 이름 (예: 갈릴리 호숫가.png)
  SPRITE_PREFIX: '예수님_',
  MANUAL_IMAGES: [
    // 이미지 자동 인식이 안 될 때만 파일 이름을 직접 적으세요. 예: '예수님_기쁨.png', '교회.png',
  ],

  // ④ 진행
  START_MESSAGE: '[게임 시작] 첫 장면을 열어 주세요.',
  SUMMARY_EVERY: 30, // 몇 턴마다 대화를 요약해 '기억'으로 저장할지
  KEEP_RECENT_TURNS: 6, // 요약한 뒤에도 원문 그대로 기억할 최근 턴 수
  INPUT_MAX_LENGTH: 200, // 직접 입력할 때 쓸 수 있는 글자 수

  // ⑤ 연출
  TEXT_SPEED: 30, // 글자가 나오는 간격(ms). 0이면 한 번에 표시
  BOX_OPACITY: 0.65, // 대화창·선택지 검은 배경의 불투명도 (0.5~0.75 권장)

  // ⑥ claude.ai 안에서(개인용) 플레이할 때 쓸 모델 — 내 Claude 구독(Pro 등) 사용량을 씁니다.
  //    (GitHub Pages 공개 버전은 Worker 설정의 MODEL·EFFORT를 따릅니다)
  LOCAL_MODEL: 'claude-opus-5-5', // 비워 두면 아래 등급에 맡김
  LOCAL_EFFORT: 'medium', // low | medium | high
  LOCAL_MODEL_TIER: 'complex', // 위 모델을 쓸 수 없을 때: quick(빠름) | default(보통) | complex(가장 똑똑함)

  // ⑦ 저장 (브라우저 저장소 이름 — 바꾸면 모든 플레이어의 진행이 처음부터 시작됩니다)
  SAVE_KEY: 'jesus-vn-save-v1',
};
