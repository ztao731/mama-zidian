'use strict';

/* ================= 基础设置 ================= */
const ROUND_SIZE = 12;
const UNIT_SIZE = 10;
const STORE_KEY = 'hanzi_game_v1';

let LEVEL_META = null;
let LEVEL_COUNT = 0;

let progress = loadProgress();
let levelCache = {};
let current = null;
let deferredInstallPrompt = null;

/* ================= 工具 ================= */
function $(sel, root) { return (root || document).querySelector(sel); }
function $all(sel, root) { return Array.from((root || document).querySelectorAll(sel)); }

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* ================= 进度 ================= */
function loadProgress() {
  try {
    const p = JSON.parse(localStorage.getItem(STORE_KEY));
    if (p && p.stars) return p;
  } catch (e) {}
  return { stars: {} };
}
function saveProgress() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(progress)); } catch (e) {}
}

/* ================= 音频 ================= */
/* 全站共用一个 audio 元素：在用户手势里 play 过一次之后，后续换 src 再 play 都不会被拦 */
let audioEl = null;
let audioUnlocked = false;
let seqToken = 0;
const SILENT_WAV = 'data:audio/wav;base64,UklGRrQBAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YZABAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA';

function getAudioEl() {
  if (!audioEl) {
    audioEl = new Audio();
    audioEl.preload = 'auto';
  }
  return audioEl;
}

/* 移动端浏览器（尤其 Safari）要求“用户手势内 play()”才允许出声：
   在用户点击时同步 play 一下静音音频，激活同一个 audio 元素 */
function unlockAudio() {
  if (audioUnlocked) return;
  const el = getAudioEl();
  try {
    el.onended = null; el.onerror = null;
    el.src = SILENT_WAV;
    const p = el.play();
    if (p && p.then) p.then(() => { audioUnlocked = true; }).catch(() => {});
    else audioUnlocked = true;
  } catch (e) {}
}
document.addEventListener('pointerdown', unlockAudio, { passive: true });
document.addEventListener('touchstart', unlockAudio, { passive: true });

function stopAudio() {
  seqToken++;
  if (audioEl) {
    try { audioEl.onended = null; audioEl.onerror = null; audioEl.pause(); } catch (e) {}
  }
}

/* 依次播放若干音频路径（如：题干 → 选项1 → 选项2 …）
   onItem(idx): 当前播到第 idx 个（-1 表示播放结束）
   onBlocked(): 浏览器拦截了自动播放时回调 */
function playSequence(paths, onItem, onBlocked) {
  stopAudio();
  const my = seqToken;
  const el = getAudioEl();
  let i = 0;
  const next = () => {
    if (my !== seqToken) return;
    if (i >= paths.length) {
      if (onItem) { try { onItem(-1); } catch (e) {} }
      return;
    }
    const idx = i++;
    el.onended = next;
    el.onerror = () => next();
    el.src = './' + paths[idx];
    if (onItem) { try { onItem(idx); } catch (e) {} }
    let p;
    try { p = el.play(); } catch (e) { next(); return; }
    if (p && p.then) {
      p.catch(err => {
        if (my !== seqToken) return;
        if (err && err.name === 'NotAllowedError') {
          if (onBlocked) { try { onBlocked(); } catch (e) {} }
        } else {
          next();
        }
      });
    }
  };
  next();
}

/* 后台预取本轮剩余题目 + 其选项的语音（被 Service Worker 缓存） */
function prefetchRoundAudio() {
  if (!current) return;
  const qs = current.questions;
  const urls = [];
  for (let i = 1; i < qs.length; i++) {
    urls.push(qs[i].audio);
    (qs[i].optionAudio || []).forEach(u => urls.push(u));
  }
  let k = 0;
  const step = () => {
    if (!current || current.questions !== qs || k >= urls.length) return;
    const url = url0(urls[k++]);
    fetch(url).catch(() => {}).then(() => setTimeout(step, 120));
  };
  const url0 = u => './' + u;
  setTimeout(step, 700);
}

/* ================= 数据加载 ================= */
async function loadMeta() {
  if (LEVEL_META) return LEVEL_META;
  const r = await fetch('./data/meta.json');
  if (!r.ok) throw new Error('meta fail');
  const d = await r.json();
  LEVEL_META = d.levels || d;
  LEVEL_COUNT = LEVEL_META.length;
  return LEVEL_META;
}

