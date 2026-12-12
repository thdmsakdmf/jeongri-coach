/* 정리 코치 — 프런트엔드 (프레임워크 없음)
 * 저장 위치
 *  - 세션 진행 상태·기록: localStorage (이 브라우저에만)
 *  - 사진: IndexedDB (이 브라우저에만). 마무리에서 "저장 안 함"을 고르면 지워짐
 *  - 실시간 분석 모드에서만 축소된 사진 1장이 /api/analyze 로 전송됨 (API 키는 서버에만 있음)
 */
(() => {
  'use strict';

  // ───────────────────────── 상수
  const CUR_KEY = 'coach.current.v1';
  const HIST_KEY = 'coach.history.v1';
  const GOALS = {
    visible: { t: '눈에 보이는 것 치우기', d: '밖에 나와 있는 물건을 제자리로' },
    zone: { t: '한 구역 비우기', d: '책상 위, 의자처럼 한 곳만 비워 보기' },
    sort: { t: '물건을 종류별로 정리하기', d: '같은 종류끼리 모아 보기' },
  };
  const MINUTES = [5, 15, 30];
  const STEP_BUDGET = { 5: 3, 15: 6, 30: 10 };
  const CAT_ORDER = { '쓰레기로 보이는 것': 0, '식기': 1, '가방': 2, '옷': 3, '종이': 4, '책': 5, '전자기기': 6, '화장품': 6, '기타': 7 };
  const CAT_LABEL = { '식기': '컵·그릇', '쓰레기로 보이는 것': '쓰레기로 보이는 것', '전자기기': '전자기기·선' };
  const DECISIONS = { place: '제자리로', toss: '버릴래요', donate: '나눌래요', later: '아직 몰라요' };
  const QUICK_ITEMS = ['컵', '옷', '종이', '가방', '책', '택배 상자', '충전기 선', '화장품'];

  // 데모 모드 + 샘플 사진일 때만 쓰는 예시 결과 (실제 분석 아님)
  const SAMPLE_RESULT = {
    quality: { ok: true, reason: '' },
    zones: ['책상 위', '의자', '바닥'],
    items: [
      { name: '컵', count: 2, category: '식기', zone: '책상 위', confidence: 0.92 },
      { name: '종이 뭉치', count: 2, category: '종이', zone: '책상 위', confidence: 0.85 },
      { name: '책', count: 3, category: '책', zone: '책상 위', confidence: 0.82 },
      { name: '충전기 선', count: 1, category: '전자기기', zone: '책상 위', confidence: 0.5, note: '선이 겹쳐 보여서 확실하지 않아요' },
      { name: '가방', count: 1, category: '가방', zone: '의자', confidence: 0.9 },
      { name: '옷', count: 3, category: '옷', zone: '바닥', confidence: 0.72, note: '몇 벌인지는 정확하지 않아요' },
      { name: '택배 상자', count: 1, category: '기타', zone: '바닥', confidence: 0.86 },
      { name: '종이 한 장', count: 1, category: '종이', zone: '바닥', confidence: 0.45, note: '영수증인지 메모인지 알 수 없어요' },
    ],
  };

  // ───────────────────────── 상태
  let config = { mode: 'demo' };
  let screen = 'home';
  let session = load(CUR_KEY, null);
  let history = load(HIST_KEY, []);
  let editingId = null;
  let pendingPhoto = null; // {dataUrl, isSample, quality}
  let analyzePromise = null;
  let tick = null;
  const photoCache = {};

  const $app = document.getElementById('app');
  const $back = document.getElementById('backBtn');
  const $badge = document.getElementById('modeBadge');
  const $toast = document.getElementById('toast');
  const $sheet = document.getElementById('sheet');

  // ───────────────────────── 유틸
  function load(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }
  function saveSession() { if (session) localStorage.setItem(CUR_KEY, JSON.stringify(session)); else localStorage.removeItem(CUR_KEY); }
  function saveHistory() { localStorage.setItem(HIST_KEY, JSON.stringify(history.slice(0, 30))); }
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function jong(w) { const c = String(w).trim().slice(-1).charCodeAt(0); if (!(c >= 0xac00 && c <= 0xd7a3)) return -1; return (c - 0xac00) % 28; }
  const eul = (w) => w + (jong(w) > 0 ? '을' : '를');
  const ro = (w) => { const j = jong(w); return w + (j > 0 && j !== 8 ? '으로' : '로'); };
  const eun = (w) => w + (jong(w) > 0 ? '은' : '는');
  function toast(msg) { $toast.textContent = msg; $toast.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => ($toast.hidden = true), 2400); }
  const fmtDate = (t) => { const d = new Date(t); return `${d.getMonth() + 1}월 ${d.getDate()}일`; };

  // ───────────────────────── IndexedDB (사진)
  const dbp = new Promise((res, rej) => {
    const r = indexedDB.open('jeongri-coach', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('photos');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  async function idb(mode, fn) {
    const db = await dbp;
    return new Promise((res, rej) => {
      const tx = db.transaction('photos', mode);
      const rq = fn(tx.objectStore('photos'));
      tx.oncomplete = () => res(rq && rq.result);
      tx.onerror = () => rej(tx.error);
    });
  }
  const putPhoto = (id, data) => { photoCache[id] = data; return idb('readwrite', (s) => s.put(data, id)); };
  const getPhoto = async (id) => photoCache[id] || (photoCache[id] = await idb('readonly', (s) => s.get(id)));
  const delPhoto = (id) => { delete photoCache[id]; return idb('readwrite', (s) => s.delete(id)); };

  // ───────────────────────── 사진 처리
  function loadImg(src) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; }); }
  async function toJpeg(src, max = 1280) {
    const img = await loadImg(src);
    const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * s), h = Math.round(img.naturalHeight * s);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    return { dataUrl: c.toDataURL('image/jpeg', 0.82), w: img.naturalWidth, h: img.naturalHeight, canvas: c };
  }
  // 흐림·밝기 간단 점검 (기기 안에서만 계산)
  function checkQuality(canvas, origW, origH) {
    if (Math.min(origW, origH) < 400) return { ok: false, reason: '사진이 작아서 물건이 잘 안 보일 수 있어요.' };
    const w = 200, h = Math.round(canvas.height * (200 / canvas.width));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d'); ctx.drawImage(canvas, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const g = new Float32Array(w * h); let sum = 0;
    for (let i = 0; i < w * h; i++) { g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; sum += g[i]; }
    const mean = sum / (w * h);
    let lsum = 0, lsq = 0, n = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x; const l = g[i - w] + g[i + w] + g[i - 1] + g[i + 1] - 4 * g[i];
      lsum += l; lsq += l * l; n++;
    }
    const lapVar = lsq / n - (lsum / n) ** 2;
    if (mean < 45) return { ok: false, reason: '사진이 많이 어두워요. 불을 켜고 다시 찍어 볼까요?' };
    if (mean > 238) return { ok: false, reason: '사진이 너무 밝아서 물건이 잘 안 보여요.' };
    if (lapVar < 30) return { ok: false, reason: '사진이 조금 흐려 보여요. 흔들리지 않게 다시 찍어 볼까요?' };
    return { ok: true, reason: '' };
  }

  // ───────────────────────── 분석
  function normalizeItems(list, source) {
    return list.map((it) => ({
      id: uid(), name: it.name, count: it.count || 1, category: it.category || '기타', zone: it.zone || '',
      confidence: it.confidence ?? 1, note: it.note || '', home: '', decision: 'place', source,
      status: (it.confidence ?? 1) < 0.6 ? 'unsure' : 'confirmed',
    }));
  }
  function startAnalysis(dataUrl, isSample) {
    if (config.mode === 'live') {
      analyzePromise = fetch('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image: dataUrl }) })
        .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error || '분석 실패'); return { kind: 'live', ...j }; });
    } else if (isSample) {
      analyzePromise = new Promise((res) => setTimeout(() => res({ kind: 'sample', ...SAMPLE_RESULT }), 700));
    } else {
      // 무료: 브라우저 안에서 물체 인식 (사진은 기기 밖으로 나가지 않음)
      analyzePromise = detectOnDevice(dataUrl)
        .then((items) => ({ kind: 'device', quality: { ok: true }, items, zones: [] }))
        .catch(() => ({ kind: 'manual', quality: { ok: true }, items: [], zones: [], deviceFailed: true }));
    }
    analyzePromise.catch(() => {});
  }

  // ───────────────────────── 기기 안 물체 인식 (MediaPipe, 무료)
  // 처음 한 번 라이브러리(jsDelivr)와 인식 모델(Google 저장소)을 내려받고, 이후 인식은 전부 브라우저 안에서 함.
  const MP_VER = '0.10.14';
  const MP_MODELS = [
    'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite',
    'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite',
  ];
  // COCO 80종 중 '어질러질 수 있는 물건'만 한국어로 옮김. 사람·가구·가전은 무시.
  const COCO_KO = {
    cup: ['컵', '식기'], bottle: ['병', '식기'], 'wine glass': ['유리잔', '식기'], bowl: ['그릇', '식기'],
    fork: ['포크', '식기'], knife: ['칼', '식기'], spoon: ['숟가락', '식기'],
    backpack: ['가방', '가방'], handbag: ['가방', '가방'], suitcase: ['여행 가방', '가방'],
    book: ['책', '책'], 'cell phone': ['휴대폰', '전자기기'], laptop: ['노트북', '전자기기'], remote: ['리모컨', '전자기기'],
    keyboard: ['키보드', '전자기기'], mouse: ['마우스', '전자기기'], 'hair drier': ['드라이기', '전자기기'],
    tie: ['넥타이', '옷'], umbrella: ['우산', '기타'], scissors: ['가위', '기타'], 'teddy bear': ['인형', '기타'],
    vase: ['꽃병', '기타'], clock: ['시계', '기타'], 'sports ball': ['공', '기타'], toothbrush: ['칫솔', '기타'],
    frisbee: ['원반', '기타'], 'tennis racket': ['라켓', '기타'], skateboard: ['스케이트보드', '기타'],
    banana: ['음식', '식기'], apple: ['음식', '식기'], orange: ['음식', '식기'], sandwich: ['음식', '식기'],
    donut: ['음식', '식기'], cake: ['음식', '식기'], pizza: ['음식', '식기'], 'hot dog': ['음식', '식기'],
  };
  let detectorP = null;
  function getDetector() {
    if (detectorP) return detectorP;
    detectorP = (async () => {
      const { ObjectDetector, FilesetResolver } = await import(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VER}/vision_bundle.mjs`);
      const fileset = await FilesetResolver.forVisionTasks(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VER}/wasm`);
      let lastErr;
      for (const model of MP_MODELS) {
        try {
          return await ObjectDetector.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: model, delegate: 'CPU' },
            scoreThreshold: 0.3, maxResults: 40, runningMode: 'IMAGE',
          });
        } catch (e) { lastErr = e; }
      }
      throw lastErr;
    })();
    detectorP.catch(() => { detectorP = null; });
    return detectorP;
  }
  async function detectOnDevice(dataUrl) {
    const [det, img] = await Promise.all([getDetector(), loadImg(dataUrl)]);
    const res = det.detect(img);
    const groups = {};
    for (const d of res.detections || []) {
      const c = d.categories && d.categories[0]; if (!c) continue;
      const ko = COCO_KO[c.categoryName]; if (!ko) continue;
      const g = groups[ko[0]] || (groups[ko[0]] = { name: ko[0], category: ko[1], count: 0, confidence: 0 });
      g.count += 1; g.confidence = Math.max(g.confidence, c.score);
    }
    return Object.values(groups).map((g) => ({
      ...g, zone: '',
      // 인식 점수가 낮으면 '확인 필요'로 (normalizeItems에서 0.6 미만은 unsure)
      confidence: g.confidence >= 0.5 ? Math.max(g.confidence, 0.6) : 0.5,
      note: g.confidence < 0.5 ? '흐릿하게 보여서 확실하지 않아요' : '',
    }));
  }

  // ───────────────────────── 정리 행동 만들기 (규칙 기반)
  // 원칙: 사용자가 '버릴래요'를 고른 물건만 버리기 안내. 제자리는 사용자가 적은 곳만 사용.
  function itemAction(it, small) {
    const np = small && it.count > 1 ? `${it.name} 1개` : it.count > 1 ? `${it.name} ${it.count}개` : it.name;
    const pre = small ? '먼저 ' : '';
    switch (it.decision) {
      case 'toss': return { text: `${pre}버리기로 한 ${eul(np)} 봉투에 담아 주세요`, detail: '담은 봉투는 나갈 때 들고 나가면 돼요.' };
      case 'donate': return { text: `${pre}나누기로 한 ${eul(np)} 상자나 가방 하나에 모아 두세요`, detail: '어디로 보낼지는 나중에 정해도 괜찮아요.' };
      case 'later': return { text: `${pre}${eul(np)} '고민 중' 자리 한곳에 모아 두세요`, detail: '지금 정하지 않아도 돼요. 한곳에 있으면 나중에 보기 쉬워요.' };
    }
    if (it.home) return { text: `${pre}${eul(np)} ${ro(it.home)} 옮겨 주세요`, detail: '' };
    if (it.category === '옷') return { text: `${pre}${eul(np)} 한곳에 모아 주세요`, detail: '입을 옷과 빨 옷, 두 갈래로만 나눠도 충분해요.' };
    if (it.category === '종이') return { text: `${pre}${eul(np)} 한 묶음으로 모아 주세요`, detail: '필요한지 아닌지는 나중에 천천히 봐도 돼요.' };
    if (it.category === '쓰레기로 보이는 것') return { text: `${pre}쓰레기로 보이는 ${eul(np)} 한쪽에 모아 두세요`, detail: '버릴지는 직접 확인하고 정해요.' };
    return { text: `${pre}${eul(np)} 평소 두는 자리로 옮겨 주세요`, detail: '아직 자리가 없다면 한곳에 모아 두기만 해도 좋아요.' };
  }
  function itemStep(it) {
    const main = itemAction(it, false);
    const alt = it.count > 1 ? itemAction(it, true) : { text: `${eun(it.name)} 우선 눈에 띄는 한곳에 모아 두세요`, detail: '자리를 정하는 건 다음에 해도 괜찮아요.' };
    return { id: uid(), kind: 'item', itemId: it.id, ...main, alt, usedAlt: false, status: 'pending' };
  }
  const gStep = (text, detail, alt) => ({ id: uid(), kind: 'general', itemId: null, text, detail, alt: alt || null, usedAlt: false, status: 'pending' });

  function buildPlan(s) {
    const items = s.items.filter((i) => i.status === 'confirmed');
    const budget = STEP_BUDGET[s.minutes];
    const byPri = (a, b) => (CAT_ORDER[a.category] ?? 7) - (CAT_ORDER[b.category] ?? 7) || (s.minutes === 5 ? a.count - b.count : 0);
    let steps = [];
    if (s.goal === 'visible') {
      steps = items.slice().sort(byPri).map(itemStep);
    } else if (s.goal === 'zone') {
      const zone = s.targetZone || '이 구역';
      const zi = items.filter((i) => !s.targetZone || i.zone === s.targetZone).sort(byPri);
      const first = s.minutes === 5
        ? gStep(`${zone}에서 손에 잡히는 물건 3개만 꺼내 옆에 내려놓으세요`, '근처 빈 곳을 임시 자리로 쓰면 돼요.')
        : gStep(`${zone}에 있는 물건을 모두 꺼내 옆에 내려놓으세요`, '근처 빈 곳을 임시 자리로 쓰면 돼요.', { text: `${zone}에서 물건 3개만 먼저 꺼내 보세요`, detail: '조금씩 해도 충분해요.' });
      const last = gStep(`비워 둔 ${zone}에 다시 둘 물건만 골라 놓아 주세요`, '다시 두지 않은 물건은 다음에 정해도 괜찮아요.');
      const mid = zi.map(itemStep).slice(0, Math.max(1, budget - 2));
      steps = [first, ...mid, last];
      s.leftover = zi.slice(mid.length).map((i) => i.name);
      return steps;
    } else {
      const groups = {};
      items.forEach((i) => (groups[i.category] = groups[i.category] || []).push(i));
      Object.keys(groups).sort((a, b) => (CAT_ORDER[a] ?? 7) - (CAT_ORDER[b] ?? 7)).forEach((cat) => {
        const label = CAT_LABEL[cat] || cat;
        const names = groups[cat].map((i) => i.name).join(', ');
        steps.push(gStep(`${label} 종류를 모두 한곳에 모아 주세요`, `사진에서 본 것: ${names}`, { text: `${label} 중 눈앞에 있는 것 하나만 먼저 집어 보세요`, detail: '하나부터 시작해도 괜찮아요.' }));
        if (s.minutes >= 15) steps.push(gStep(`모은 ${label} 중 자주 쓰는 것만 골라 보세요`, '나머지는 그대로 두고, 고르기만 하면 돼요.'));
        if (s.minutes >= 30) steps.push(gStep(`자주 쓰는 ${eul(label)} 원하는 자리에 놓아 주세요`, '이미 있는 수납공간을 먼저 써 보세요.'));
        groups[cat].filter((i) => i.decision === 'toss' || i.decision === 'donate').forEach((i) => steps.push(itemStep(i)));
      });
    }
    s.leftover = [];
    if (steps.length > budget) {
      s.leftover = steps.slice(budget).map((st) => st.text);
      steps = steps.slice(0, budget);
    }
    return steps;
  }

  // ───────────────────────── 세션 헬퍼
  const pending = () => session.steps.filter((s) => s.status === 'pending');
  const doneCount = () => session.steps.filter((s) => s.status === 'done').length;
  const skippedCount = () => session.steps.filter((s) => s.status === 'skipped').length;
  function elapsedMs() { return (session.elapsedMs || 0) + (session.activeSince ? Date.now() - session.activeSince : 0); }
  function flushTime() { if (session && session.activeSince) { session.elapsedMs = elapsedMs(); session.activeSince = Date.now(); saveSession(); } }
  function stopTime() { if (session && session.activeSince) { session.elapsedMs = elapsedMs(); session.activeSince = null; } }

  async function finalize(keepPhotos, reason) {
    stopTime();
    const s = session;
    const rec = {
      id: s.id, date: Date.now(), goal: s.goal, minutes: s.minutes, done: doneCount(), skipped: skippedCount(),
      total: s.steps.length, usedMin: Math.round(elapsedMs() / 60000), finished: reason !== 'abandoned',
      photos: keepPhotos ? { before: s.beforePhotoId, after: s.afterPhotoId || null } : null,
    };
    if (s.steps.length) { history.unshift(rec); saveHistory(); }
    if (!keepPhotos) { for (const id of [s.beforePhotoId, s.afterPhotoId]) if (id) await delPhoto(id).catch(() => {}); }
    session = null; saveSession();
    return rec;
  }

  function newSession() {
    session = { id: uid(), createdAt: Date.now(), status: 'setup', goal: 'visible', minutes: 15, items: [], zones: [], steps: [], elapsedMs: 0, activeSince: null, analysisKind: null };
    pendingPhoto = null; analyzePromise = null; saveSession();
  }

  // ───────────────────────── 라우팅
  function go(name) {
    screen = name; editingId = null;
    clearInterval(tick); tick = null;
    $back.hidden = !['photo', 'goal', 'review'].includes(name);
    render(); window.scrollTo(0, 0);
  }
  $back.addEventListener('click', () => {
    if (screen === 'photo') go('home');
    else if (screen === 'goal') go('photo');
    else if (screen === 'review') go('goal');
  });

  function resume() {
    if (!session) return go('home');
    if (session.status === 'setup') return go(session.beforePhotoId ? 'goal' : 'photo');
    if (session.status === 'review') return go('review');
    if (session.status === 'finishing') return go('finish');
    return go('guide');
  }

  // ───────────────────────── 화면 렌더
  function render() {
    const fn = { home: vHome, photo: vPhoto, goal: vGoal, analyzing: vAnalyzing, review: vReview, guide: vGuide, finish: vFinish }[screen];
    $app.innerHTML = `<section class="screen">${fn()}</section>`;
    hydratePhotos();
    if (screen === 'guide') startTick();
  }
  async function hydratePhotos() {
    for (const img of $app.querySelectorAll('img[data-photo]')) {
      const d = await getPhoto(img.dataset.photo).catch(() => null);
      if (d) img.src = d; else img.replaceWith(Object.assign(document.createElement('p'), { className: 'muted small', textContent: '사진을 찾을 수 없어요.' }));
    }
  }

  function vHome() {
    const resumable = session && session.status !== 'setup' ? session : null;
    const setupLeft = session && session.status === 'setup';
    let resumeCard = '';
    if (resumable) {
      const total = resumable.steps.length;
      const info = resumable.status === 'review' ? '사진 확인까지 했어요' : resumable.status === 'finishing' ? '마무리만 남았어요' : `${total}개 중 ${doneCount()}개 했어요`;
      resumeCard = `
      <div class="card soft">
        <h3>멈춘 정리가 있어요</h3>
        <p class="small muted">${esc(GOALS[resumable.goal].t)} · ${info}</p>
        <p class="small muted">멈춘 곳부터 그대로 이어서 할 수 있어요.</p>
        <div style="height:12px"></div>
        <button class="btn btn-primary" data-act="resume">이어서 하기</button>
      </div>`;
    } else if (setupLeft) {
      resumeCard = `<div class="card soft"><h3>준비하다 멈춘 정리가 있어요</h3><div style="height:12px"></div><button class="btn btn-primary" data-act="resume">이어서 하기</button></div>`;
    }
    const hist = history.slice(0, 3).map((r) => `
      <div class="row"><span>${fmtDate(r.date)} · ${esc(GOALS[r.goal]?.t || '')}</span><span class="muted">${r.done}개 · ${Math.max(r.usedMin, r.done ? 1 : 0)}분</span></div>`).join('');
    return `
      <h1>어디서부터 할지 몰라도<br>괜찮아요</h1>
      <p class="muted">정리할 곳을 사진으로 보여 주세요. 지금 할 수 있는 일을 하나씩 알려 드릴게요. 5분만 해도 충분해요.</p>
      ${resumeCard}
      <div class="spacer"></div>
      <button class="btn ${session ? 'btn-secondary' : 'btn-primary'}" data-act="start">${session ? '새로 정리 시작하기' : '정리 시작하기'}</button>
      ${history.length ? `<h3 style="margin-top:8px">지난 정리</h3><div class="history">${hist}</div><button class="link-btn" data-act="clear-history">기록과 저장한 사진 모두 지우기</button>` : ''}
    `;
  }

  function privacyNotice() {
    if (config.mode === 'live') return `
      <div class="notice"><strong>사진은 이렇게 다뤄요</strong><ul>
        <li>분석할 때 사진 1장(긴 쪽 1280px로 줄인 것)이 이 앱의 서버를 거쳐 Anthropic의 Claude API로 전송돼요.</li>
        <li>앱 서버는 사진을 파일로 저장하지 않아요. Anthropic 쪽 처리와 보관은 Anthropic의 API 데이터 정책을 따라요.</li>
        <li>이어서 하기를 위해 사진은 이 기기의 브라우저에 보관돼요. 마무리할 때 저장하지 않기로 하면 지워져요.</li>
      </ul></div>`;
    return `
      <div class="notice"><strong>사진은 이 기기 안에서만 살펴봐요</strong><ul>
        <li>물건 인식은 이 브라우저 안에서 해요. 사진은 어디로도 전송되지 않아요.</li>
        <li>처음 한 번 인식 프로그램과 모델(몇 MB)을 jsDelivr와 Google 저장소에서 내려받아요. 이때도 사진은 보내지 않아요.</li>
        <li>컵, 가방, 책, 병처럼 흔한 물건만 알아봐요. 옷이나 종이는 직접 추가해 주세요.</li>
        <li>샘플 사진을 고르면 미리 준비한 예시 결과가 나와요.</li>
        <li>이어서 하기를 위해 사진은 이 기기의 브라우저에 보관돼요. 마무리할 때 저장하지 않기로 하면 지워져요.</li>
      </ul></div>`;
  }

  function vPhoto() {
    if (pendingPhoto) {
      const q = pendingPhoto.quality;
      return `
        <span class="step-label">1 / 3 · 사진</span>
        <h2>이 사진으로 할까요?</h2>
        <img class="photo" src="${pendingPhoto.dataUrl}" alt="고른 사진">
        ${pendingPhoto.isSample ? `<div class="banner coral">샘플 사진이에요. ${config.mode === 'live' ? '실제로 분석해요.' : '미리 준비한 예시 결과가 나와요.'}</div>` : ''}
        ${q.ok ? `<div class="banner sage">한 구역이 잘 보여요.</div>` : `<div class="banner coral">${esc(q.reason)}</div>`}
        <div class="spacer"></div>
        <div class="btn-stack">
          <button class="btn btn-primary" data-act="photo-ok">${q.ok ? '이 사진으로 할게요' : '그래도 이 사진으로 할게요'}</button>
          <button class="btn btn-secondary" data-act="photo-retake">다시 고르기</button>
        </div>`;
    }
    return `
      <span class="step-label">1 / 3 · 사진</span>
      <h2>정리할 곳을 한 장 찍어 주세요</h2>
      <ul class="tips">
        <li>책상 위, 의자 하나처럼 <b>한 구역만</b> 담아 주세요.</li>
        <li>조금 떨어져서 구역 전체가 보이게 찍어요.</li>
        <li>밝은 곳에서 흔들리지 않게 찍으면 더 정확해요.</li>
      </ul>
      ${privacyNotice()}
      <div class="spacer"></div>
      <div class="btn-stack">
        <label class="btn btn-primary">카메라로 찍기<input class="visually-hidden" type="file" accept="image/*" capture="environment" data-file></label>
        <label class="btn btn-secondary">앨범에서 고르기<input class="visually-hidden" type="file" accept="image/*" data-file></label>
        <button class="btn btn-ghost" data-act="sample">샘플 사진으로 해 보기</button>
      </div>`;
  }

  function vGoal() {
    const g = session.goal, m = session.minutes;
    return `
      <span class="step-label">2 / 3 · 목표와 시간</span>
      <h2>오늘은 어떻게 해 볼까요?</h2>
      <div class="choice" role="radiogroup" aria-label="목표">
        ${Object.entries(GOALS).map(([k, v]) => `
          <label><input type="radio" name="goal" value="${k}" ${g === k ? 'checked' : ''}><span><span class="t">${v.t}</span><br><span class="d">${v.d}</span></span></label>`).join('')}
      </div>
      <h3>얼마나 해 볼까요?</h3>
      <div class="seg" role="radiogroup" aria-label="시간">
        ${MINUTES.map((x) => `<label><input type="radio" name="min" value="${x}" ${m === x ? 'checked' : ''}>${x}분<span class="d">행동 ${STEP_BUDGET[x]}개쯤</span></label>`).join('')}
      </div>
      <p class="small muted">시간이 짧으면 금방 끝나는 행동부터 적게 알려 드려요.</p>
      <div class="spacer"></div>
      <button class="btn btn-primary" data-act="goal-next">다음</button>`;
  }

  function vAnalyzing() {
    return `
      <div class="loader" aria-hidden="true"></div>
      <p class="center"><b>${session && session.isSample && config.mode !== 'live' ? '예시 결과를 준비하고 있어요' : '사진 속 물건을 살펴보고 있어요'}</b></p>
      <p class="center small muted">${config.mode === 'live' ? '잠시만 기다려 주세요.' : '처음에는 인식 모델을 내려받느라 조금 더 걸려요.'}</p>`;
  }

  function vReview() {
    const s = session;
    const kindBanner = {
      live: `<div class="banner sage">사진에서 보이는 물건이에요. 틀린 게 있으면 고쳐 주세요.</div>`,
      sample: `<div class="banner coral">샘플 사진의 예시 결과예요. 실제 분석 결과가 아니에요.</div>`,
      device: s.items.length
        ? `<div class="banner sage">이 기기 안에서 사진을 살펴봤어요. 컵·가방·책 같은 물건만 알아볼 수 있어서, 옷이나 종이 등 빠진 건 아래에서 추가해 주세요.</div>`
        : `<div class="banner coral">이 기기 안에서 살펴봤는데 알아볼 수 있는 물건을 찾지 못했어요. 보이는 물건을 아래에서 추가해 주세요.</div>`,
      manual: `<div class="banner coral">${s.deviceFailed ? '인식 모델을 불러오지 못했어요. 인터넷 연결을 확인해 주세요.' : '사진을 분석하지 않았어요.'} 사진에 보이는 물건을 아래에서 직접 추가해 주세요.</div>`,
      error: `<div class="banner coral">${esc(s.analysisError || '분석하지 못했어요.')} 보이는 물건을 직접 추가해도 괜찮아요.</div>`,
    }[s.analysisKind] || '';
    const q = s.quality && s.quality.ok === false
      ? `<div class="banner coral"><span>${esc(s.quality.reason || '사진이 잘 안 보여요.')}</span><button class="btn btn-secondary" data-act="retake">다시 찍기</button></div>` : '';
    const zones = [...new Set([...(s.zones || []), ...s.items.map((i) => i.zone).filter(Boolean)])];
    const zonePick = s.goal === 'zone' ? `
      <h3>어느 구역을 비워 볼까요?</h3>
      ${zones.length ? `<div class="chips">${zones.map((z) => `<button class="chip ${s.targetZone === z ? 'on' : ''}" data-act="zone" data-v="${esc(z)}">${esc(z)}</button>`).join('')}</div>` : `<input type="text" placeholder="예: 책상 위" value="${esc(s.targetZone || '')}" data-zone-input>`}` : '';
    const unsureN = s.items.filter((i) => i.status === 'unsure').length;
    const activeN = s.items.filter((i) => i.status === 'confirmed').length;
    return `
      <span class="step-label">3 / 3 · 사진 속 물건 확인</span>
      <img class="photo small" data-photo="${s.beforePhotoId}" alt="정리 전 사진">
      ${kindBanner}${q}
      ${zonePick}
      <h3>보이는 물건 ${s.items.length ? `<span class="muted small">· 버릴지, 둘지는 직접 정해요</span>` : ''}</h3>
      <div class="items">${s.items.map(vItem).join('') || '<p class="muted small">아직 물건이 없어요.</p>'}</div>
      <div class="card">
        <h3>빠진 물건 추가하기</h3>
        <div style="height:8px"></div>
        <div class="chips">${QUICK_ITEMS.map((n) => `<button class="chip" data-act="quick-add" data-v="${n}">+ ${n}</button>`).join('')}</div>
        <div style="height:10px"></div>
        <div class="add-row"><input type="text" placeholder="직접 적기 (예: 우산)" data-add-input maxlength="20"><button class="btn btn-secondary" data-act="add">추가</button></div>
      </div>
      ${unsureN ? `<p class="small muted">'확인 필요' 물건 ${unsureN}개는 맞다고 눌러야 안내에 들어가요.</p>` : ''}
      <button class="btn btn-primary" data-act="review-done" ${activeN && (s.goal !== 'zone' || s.targetZone) ? '' : 'disabled'}>이대로 정리 시작하기</button>
      ${s.goal === 'zone' && !s.targetZone ? '<p class="small muted center">비울 구역을 먼저 골라 주세요.</p>' : ''}`;
  }

  function vItem(it) {
    const meta = [it.count > 1 ? `${it.count}개` : '', it.zone, it.home ? `→ ${it.home}` : '', it.decision !== 'place' ? DECISIONS[it.decision] : ''].filter(Boolean).join(' · ');
    const editing = editingId === it.id;
    let actions;
    if (it.status === 'unsure') actions = `<button class="chip on" data-act="item-yes" data-id="${it.id}">있어요</button><button class="chip" data-act="item-no" data-id="${it.id}">없어요</button>`;
    else if (it.status === 'excluded') actions = `<button class="chip" data-act="item-restore" data-id="${it.id}">되살리기</button>`;
    else actions = `<button class="chip" data-act="item-edit" data-id="${it.id}">${editing ? '닫기' : '수정'}</button><button class="chip" data-act="item-no" data-id="${it.id}">빼기</button>`;
    return `
      <div class="item ${it.status}">
        <div class="item-head">
          <div><div class="name">${esc(it.name)} ${it.status === 'unsure' ? '<span class="badge">확인 필요</span>' : ''}</div>
          ${meta ? `<div class="meta">${esc(meta)}</div>` : ''}</div>
          <div class="item-actions">${actions}</div>
        </div>
        ${it.status === 'unsure' && it.note ? `<p class="small muted" style="margin-top:6px">${esc(it.note)}. 사진에 정말 있나요?</p>` : ''}
        ${editing ? `
        <div class="edit">
          <label>이름<input type="text" value="${esc(it.name)}" data-f="name" data-id="${it.id}" maxlength="20"></label>
          <label>개수<input type="number" min="1" max="99" value="${it.count}" data-f="count" data-id="${it.id}"></label>
          <label>둘 곳 (적지 않아도 돼요)<input type="text" placeholder="예: 주방, 옷장" value="${esc(it.home)}" data-f="home" data-id="${it.id}" maxlength="20"></label>
          <div><div class="small muted" style="margin-bottom:6px">어떻게 할까요?</div>
            <div class="chips">${Object.entries(DECISIONS).map(([k, v]) => `<button class="chip ${it.decision === k ? 'on' : ''}" data-act="decide" data-id="${it.id}" data-v="${k}">${v}</button>`).join('')}</div></div>
        </div>` : ''}
      </div>`;
  }

  function vGuide() {
    const s = session;
    const p = pending();
    if (!p.length) { setTimeout(() => toFinish(), 0); return ''; }
    const cur = p[0], next = p[1];
    const total = s.steps.length, done = doneCount();
    const handled = total - p.length;
    const min = Math.floor(elapsedMs() / 60000);
    const over = elapsedMs() >= s.minutes * 60000;
    return `
      <div style="display:flex;justify-content:space-between;align-items:baseline">
        <span class="step-label">${handled + 1}번째 행동 · ${total}개 중 ${done}개 완료</span>
        <span class="small muted timer" data-timer>${min}분 / ${s.minutes}분</span>
      </div>
      <div class="progress" aria-hidden="true"><i style="width:${(handled / total) * 100}%"></i></div>
      ${over ? `<div class="banner sage"><span>정한 시간이 됐어요. 여기서 마무리해도 좋아요.</span><button class="btn btn-primary" data-act="finish-now">마무리</button></div>` : ''}
      <div class="action-card">
        <span class="step-label">지금 할 일</span>
        <div class="action-text">${esc(cur.text)}</div>
        ${cur.detail ? `<p class="action-detail">${esc(cur.detail)}</p>` : ''}
      </div>
      <button class="btn btn-primary" data-act="done">완료했어요</button>
      <div class="btn-row">
        <button class="btn btn-secondary" data-act="skip">건너뛰기</button>
        <button class="btn btn-secondary" data-act="alt">다른 제안 받기</button>
      </div>
      <button class="btn btn-ghost" data-act="pause">잠깐 멈추기</button>
      ${next ? `<p class="next-peek">다음: ${esc(next.text)}</p>` : `<p class="next-peek">이게 마지막 행동이에요.</p>`}
      <div class="spacer"></div>
      <p class="tiny muted center">멈추거나 앱을 닫아도 여기까지 저장돼요. 홈에서 이어서 할 수 있어요.</p>
      <button class="link-btn" data-act="wrong">이 제안이 맞지 않아요</button>`;
  }

  function vFinish() {
    const s = session;
    const done = doneCount();
    const usedMin = Math.round(elapsedMs() / 60000);
    const left = [...s.steps.filter((x) => x.status !== 'done').map((x) => x.text), ...(s.leftover || [])];
    return `
      <h1>오늘은 여기까지<br>정리했어요</h1>
      <p class="muted">${done ? '해낸 만큼 공간이 가벼워졌어요.' : '사진을 찍고 들여다본 것도 시작이에요.'} 남은 건 다음에 이어서 하면 돼요.</p>
      <div class="stats">
        <div class="stat"><b>${done}</b><span class="small muted">완료한 행동</span></div>
        <div class="stat"><b>${usedMin < 1 ? '1분 미만' : usedMin + '분'}</b><span class="small muted">정리한 시간</span></div>
      </div>
      <h3>시작 전과 지금</h3>
      ${s.afterPhotoId ? `
        <div class="compare" style="--pos:50%">
          <img data-photo="${s.beforePhotoId}" alt="정리 전">
          <img class="after" data-photo="${s.afterPhotoId}" alt="정리 후">
          <div class="handle"></div>
          <span class="lbl" style="left:10px">전</span><span class="lbl" style="right:10px">후</span>
          <input type="range" min="0" max="100" value="50" aria-label="전후 비교 위치" data-compare>
        </div>
        <button class="link-btn" data-act="after-redo">지금 사진 다시 찍기</button>` : `
        <img class="photo small" data-photo="${s.beforePhotoId}" alt="정리 전">
        <div class="btn-row">
          <label class="btn btn-secondary">지금 모습 찍기<input class="visually-hidden" type="file" accept="image/*" capture="environment" data-after></label>
          <label class="btn btn-secondary">앨범에서<input class="visually-hidden" type="file" accept="image/*" data-after></label>
        </div>
        <p class="tiny muted">찍지 않아도 괜찮아요. 이 사진은 분석하지 않고 비교용으로만 이 기기에 보여 줘요.</p>`}
      <label class="check card"><input type="checkbox" data-keep ${s.keepPhotos ? 'checked' : ''}>
        <span>시작 전·후 사진을 이 기기에 저장하기<br><span class="small muted">저장하지 않으면 정리 기록(행동 수, 시간)만 남고 사진은 지워져요.</span></span></label>
      ${left.length ? `<details class="card"><summary><b>다음에 해 볼 수 있는 것 ${left.length}개</b></summary><ul class="tips" style="margin-top:8px">${left.slice(0, 8).map((t) => `<li>${esc(t)}</li>`).join('')}</ul></details>` : ''}
      <div class="btn-stack">
        <button class="btn btn-primary" data-act="again">같은 공간 다시 정리하기</button>
        <button class="btn btn-secondary" data-act="home">기록 저장하고 홈으로</button>
      </div>`;
  }

  // ───────────────────────── 동작
  function toFinish() { stopTime(); session.status = 'finishing'; saveSession(); go('finish'); }

  function startTick() {
    clearInterval(tick);
    if (!session.activeSince) { session.activeSince = Date.now(); session.status = 'active'; saveSession(); }
    tick = setInterval(() => {
      flushTime();
      const el = $app.querySelector('[data-timer]');
      if (el) el.textContent = `${Math.floor(elapsedMs() / 60000)}분 / ${session.minutes}분`;
      if (elapsedMs() >= session.minutes * 60000 && !$app.querySelector('[data-act="finish-now"]')) render();
    }, 15000);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden && screen === 'guide') flushTime(); });

  async function handleFile(file, forAfter) {
    if (!file) return;
    try {
      const url = URL.createObjectURL(file);
      const { dataUrl, w, h, canvas } = await toJpeg(url);
      URL.revokeObjectURL(url);
      if (forAfter) {
        const id = 'p_' + uid();
        await putPhoto(id, dataUrl);
        if (session.afterPhotoId) await delPhoto(session.afterPhotoId).catch(() => {});
        session.afterPhotoId = id; saveSession(); render();
        return;
      }
      pendingPhoto = { dataUrl, isSample: false, quality: checkQuality(canvas, w, h) };
      render();
    } catch {
      toast('사진을 열지 못했어요. 다른 사진으로 해 볼까요?');
    }
  }

  function findItem(id) { return session.items.find((i) => i.id === id); }
  function refreshItemSteps(it) {
    session.steps.forEach((st) => {
      if (st.itemId === it.id && st.status === 'pending') { const ns = itemStep(it); st.text = ns.text; st.detail = ns.detail; st.alt = ns.alt; st.usedAlt = false; }
    });
  }

  function openSheet(html) { $sheet.innerHTML = `<div class="sheet">${html}</div>`; $sheet.hidden = false; }
  function closeSheet() { $sheet.hidden = true; $sheet.innerHTML = ''; }
  $sheet.addEventListener('click', (e) => {
    if (e.target === $sheet) return closeSheet();
    const b = e.target.closest('[data-sheet]'); if (!b) return;
    const cur = pending()[0]; const it = cur && cur.itemId ? findItem(cur.itemId) : null;
    const a = b.dataset.sheet;
    if (a === 'cancel') return closeSheet();
    if (a === 'not-there' || a === 'keep') {
      it.status = 'excluded';
      session.steps = session.steps.filter((st) => !(st.itemId === it.id && st.status === 'pending'));
      toast(a === 'keep' ? `${eun(it.name)} 그대로 둘게요.` : `${eul(it.name)} 목록에서 뺐어요.`);
    } else if (a === 'drop-step') {
      session.steps = session.steps.filter((st) => st.id !== cur.id); toast('이 행동은 뺐어요.');
    } else if (a === 'home-form' || a === 'name-form') {
      const field = a === 'home-form' ? 'home' : 'name';
      return openSheet(`
        <h3>${field === 'home' ? `${eul(it.name)} 어디에 둘까요?` : '물건 이름을 알려 주세요'}</h3>
        <input type="text" maxlength="20" placeholder="${field === 'home' ? '예: 주방' : '예: 텀블러'}" value="${esc(field === 'home' ? it.home : it.name)}" data-sheet-input>
        <button class="btn btn-primary" data-sheet="save-${field}">바꾸기</button>
        <button class="btn btn-ghost" data-sheet="cancel">취소</button>`);
    } else if (a === 'save-home' || a === 'save-name') {
      const v = $sheet.querySelector('[data-sheet-input]').value.trim();
      if (!v) return toast('한 글자 이상 적어 주세요.');
      if (a === 'save-home') { it.home = v; it.decision = 'place'; } else it.name = v;
      refreshItemSteps(it); toast('알려 주신 대로 바꿨어요.');
    }
    saveSession(); closeSheet(); render();
  });

  $app.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.matches('[data-file]')) return handleFile(t.files[0], false);
    if (t.matches('[data-after]')) return handleFile(t.files[0], true);
    if (t.name === 'goal') { session.goal = t.value; saveSession(); }
    if (t.name === 'min') { session.minutes = Number(t.value); saveSession(); }
    if (t.matches('[data-keep]')) { session.keepPhotos = t.checked; saveSession(); }
    if (t.matches('[data-zone-input]')) { session.targetZone = t.value.trim(); saveSession(); render(); }
    if (t.matches('[data-f]')) {
      const it = findItem(t.dataset.id); const f = t.dataset.f;
      if (f === 'count') it.count = Math.max(1, Math.min(99, parseInt(t.value, 10) || 1));
      else if (f === 'name') { if (t.value.trim()) it.name = t.value.trim(); }
      else it[f] = t.value.trim();
      saveSession(); render();
    }
  });
  $app.addEventListener('input', (e) => {
    if (e.target.matches('[data-compare]')) e.target.closest('.compare').style.setProperty('--pos', e.target.value + '%');
  });
  $app.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('[data-add-input]')) { e.preventDefault(); $app.querySelector('[data-act="add"]').click(); }
  });

  function addItem(name) {
    name = name.trim(); if (!name) return;
    const ex = session.items.find((i) => i.name === name && i.status !== 'excluded');
    if (ex) { ex.count += 1; toast(`${name} 개수를 늘렸어요.`); }
    else session.items.push({ id: uid(), name, count: 1, category: guessCategory(name), zone: session.targetZone || '', confidence: 1, note: '', home: '', decision: 'place', source: 'user', status: 'confirmed' });
    saveSession(); render();
  }
  function guessCategory(n) {
    if (/컵|그릇|접시|텀블러|병/.test(n)) return '식기';
    if (/옷|양말|바지|셔츠|티|외투|수건/.test(n)) return '옷';
    if (/종이|서류|영수증|우편|메모|전단/.test(n)) return '종이';
    if (/가방|백팩/.test(n)) return '가방';
    if (/책|노트|잡지/.test(n)) return '책';
    if (/선|충전|이어폰|리모컨/.test(n)) return '전자기기';
    if (/화장|로션|립/.test(n)) return '화장품';
    return '기타';
  }

  $app.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const a = b.dataset.act;
    const it = b.dataset.id ? findItem(b.dataset.id) : null;
    switch (a) {
      case 'start':
        if (session) {
          if (!confirm('멈춘 정리가 있어요. 새로 시작하면 멈춘 정리는 기록으로 옮기고 사진은 지워요. 새로 시작할까요?')) return;
          await finalize(false, 'abandoned');
        }
        newSession(); return go('photo');
      case 'resume': return resume();
      case 'clear-history':
        if (!confirm('지난 정리 기록과 저장한 사진을 모두 지울까요? 되돌릴 수 없어요.')) return;
        for (const r of history) if (r.photos) for (const id of Object.values(r.photos)) if (id) await delPhoto(id).catch(() => {});
        history = []; saveHistory(); return render();
      case 'sample': {
        const { dataUrl } = await toJpeg('sample-room.svg');
        pendingPhoto = { dataUrl, isSample: true, quality: { ok: true } };
        return render();
      }
      case 'photo-retake': pendingPhoto = null; return render();
      case 'retake': {
        if (session.beforePhotoId) await delPhoto(session.beforePhotoId).catch(() => {});
        session.beforePhotoId = null; session.items = []; session.status = 'setup'; pendingPhoto = null; saveSession(); return go('photo');
      }
      case 'photo-ok': {
        if (session.beforePhotoId) await delPhoto(session.beforePhotoId).catch(() => {});
        const id = 'p_' + uid();
        await putPhoto(id, pendingPhoto.dataUrl);
        session.beforePhotoId = id; session.isSample = pendingPhoto.isSample; session.localQuality = pendingPhoto.quality;
        startAnalysis(pendingPhoto.dataUrl, pendingPhoto.isSample);
        pendingPhoto = null; saveSession();
        return go('goal');
      }
      case 'goal-next': {
        go('analyzing');
        if (!analyzePromise) startAnalysis(await getPhoto(session.beforePhotoId), session.isSample);
        try {
          const r = await analyzePromise;
          session.analysisKind = r.kind; session.deviceFailed = !!r.deviceFailed;
          session.items = normalizeItems(r.items || [], r.kind);
          session.zones = r.zones || [];
          session.quality = r.kind === 'live' ? r.quality : session.localQuality;
        } catch (err) {
          session.analysisKind = 'error'; session.analysisError = err.message; session.items = []; session.zones = [];
        }
        analyzePromise = null;
        session.targetZone = session.goal === 'zone' ? (session.zones[0] || '') : '';
        session.status = 'review'; saveSession();
        return go('review');
      }
      case 'zone': session.targetZone = b.dataset.v; saveSession(); return render();
      case 'item-yes': it.status = 'confirmed'; saveSession(); return render();
      case 'item-no': it.status = 'excluded'; if (editingId === it.id) editingId = null; saveSession(); return render();
      case 'item-restore': it.status = 'confirmed'; saveSession(); return render();
      case 'item-edit': editingId = editingId === it.id ? null : it.id; return render();
      case 'decide': it.decision = b.dataset.v; saveSession(); return render();
      case 'quick-add': return addItem(b.dataset.v);
      case 'add': { const inp = $app.querySelector('[data-add-input]'); addItem(inp.value); return; }
      case 'review-done':
        session.steps = buildPlan(session);
        if (!session.steps.length) return toast('안내할 물건이 없어요. 물건을 하나 이상 확인해 주세요.');
        session.status = 'active'; session.elapsedMs = 0; session.activeSince = null; saveSession();
        return go('guide');
      case 'done': {
        const cur = pending()[0]; cur.status = 'done';
        const ci = cur.itemId && findItem(cur.itemId);
        if (cur.usedAlt && ci && ci.count > 1 && cur.text.startsWith('먼저')) {
          // 작게 나눈 행동을 끝냈다면, 남은 개수만큼 다음 행동을 하나 더 준비
          const rest = itemStep({ ...ci, count: ci.count - 1 });
          rest.itemId = ci.id; rest.alt = null;
          session.steps.splice(session.steps.indexOf(cur) + 1, 0, rest);
        }
        saveSession(); if (!pending().length) return toFinish(); return render(); }
      case 'skip': { const cur = pending()[0]; cur.status = 'skipped'; saveSession(); if (!pending().length) return toFinish(); toast('괜찮아요. 다음 행동으로 갈게요.'); return render(); }
      case 'alt': {
        const p = pending(); const cur = p[0];
        if (cur.alt && !cur.usedAlt) {
          const { text, detail } = cur.alt; cur.alt = { text: cur.text, detail: cur.detail }; cur.text = text; cur.detail = detail; cur.usedAlt = true;
          toast('조금 더 가벼운 행동으로 바꿨어요.');
        } else if (p.length > 1) {
          const i = session.steps.indexOf(cur), j = session.steps.indexOf(p[1]);
          session.steps.splice(i, 1); session.steps.splice(j, 0, cur);
          toast('다른 행동을 먼저 해 볼게요.');
        } else return toast('지금은 다른 제안이 없어요. 건너뛰어도 괜찮아요.');
        saveSession(); return render();
      }
      case 'pause': stopTime(); session.status = 'paused'; saveSession(); toast('여기까지 저장했어요. 언제든 이어서 하세요.'); return go('home');
      case 'finish-now': return toFinish();
      case 'wrong': {
        const cur = pending()[0]; const ci = cur.itemId ? findItem(cur.itemId) : null;
        if (ci) return openSheet(`
          <h3>어떤 점이 맞지 않나요?</h3>
          <button class="btn btn-secondary" data-sheet="not-there">사진에 ${eun(ci.name)} 없어요</button>
          <button class="btn btn-secondary" data-sheet="name-form">물건 이름이 달라요</button>
          <button class="btn btn-secondary" data-sheet="home-form">둘 곳이 달라요</button>
          <button class="btn btn-secondary" data-sheet="keep">이 물건은 그대로 둘래요</button>
          <button class="btn btn-ghost" data-sheet="cancel">취소</button>`);
        return openSheet(`
          <h3>어떤 점이 맞지 않나요?</h3>
          <button class="btn btn-secondary" data-sheet="drop-step">이 행동은 빼 주세요</button>
          <button class="btn btn-ghost" data-sheet="cancel">취소</button>`);
      }
      case 'after-redo': if (session.afterPhotoId) await delPhoto(session.afterPhotoId).catch(() => {}); session.afterPhotoId = null; saveSession(); return render();
      case 'home': { await finalize(!!session.keepPhotos); toast('정리 기록을 저장했어요.'); return go('home'); }
      case 'again': {
        const keep = !!session.keepPhotos; const reuse = session.afterPhotoId || session.beforePhotoId;
        const prev = { goal: session.goal, minutes: session.minutes };
        await finalize(keep);
        newSession(); Object.assign(session, prev);
        if (keep && reuse) {
          // 저장한 사진을 새 세션의 '정리 전' 사진으로 다시 사용 (복사본)
          const id = 'p_' + uid(); await putPhoto(id, await getPhoto(reuse));
          session.beforePhotoId = id; saveSession();
          const d = await getPhoto(id);
          startAnalysis(d, false);
          toast('지금 사진으로 다시 시작할게요.');
          return go('goal');
        }
        return go('photo');
      }
    }
  });

  // ───────────────────────── 시작
  async function boot() {
    try { config = await (await fetch('/api/config')).json(); } catch { config = { mode: 'demo' }; }
    $badge.hidden = false;
    $badge.className = 'mode-badge ' + config.mode;
    $badge.textContent = config.mode === 'live' ? 'AI 분석' : '기기 안 분석';
    if (session && session.activeSince) { session.activeSince = null; saveSession(); } // 닫혀 있던 시간은 빼기
    go('home');
  }
  boot();
})();
