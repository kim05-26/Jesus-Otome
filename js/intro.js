/* 도입부 — '새로 시작'을 누르면 Claude의 첫 장면보다 먼저 게임이 바로 보여 주는 지문 (story/intro.txt)
 *  · 빈 줄로 나눈 한 덩어리가 대화창 한 칸입니다.
 *  · '#'으로 시작하는 줄은 메모(화면에 안 나옴). '배경: 이름' · '표정: 이름' 줄은 그다음 칸부터 적용됩니다.
 *  · 플레이어가 읽는 동안 Claude가 첫 장면을 만들어서, 처음 기다리는 시간이 짧게 느껴집니다.
 *  · 읽은 내용은 [게임 시작] 메시지에 함께 보내서 Claude가 그 뒤를 이어 씁니다.
 *  · 파일이 없거나 비어 있으면 예전처럼 Claude가 첫 장면을 처음부터 씁니다. */
import { CONFIG } from './config.js';

const MAX_LINES = 30;
const NO_FACE = '없음';

export async function loadIntro() {
  // 테스트 페이지는 만들 때 넣어 둔 글을 씁니다. (파일을 직접 열면 브라우저가 읽기를 막기 때문)
  let text = typeof CONFIG.INTRO_TEXT === 'string' ? CONFIG.INTRO_TEXT : null;
  if (text === null) {
    try {
      const res = await fetch('story/intro.txt', { cache: 'no-cache' });
      text = res.ok ? await res.text() : '';
    } catch {
      text = '';
    }
  }
  return parseIntro(text);
}

/** → [{ text, background, emotion }] */
export function parseIntro(text) {
  const out = [];
  let background = '';
  let emotion = NO_FACE;
  let buf = [];
  const flush = () => {
    const t = buf.join(' ').replace(/\s+/g, ' ').trim();
    if (t && out.length < MAX_LINES) out.push({ text: t, background, emotion });
    buf = [];
  };
  for (const raw of String(text || '').replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#')) continue;
    if (!line) {
      flush();
      continue;
    }
    const m = line.match(/^(배경|표정)\s*[:：]\s*(.*)$/);
    if (m) {
      flush();
      const value = m[2].normalize('NFC').trim();
      if (m[1] === '배경') background = value;
      else emotion = value || NO_FACE;
      continue;
    }
    buf.push(line);
  }
  flush();
  return out;
}

/** Claude에게 보내는 첫 메시지: [게임 시작] + 플레이어가 방금 읽은 도입부 */
export function startMessage(lines) {
  const base = CONFIG.START_MESSAGE;
  if (!Array.isArray(lines) || !lines.length) return base;
  return (
    `${base}\n[도입부 — 게임이 방금 플레이어에게 보여 준 지문입니다. 되풀이하지 말고 바로 뒤를 이어 쓰세요.]\n` +
    lines.map((l) => l.text).join('\n')
  );
}