async function loadLevel(n) {
  if (levelCache[n]) return levelCache[n];
  const r = await fetch('./data/level' + n + '.json');
  if (!r.ok) throw new Error('load fail ' + n);
  const d = await r.json();
  levelCache[n] = d;
  return d;
}

/* 每轮抽 12 题：每个字至少一题，多义字优先出"看句选义" */
function pickQuestions(level) {
  const pool = level.pool;
  const chosen = [];
  const used = new Set();
  const byChar = {};
  pool.forEach(q => { (byChar[q.char] = byChar[q.char] || []).push(q); });
  const pick = arr => arr[Math.floor(Math.random() * arr.length)];

  level.chars.forEach(ch => {
    const cands = (byChar[ch] || []).filter(q => !used.has(q.id));
    if (!cands.length) return;
    const meanings = cands.filter(q => q.type === 'meaning');
    let q;
    if (meanings.length && Math.random() < 0.65) q = pick(meanings);
    else q = pick(cands);
    used.add(q.id);
    chosen.push(q);
  });

  const rest = shuffle(pool.filter(q => !used.has(q.id)));
  while (chosen.length < ROUND_SIZE && rest.length) {
    const q = rest.pop();
    chosen.push(q);
    used.add(q.id);
  }
  return shuffle(chosen);
}

/* ================= 首页 ================= */
let openUnit = 0;

function nextLevelToPlay(stars) {
  for (let n = 1; n <= LEVEL_COUNT; n++) { if (!stars[n]) return n; }
  for (let n = 1; n <= LEVEL_COUNT; n++) { if ((stars[n] || 0) < 3) return n; }
  return 0;
}

