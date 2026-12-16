/* 이미지 자동 인식 (images 폴더)
 *  · '예수님_기쁨.png'처럼 SPRITE_PREFIX로 시작 → 캐릭터 표정 '기쁨'
 *    ('예수님_(기쁨).png'처럼 괄호로 감싸도 됩니다)
 *  · 한 그림을 여러 표정에 쓰려면 쉼표로 나눕니다: '예수님_미소, 다정.png' → 표정 '미소'와 '다정'이 같은 그림
 *  · 그 밖의 이미지 → 배경 (파일 이름 = 배경 이름, 예: '갈릴리 호숫가.png')
 *  · '_'로 시작하는 파일은 무시합니다. '없음'은 '숨김'에 쓰는 예약어라 이미지 이름으로 쓰지 않습니다.
 * 목록을 찾는 순서
 *  ① images/manifest.json — GitHub Actions 배포가 자동으로 만들어 줍니다.
 *  ② GitHub API — github.io 주소에서 저장소의 images 폴더를 직접 읽습니다.
 *  ③ config.js의 MANUAL_IMAGES */
import { CONFIG } from './config.js';

const IMG_RE = /\.(png|jpe?g|webp|gif|avif)$/i;
const RESERVED = '없음'; // 표정 '없음' = 예수님 숨김, 배경 '없음' = 기본 배경

export async function discoverImages() {
  const sources = [
    ['manifest', fromManifest],
    ['github', fromGitHub],
    ['manual', fromManual],
  ];
  for (const [name, load] of sources) {
    try {
      const files = await load();
      if (Array.isArray(files)) return build(files, name);
    } catch (e) {
      console.info(`[이미지] ${name} 목록을 읽지 못함`, e);
    }
  }
  return build([], 'none');
}

export function assetLists(assets) {
  return {
    emotions: [...assets.sprites.keys()].sort(),
    backgrounds: [...assets.backgrounds.keys()].sort(),
  };
}

async function fromManifest() {
  const res = await fetch('images/manifest.json', { cache: 'no-cache' });
  if (!res.ok) return null;
  const data = await res.json();
  return Array.isArray(data && data.files) ? data.files : null;
}

async function fromGitHub() {
  const m = location.hostname.match(/^([a-z0-9-]+)\.github\.io$/i);
  if (!m) return null;
  const owner = m[1];
  const first = location.pathname.split('/').filter(Boolean)[0] || '';
  const repo = first && !first.includes('.') ? first : `${owner}.github.io`;
  const cacheKey = `jesus-vn-imagelist:${owner}/${repo}`;
  try {
    const c = JSON.parse(sessionStorage.getItem(cacheKey) || 'null');
    if (c && Date.now() - c.at < 10 * 60 * 1000 && Array.isArray(c.files)) return c.files;
  } catch {
    /* 무시 */
  }
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/images`, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) return null;
  const list = await res.json();
  if (!Array.isArray(list)) return null;
  const files = list.filter((x) => x && x.type === 'file' && typeof x.name === 'string').map((x) => x.name);
  try {
    sessionStorage.setItem(cacheKey, JSON.stringify({ at: Date.now(), files }));
  } catch {
    /* 무시 */
  }
  return files;
}

async function fromManual() {
  const list = Array.isArray(CONFIG.MANUAL_IMAGES) ? CONFIG.MANUAL_IMAGES : [];
  if (!list.length) return null;
  return list.filter((f) => typeof f === 'string' && f.trim()).map((f) => (IMG_RE.test(f) ? f.trim() : `${f.trim()}.png`));
}

function build(files, source) {
  const prefix = String(CONFIG.SPRITE_PREFIX || '').normalize('NFC');
  const sprites = new Map();
  const backgrounds = new Map();
  for (const raw of files) {
    if (typeof raw !== 'string' || !IMG_RE.test(raw)) continue;
    const base = raw.replace(IMG_RE, '').normalize('NFC').trim();
    if (!base || base.startsWith('_') || base.startsWith('.')) continue;
    const urls = candidates(raw, source === 'manual');
    if (prefix && base.startsWith(prefix)) {
      for (const emotion of spriteNames(base.slice(prefix.length))) {
        if (!sprites.has(emotion)) sprites.set(emotion, urls);
      }
    } else {
      const name = unwrap(base);
      if (name && name !== RESERVED && !backgrounds.has(name)) backgrounds.set(name, urls);
    }
  }
  return { sprites, backgrounds, source };
}

/* '미소, 다정' → ['미소', '다정'] · '(기쁨)' → ['기쁨'] */
export function spriteNames(s) {
  return unwrap(s)
    .split(/\s*[,，、]\s*/)
    .map(unwrap)
    .filter((n) => n && n !== RESERVED);
}

/* 맥에서 올린 한글 파일 이름(자모 분리형)까지 찾을 수 있도록 후보 주소를 만듭니다. */
function candidates(raw, manual) {
  const names = manual ? [raw, raw.normalize('NFD'), raw.normalize('NFC')] : [raw];
  return [...new Set(names)].map((n) => 'images/' + encodeURIComponent(n));
}

function unwrap(s) {
  return s
    .trim()
    .replace(/^[(（[【]\s*(.*?)\s*[)）\]】]$/u, '$1')
    .trim();
}
