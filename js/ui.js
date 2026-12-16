/* 화면 표시 담당: 배경·캐릭터 전환, 타자 효과, 선택지(1·2 + 직접 입력), 타이틀, 엔딩, 확인 창 */
import { CONFIG } from './config.js';

const $ = (id) => document.getElementById(id);
let el = {};
let handlers = {};
let typing = null;

export function init(h) {
  handlers = h;
  el = {
    stage: $('stage'),
    hud: $('hud'),
    bg: [$('bg-0'), $('bg-1')],
    sprite: [$('sprite-0'), $('sprite-1')],
    nameTag: $('name-tag'),
    dialog: $('dialog'),
    text: $('dialog-text'),
    next: $('next-mark'),
    dots: $('loading-dots'),
    choices: $('choice-area'),
    debug: $('debug'),
    title: $('title-screen'),
    titleText: $('game-title'),
    continueBtn: $('continue-btn'),
    newBtn: $('new-btn'),
    ending: $('ending-screen'),
    endingLabel: $('ending-label'),
    endingTitle: $('ending-title'),
    endingBtn: $('ending-btn'),
    confirm: $('confirm'),
    confirmText: $('confirm-text'),
    confirmOk: $('confirm-ok'),
    confirmCancel: $('confirm-cancel'),
    live: $('sr-live'),
  };

  document.title = CONFIG.GAME_TITLE;
  el.titleText.textContent = CONFIG.GAME_TITLE;
  document.documentElement.style.setProperty('--box-alpha', String(CONFIG.BOX_OPACITY));

  // 화면을 누르면 다음 대사로
  el.stage.addEventListener('click', (e) => {
    if (e.target.closest('button, input, form, #title-screen, #ending-screen, #confirm')) return;
    handlers.advance?.();
  });

  // 키보드: Space/Enter = 다음 · 1, 2 = 선택지 · 3 = 직접 입력칸으로 · Esc = 입력칸에서 나오기
  document.addEventListener('keydown', (e) => {
    if (!el.confirm.hidden || !el.title.hidden || !el.ending.hidden || e.isComposing) return;
    const t = e.target instanceof Element ? e.target : null;
    if (t && t.matches('input, textarea')) {
      if (e.key === 'Escape') t.blur();
      return;
    }
    if (t && t.closest('button')) return; // 포커스된 버튼은 원래 동작대로
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      handlers.advance?.();
    } else if (/^[1-9]$/.test(e.key) && !el.choices.hidden) {
      const item = el.choices.children[Number(e.key) - 1];
      if (!item) return;
      e.preventDefault();
      if (item.tagName === 'FORM') item.querySelector('input').focus();
      else item.click();
    }
  });

  el.continueBtn.addEventListener('click', () => handlers.continueGame?.());
  el.newBtn.addEventListener('click', () => handlers.newGame?.());
  el.endingBtn.addEventListener('click', () => handlers.toTitle?.());
}

/* ── 타이틀 ── */
export function showTitle(canContinue) {
  el.ending.hidden = true;
  el.title.hidden = false;
  el.hud.hidden = true;
  el.continueBtn.hidden = !canContinue;
}

export function setTitleNote(text) {
  const note = document.getElementById('title-note');
  if (note) note.textContent = text;
}

export function showGame() {
  el.ending.hidden = true;
  el.title.hidden = true;
  el.hud.hidden = false;
}

/* ── 엔딩: '엔딩 1 · 나를 따라오렴' → 작은 글씨 '엔딩 1' + 큰 제목 '나를 따라오렴' ── */
export function showEnding(title) {
  const t = String(title || '').trim();
  const i = t.indexOf('·');
  const label = i > 0 ? t.slice(0, i).trim() : '';
  const main = i > 0 ? t.slice(i + 1).trim() : t;
  el.endingLabel.textContent = label;
  el.endingLabel.hidden = !label;
  el.endingTitle.textContent = main || '끝';
  el.live.textContent = t;
  el.hud.hidden = true;
  el.ending.hidden = false;
  // 버튼은 제목이 떠오른 뒤에 나타남 → 대사를 넘기던 Space·Enter가 바로 '처음으로'를 누르지 않게 그때 포커스
  clearTimeout(endingFocusTimer);
  endingFocusTimer = setTimeout(() => {
    if (!el.ending.hidden) el.endingBtn.focus({ preventScroll: true });
  }, 1500);
}
let endingFocusTimer = 0;

/* ── 대화창 ── */
export function say(name, text, { instant = false } = {}) {
  if (typing) {
    clearInterval(typing.timer);
    typing.resolve(false);
    typing = null;
  }
  el.nameTag.textContent = name || '';
  el.nameTag.classList.toggle('empty', !name);
  el.live.textContent = (name ? `${name}: ` : '') + (text || '');
  el.text.scrollTop = 0;

  const chars = Array.from(text || '');
  const speed = Number(CONFIG.TEXT_SPEED) || 0;
  return new Promise((resolve) => {
    if (instant || speed <= 0 || chars.length === 0) {
      el.text.textContent = text || '';
      resolve(true);
      return;
    }
    el.text.textContent = '';
    let i = 0;
    const t = { resolve, timer: 0, finish: null };
    t.finish = () => {
      clearInterval(t.timer);
      el.text.textContent = text;
      if (typing === t) typing = null;
      resolve(true);
    };
    t.timer = setInterval(() => {
      el.text.textContent += chars[i++];
      if (i >= chars.length) t.finish();
    }, speed);
    typing = t;
  });
}