/* 展开某个单元（0 = 全部收起） */
function setOpenUnit(u, scroll) {
  openUnit = u;
  $all('.unit').forEach(div => {
    const uu = parseInt(div.dataset.unit, 10);
    const open = uu === openUnit;
    div.classList.toggle('open', open);
    const body = div.querySelector('.level-grid');
    if (body) body.style.display = open ? '' : 'none';
    const head = div.querySelector('.unit-head');
    if (head) head.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  if (scroll && u) {
    const div = document.querySelector('.unit[data-unit="' + u + '"]');
    if (div) setTimeout(() => { try { div.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (e) {} }, 30);
  }
}

function renderHome() {
  stopAudio();
  current = null;

  if (!LEVEL_META) {
    $('#app').innerHTML = '<div class="loading">正在加载关卡…</div>';
    loadMeta().then(renderHome).catch(() => {
      $('#app').innerHTML = '<div class="loading">加载失败，请检查网络后再试<br><br><button class="secondary-btn" onclick="renderHome()">重试</button></div>';
    });
    return;
  }

  const stars = progress.stars || {};
  const totalStars = Object.keys(stars).reduce((s, k) => s + (stars[k] || 0), 0);
  const nextLevel = nextLevelToPlay(stars);

  let unitsHtml = '';
  for (let start = 1; start <= LEVEL_COUNT; start += UNIT_SIZE) {
    const end = Math.min(start + UNIT_SIZE - 1, LEVEL_COUNT);
    const u = Math.ceil(start / UNIT_SIZE);
    let unitStars = 0;
    let cards = '';
    for (let n = start; n <= end; n++) {
      const st = stars[n] || 0;
      unitStars += st;
      const starStr = '⭐'.repeat(st) + '☆'.repeat(3 - st);
      const chars = (LEVEL_META[n - 1] && LEVEL_META[n - 1].chars) || '';
      cards += `
        <button class="level-card" data-level="${n}">
          <div class="lv-top">
            <span class="lv-no">第${n}关</span>
            <span class="lv-stars">${starStr}</span>
          </div>
          <div class="lv-chars">${esc(chars)}</div>
        </button>`;
    }
    unitsHtml += `
      <div class="unit" data-unit="${u}">
        <button class="unit-head" data-unit="${u}" aria-expanded="false">
          <span class="unit-name">第${start}–${end}关</span>
          <span class="unit-stars">⭐ ${unitStars}/${(end - start + 1) * 3}</span>
          <span class="unit-arrow">▾</span>
        </button>
        <div class="level-grid" style="display:none">${cards}</div>
      </div>`;
  }

  $('#app').innerHTML = `
    <div class="home">
      <header class="home-head">
        <h1>汉字小闯关</h1>
        <p class="home-sub">完整版 · ${LEVEL_COUNT} 关</p>
      </header>
      <div class="star-total"><span class="star-icon">⭐</span>${totalStars} / ${LEVEL_COUNT * 3}</div>
      ${nextLevel
        ? `<button class="primary-btn continue-btn" id="continueBtn">继续闯关 · 第${nextLevel}关</button>`
        : `<div class="all-done">🎉 全部通关啦！</div>`}
      ${unitsHtml}
      <footer class="home-foot">
        <button class="link-btn" id="helpBtn">❓ 怎么玩</button>
        <button class="link-btn" id="installBtn" style="display:none">📲 安装到桌面</button>
      </footer>
    </div>`;

  $all('.level-card').forEach(b => {
    b.onclick = () => startLevel(parseInt(b.dataset.level, 10));
  });
  $all('.unit-head').forEach(h => {
    h.onclick = () => {
      const u = parseInt(h.dataset.unit, 10);
      setOpenUnit(openUnit === u ? 0 : u, true);
    };
  });
  // 默认展开当前要玩的那一组
  const curUnit = nextLevel ? Math.ceil(nextLevel / UNIT_SIZE) : 1;
  setOpenUnit(curUnit, false);
  const cb = $('#continueBtn');
  if (cb) cb.onclick = () => startLevel(nextLevel);
  $('#helpBtn').onclick = showHelp;
  const ib = $('#installBtn');
  if (deferredInstallPrompt) {
    ib.style.display = '';
    ib.onclick = () => {
      deferredInstallPrompt.prompt();
      deferredInstallPrompt.userChoice.then(() => {
        deferredInstallPrompt = null;
        ib.style.display = 'none';
      });
    };
  }
  if (nextLevel) {
    const udiv = document.querySelector('.unit[data-unit="' + curUnit + '"]');
    if (udiv) setTimeout(() => {
      try {
        const top = udiv.getBoundingClientRect().top;
        if (top > 240) udiv.scrollIntoView({ block: 'start' });
      } catch (e) {}
    }, 80);
    // 后台预取下一关数据，点“继续闯关”时可同步出题
    loadLevel(nextLevel).catch(() => {});
  }
}

function showHelp() {
  const div = document.createElement('div');
  div.className = 'overlay';
  div.innerHTML = `
    <div class="modal">
      <h2>怎么玩？</h2>
      <ol>
        <li>点“继续闯关”，或者点开一组关卡，再点一个关卡，开始闯关</li>
        <li>关卡是一组一组收起来的，点一下「第几关–第几关」的标题就能展开那一组</li>
        <li>每题会先念题目，再一个接一个念选项（念到哪个，哪个会亮）</li>
        <li>每个选项上的 🔊 可以单独听，听完再点选项选答案</li>
        <li>答对有星星，答错没关系，看看正确答案就好</li>
      </ol>
      <p class="install-tip">
        安卓手机：用 Chrome / 浏览器打开，点右上角菜单 →「添加到主屏幕 / 安装应用」<br>
        苹果手机：用 Safari 打开，点下方「分享」→「添加到主屏幕」
      </p>
      <button class="close-btn">知道啦</button>
    </div>`;
  document.body.appendChild(div);
  div.querySelector('.close-btn').onclick = () => div.remove();
  div.onclick = e => { if (e.target === div) div.remove(); };
}

/* ================= 开始一关 ================= */
/* 已缓存的关卡走同步路径：出题和播放都在用户点击的手势栈里，移动端不会被拦 */
function startLevel(n, overrideQuestions, isReview) {
  stopAudio();
  if (levelCache[n]) {
    beginLevel(n, levelCache[n], overrideQuestions, isReview);
    return;
  }
  $('#app').innerHTML = '<div class="loading">正在打开第' + n + '关…</div>';
  loadLevel(n).then(level => beginLevel(n, level, overrideQuestions, isReview))
    .catch(() => {
      $('#app').innerHTML = '<div class="loading">加载失败，请检查网络后再试<br><br><button class="secondary-btn" onclick="renderHome()">回首页</button></div>';
    });
}

function beginLevel(n, level, overrideQuestions, isReview) {
  const questions = overrideQuestions ? overrideQuestions.slice() : pickQuestions(level);
  current = {
    level: n,
    questions,
    idx: 0,
    firstCorrect: 0,
    wrong: [],
    answered: false,
    isReview: !!isReview
  };
  renderQuestion();
  prefetchRoundAudio();
  // 后台预取下一关数据，点“下一关”时可以同步出题
  if (n < LEVEL_COUNT) loadLevel(n + 1).catch(() => {});
}

/* ================= 答题 ================= */
function renderQuestion() {
  const q = current.questions[current.idx];
  const total = current.questions.length;
  const idx = current.idx;
  current.answered = false;

  const tagMap = { meaning: '看句子 · 选意思', listen: '听一听 · 选哪个字', fill: '填一填 · 选个字' };

  let bodyHtml = '';
  if (q.type === 'meaning') {
    bodyHtml = `
      <div class="q-char">${esc(q.char)}<span class="q-pinyin">${esc(q.pinyin || '')}</span></div>
      <div class="q-sentence">${hlText(q.text, q.char)}</div>`;
  } else {
    bodyHtml = `<div class="q-sentence q-sentence-big">${blankify(q.text)}</div>`;
  }
  const hint = q.type !== 'meaning' && q.pinyin ? `<div class="q-hint">读音：${esc(q.pinyin)}</div>` : '';

  const opts = q.options.map((o, i) =>
    `<button class="opt ${q.type === 'meaning' ? '' : 'opt-char'}" data-i="${i}">` +
    `<span class="opt-text">${esc(o)}</span>` +
    `<span class="opt-spk" data-i="${i}" aria-label="朗读这个选项">🔊</span>` +
    `</button>`
  ).join('');

  const isLast = idx === total - 1;

  $('#app').innerHTML = `
    <div class="play">
      <header class="play-head">
        <button class="back-btn" id="backBtn" aria-label="回首页">←</button>
        <div class="play-title">第${current.level}关${current.isReview ? ' · 错题' : ''}</div>
        <div class="play-progress">${idx + 1} / ${total}</div>
      </header>
      <div class="progress-track"><div class="progress-fill" style="width:${Math.round(idx / total * 100)}%"></div></div>
      <main class="play-main">
        <div class="q-tag">${tagMap[q.type] || ''}</div>
        <div class="q-card">
          ${bodyHtml}
          <div class="q-prompt">${esc(q.prompt)}</div>
          ${hint}
        </div>
        <button class="replay-btn" id="replayBtn">🔊 再听一遍</button>
        <button class="tap-play-btn" id="tapPlayBtn" style="display:none">🔊 点这里听题</button>
        <div class="options">${opts}</div>
        <div class="feedback" id="feedback"></div>
      </main>
      <div class="next-bar">
        <button class="next-btn" id="nextBtn" style="display:none">${isLast ? '看成绩 →' : '下一题 →'}</button>
      </div>
    </div>`;

  $all('.opt').forEach(b => { b.onclick = () => choose(parseInt(b.dataset.i, 10), b); });
  $all('.opt-spk').forEach(sp => {
    sp.onclick = e => {
      e.stopPropagation();
      const i = parseInt(sp.dataset.i, 10);
      playSequence([q.optionAudio[i]], k => {
        $all('.opt').forEach((b, j) => b.classList.toggle('reading', k >= 0 && j === i));
      });
    };
  });
  $('#replayBtn').onclick = () => playQuestionVoice(q);
  const tapBtn = $('#tapPlayBtn');
  if (tapBtn) tapBtn.onclick = () => { tapBtn.style.display = 'none'; playQuestionVoice(q); };
  $('#backBtn').onclick = () => { stopAudio(); renderHome(); };
  $('#nextBtn').onclick = nextQuestion;

  playQuestionVoice(q);
}

/* 念题干，然后逐个念选项，同时高亮正在念的选项 */
function playQuestionVoice(q) {
  playSequence([q.audio].concat(q.optionAudio || []), idx => {
    $all('.opt').forEach((b, k) => b.classList.toggle('reading', idx > 0 && k === idx - 1));
  }, () => {
    /* 自动播放被浏览器拦截（如 iOS Safari），显示“点这里听题”按钮 */
    const btn = $('#tapPlayBtn');
    if (btn) btn.style.display = 'block';
  });
}

function hlText(text, ch) {
  return esc(text).split(ch).join(`<span class="hl">${ch}</span>`);
}
function blankify(text) {
  return esc(text).replace(/＿/g, '<span class="blank"></span>');
}

function choose(i, btn) {
  if (current.answered) return;
  current.answered = true;
  const q = current.questions[current.idx];
  const opts = $all('.opt');
  const ok = i === q.answer;

  stopAudio();
  opts.forEach(b => { b.classList.add('locked'); b.classList.remove('reading'); });

  if (ok) {
    btn.classList.add('correct');
    current.firstCorrect++;
    playSequence(['audio/ui_correct.mp3', q.optionAudio[q.answer]]);
  } else {
    btn.classList.add('wrong');
    opts[q.answer].classList.add('correct');
    current.wrong.push(q);
    playSequence(['audio/ui_wrong.mp3', 'audio/correct_answer.mp3', q.optionAudio[q.answer]]);
  }

  let fb = '';
  if (q.type === 'meaning') {
    if (ok) {
      fb = `<span class="fb-ok">✅ 答对啦！这里的「${esc(q.char)}」是「${esc(q.answerText)}」的意思。</span>`;
    } else {
      fb = `<span class="fb-no">正确答案：「${esc(q.answerText)}」</span>
            <span class="fb-explain">这里的「${esc(q.char)}」是「${esc(q.answerText)}」的意思。</span>`;
    }
  } else if (q.type === 'listen') {
    const word = (q.speech || '').split('。')[0];
    if (ok) {
      fb = `<span class="fb-ok">✅ 答对啦！就是「${esc(q.char)}」字${word ? '（' + esc(word) + '）' : ''}。</span>`;
    } else {
      fb = `<span class="fb-no">正确答案：「${esc(q.char)}」</span>
            <span class="fb-explain">${word ? '是「' + esc(word) + '」的「' + esc(q.char) + '」。' : ''}</span>`;
    }
  } else {
    if (ok) {
      fb = `<span class="fb-ok">✅ 答对啦！填「${esc(q.char)}」。</span>`;
    } else {
      fb = `<span class="fb-no">正确答案：「${esc(q.char)}」</span>`;
    }
  }

  const fbn = $('#feedback');
  fbn.innerHTML = fb;
  fbn.style.display = 'block';
  $('#nextBtn').style.display = 'block';
}

function nextQuestion() {
  current.idx++;
  if (current.idx >= current.questions.length) {
    renderResult();
  } else {
    renderQuestion();
  }
}

/* ================= 结算 ================= */
function renderResult() {
  stopAudio();
  const total = current.questions.length;
  const acc = total ? current.firstCorrect / total : 0;
  let stars = acc >= 0.9 ? 3 : acc >= 0.65 ? 2 : 1;

  if (!current.isReview) {
    const prev = progress.stars[current.level] || 0;
    if (stars > prev) progress.stars[current.level] = stars;
    saveProgress();
  }

  playSequence(['audio/ui_star' + stars + '.mp3']);

  const title = stars === 3 ? '太棒了！' : stars === 2 ? '不错哦！' : '完成啦！';
  const emoji = stars === 3 ? '🎉' : stars === 2 ? '😊' : '👍';
  const starStr = '⭐'.repeat(stars) + '☆'.repeat(3 - stars);
  const wrongCount = current.wrong.length;

  $('#app').innerHTML = `
    <div class="result">
      <div class="result-emoji">${emoji}</div>
      <div class="result-stars">${starStr}</div>
      <div class="result-title">${title}</div>
      <div class="result-score">答对 ${current.firstCorrect} / ${total} 题</div>
      <div class="result-btns">
        <button class="primary-btn" id="againBtn">再玩一次</button>
        ${wrongCount ? `<button class="secondary-btn" id="wrongBtn">错题再练（${wrongCount}题）</button>` : ''}
        ${current.level < LEVEL_COUNT ? `<button class="secondary-btn" id="nextLevelBtn">下一关 →</button>` : ''}
        <button class="secondary-btn" id="homeBtn">回首页</button>
      </div>
      <div class="mini-note">${stars < 3 ? '多玩几次，把字的意思都记住～' : '全对！真厉害！'}</div>
    </div>`;

  $('#againBtn').onclick = () => startLevel(current.level);
  const wb = $('#wrongBtn');
  if (wb) wb.onclick = () => startLevel(current.level, current.wrong, true);
  const nb = $('#nextLevelBtn');
  if (nb) nb.onclick = () => startLevel(current.level + 1);
  $('#homeBtn').onclick = renderHome;
}

/* ================= PWA ================= */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredInstallPrompt = e;
  const ib = $('#installBtn');
  if (ib) {
    ib.style.display = '';
    ib.onclick = () => {
      deferredInstallPrompt.prompt();
      deferredInstallPrompt.userChoice.then(() => {
        deferredInstallPrompt = null;
        ib.style.display = 'none';
      });
    };
  }
});

/* ================= 启动 ================= */
renderHome();