export const isTyping = () => Boolean(typing);
export function finishTyping() {
  if (typing) typing.finish();
}

export function showNext(on) {
  el.next.hidden = !on;
}

export function setLoading(on) {
  el.dots.hidden = !on;
}

/* 선택지: 1·2번은 Claude가 만든 문장, 3번은 플레이어가 직접 입력하는 칸. null이면 숨김.
 * custom: false → 직접 입력칸 없이 버튼만 (엔딩 속 정해진 행동) */
export function showChoices(list, { custom = true } = {}) {
  el.choices.replaceChildren();
  if (!list) {
    el.choices.hidden = true;
    return;
  }
  const picks = list.slice(0, 2);
  picks.forEach((c, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'choice';
    b.textContent = c;
    b.style.animationDelay = `${i * 70}ms`;
    b.addEventListener('click', () => handlers.choose?.(i));
    el.choices.appendChild(b);
  });
  if (!custom) {
    el.choices.hidden = false;
    return;
  }

  const form = document.createElement('form');
  form.className = 'choice choice-custom';
  form.autocomplete = 'off';
  form.style.animationDelay = `${picks.length * 70}ms`;
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = CONFIG.INPUT_MAX_LENGTH;
  input.placeholder = CONFIG.CUSTOM_PLACEHOLDER;
  input.enterKeyHint = 'send';
  input.setAttribute('aria-label', '직접 입력');
  const send = document.createElement('button');
  send.type = 'submit';
  send.textContent = '보내기';
  form.append(input, send);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    handlers.submit?.(input.value);
  });
  form.addEventListener('click', (e) => {
    if (e.target === form) input.focus();
  });
  el.choices.appendChild(form);
  el.choices.hidden = false;
}

export function focusCustom() {
  const input = el.choices.querySelector('.choice-custom input');
  if (input) input.focus({ preventScroll: true });
}

/* ── 이미지 (미리 불러온 뒤 부드럽게 바꿈) ── */
const probes = new Map();
function probe(url) {
  if (!probes.has(url)) {
    probes.set(
      url,
      new Promise((resolve) => {
        const im = new Image();
        im.onload = () => resolve(true);
        im.onerror = () => resolve(false);
        im.src = url;
      }),
    );
  }
  return probes.get(url);
}

async function firstLoadable(urls) {
  for (const u of urls || []) if (await probe(u)) return u;
  return null;
}

export function preload(urlLists) {
  for (const urls of urlLists) firstLoadable(urls);
}

let bgFront = 0;
let bgToken = 0;
export async function setBackground(urls) {
  const token = ++bgToken;
  const url = urls ? await firstLoadable(urls) : null;
  if (token !== bgToken) return;
  const front = el.bg[bgFront];
  if ((front.dataset.url || '') === (url || '')) return;
  const back = el.bg[1 - bgFront];
  back.style.backgroundImage = url ? `url("${url}")` : 'none';
  back.dataset.url = url || '';
  back.classList.add('show');
  front.classList.remove('show');
  bgFront = 1 - bgFront;
}

let spFront = 0;
let spToken = 0;
export async function setSprite(urls) {
  const token = ++spToken;
  const url = urls ? await firstLoadable(urls) : null;
  if (token !== spToken) return;
  const front = el.sprite[spFront];
  if ((front.dataset.url || '') === (url || '')) return;
  if (!url) {
    front.classList.remove('show');
    front.dataset.url = '';
    return;
  }
  const back = el.sprite[1 - spFront];
  back.src = url;
  back.dataset.url = url;
  try {
    await back.decode();
  } catch {
    /* 해독 실패해도 그냥 표시 */
  }
  if (token !== spToken) return;
  back.classList.add('show');
  front.classList.remove('show');
  front.dataset.url = '';
  spFront = 1 - spFront;
}

/* ── 기타 ── */
export function setDebug(text) {
  el.debug.hidden = text == null;
  if (text != null) el.debug.textContent = text;
}

export function confirm(message, okLabel = '확인') {
  return new Promise((resolve) => {
    el.confirmText.textContent = message;
    el.confirmOk.textContent = okLabel;
    el.confirm.hidden = false;
    const done = (v) => {
      el.confirm.hidden = true;
      el.confirmOk.onclick = null;
      el.confirmCancel.onclick = null;
      resolve(v);
    };
    el.confirmOk.onclick = () => done(true);
    el.confirmCancel.onclick = () => done(false);
    el.confirmCancel.focus();
  });
}
