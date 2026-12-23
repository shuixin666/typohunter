/**
 * 键忘症 · 游戏逻辑
 *
 * 数据流：
 *   实体键盘 keydown ──▶ pressLetter / handleBackspace / nextQuestion
 *                         │
 *                         ▼
 *                      state.input [{ key, status }]
 *                         │
 *                         ▼
 *                   updateUI() ──▶ 输入格 / 虚拟键盘 / 提示条
 *
 * 判定规则：
 *   hit  敲下的键 === 当前位应敲的键
 *   near 敲下的键与应敲的键相邻（同一排左右相邻，或上下排错位后相邻）
 *   far  其余情况
 */
(function () {
  'use strict';

  /* ========================================================================
     配置区
     ======================================================================== */
  const WORD_BANK = window.JWZ_WORDS;

  const KEY_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

  // 三排键位相对第一排的水平错位（单位：键宽），用来计算“偏 1 键”
  const ROW_OFFSET = [0, 0.25, 0.75];

  const ANCHOR_KEYS = new Set(['f', 'j']);

  const LANGS = {
    zh: { firstWord: '晚安' },
    en: { firstWord: null }
  };

  const LEVELS = ['basic', 'advanced'];

  const KEYBOARD_HTML = [
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"',
    ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">',
    '<path d="M20 5H9l-7 7 7 7h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Z"/>',
    '<path d="m18 9-6 6"/><path d="m12 9 6 6"/>',
    '</svg>'
  ].join('');

  /* ========================================================================
     键位相邻关系
     ======================================================================== */
  const ADJACENCY = buildAdjacency();

  function buildAdjacency() {
    const map = new Map();

    KEY_ROWS.forEach(function (row, rowIndex) {
      Array.from(row).forEach(function (key, colIndex) {
        const x = colIndex + ROW_OFFSET[rowIndex];
        const neighbors = new Set();

        KEY_ROWS.forEach(function (otherRow, otherRowIndex) {
          Array.from(otherRow).forEach(function (otherKey, otherColIndex) {
            if (otherKey === key) return;

            const otherX = otherColIndex + ROW_OFFSET[otherRowIndex];
            const sameRowNeighbor =
              otherRowIndex === rowIndex && Math.abs(otherColIndex - colIndex) === 1;
            const crossRowNeighbor =
              Math.abs(otherRowIndex - rowIndex) === 1 && Math.abs(otherX - x) < 1;

            if (sameRowNeighbor || crossRowNeighbor) neighbors.add(otherKey);
          });
        });

        map.set(key, neighbors);
      });
    });

    return map;
  }

  /* ========================================================================
     DOM 引用
     ======================================================================== */
  const els = {
    capture: document.getElementById('keyCapture'),
    card: document.getElementById('gameCard'),
    word: document.getElementById('word'),
    slots: document.getElementById('slots'),
    progress: document.getElementById('progressText'),
    hintStrip: document.getElementById('hintStrip'),
    hintText: document.getElementById('hintText'),
    keyboard: document.getElementById('keyboard'),
    langSwitch: document.getElementById('langSwitch'),
    levelSwitch: document.getElementById('levelSwitch'),
    newWordBtn: document.getElementById('newWordBtn'),
    bgmBtn: document.getElementById('bgmBtn')
  };

  if (!WORD_BANK || !WORD_BANK.zh || !WORD_BANK.en ||
      !Array.isArray(WORD_BANK.zh.basic) || !Array.isArray(WORD_BANK.zh.advanced) ||
      !Array.isArray(WORD_BANK.en.basic) || !Array.isArray(WORD_BANK.en.advanced)) {
    console.error('[键忘症] 词库未加载，请检查 js/words.js 是否在 js/game.js 之前引入。');
    return;
  }

  if (!els.card || !els.word || !els.slots || !els.keyboard) {
    console.error('[键忘症] 页面结构不完整，缺少必要的游戏容器。');
    return;
  }

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const keyEls = new Map();
  const pressTimers = new WeakMap();
  let backKeyEl = null;
  let advanceTimer = null;
  let audioCtx = null;
  let noiseBuffer = null;
  let bgmEnabled = true;
  let bgmTimer = null;
  let bgmGain = null;
  let bgmNextTime = 0;
  let bgmStep = 0;

  // 完成一题后自动进入下一题：全对时快一点，有偏差时多留些时间看正确全拼
  const ADVANCE_DELAY_HIT = 600;
  const ADVANCE_DELAY_MISS = 1800;

  /* ========================================================================
     游戏状态
     ======================================================================== */
  const state = {
    lang: 'zh',        // 'zh' 中文词语（全拼作答）| 'en' 英文单词（照词作答）
    level: 'basic',    // 'basic' 基础词 | 'advanced' 中文长词 / 英文短句
    word: null,        // { zh, py }
    expected: '',      // 当前题目的标准答案，如 'wanan'
    input: [],         // 已敲入的键 [{ key, status }]
    phase: 'playing',  // 'playing' | 'complete'
    deck: [],          // 当前词库剩余题目（洗牌后的牌堆）
    slotEls: []
  };

  function prefersReducedMotion() {
    return motionQuery.matches;
  }

  /* ========================================================================
     初始化
     ======================================================================== */
  function init() {
    buildKeyboard();
    bindEvents();
    setLang('zh');

    // 桌面端直接聚焦隐藏输入框，保证中文输入法不会被意外唤起；
    // 触屏端等用户第一次点按页面后再聚焦，避免个别浏览器弹出软键盘。
    if (!window.matchMedia('(pointer: coarse)').matches) focusCapture();
  }

  function buildKeyboard() {
    const fragment = document.createDocumentFragment();

    KEY_ROWS.forEach(function (rowKeys, rowIndex) {
      const rowEl = document.createElement('div');
      rowEl.className = 'kb-row';

      // 后两排的左侧错位
      const lead = [0, 1, 3][rowIndex];
      if (lead > 0) {
        const spacer = document.createElement('span');
        spacer.className = 'kb-space';
        spacer.style.gridColumn = 'span ' + lead;
        spacer.setAttribute('aria-hidden', 'true');
        rowEl.appendChild(spacer);
      }

      Array.from(rowKeys).forEach(function (key) {
        const keyEl = document.createElement('button');
        keyEl.type = 'button';
        keyEl.tabIndex = -1;
        keyEl.className = 'key' + (ANCHOR_KEYS.has(key) ? ' key--anchor' : '');
        keyEl.dataset.key = key;
        keyEls.set(key, keyEl);
        rowEl.appendChild(keyEl);
      });

      // 第三排右侧的退格键
      if (rowIndex === 2) {
        backKeyEl = document.createElement('button');
        backKeyEl.type = 'button';
        backKeyEl.className = 'key key--back';
        backKeyEl.style.gridColumn = 'span 3';
        backKeyEl.setAttribute('aria-label', '退格删除');
        backKeyEl.innerHTML = KEYBOARD_HTML;
        rowEl.appendChild(backKeyEl);
      }

      fragment.appendChild(rowEl);
    });

    els.keyboard.appendChild(fragment);
  }

  function bindEvents() {
    window.addEventListener('keydown', onKeyDown);

    // 点页面任意非按钮区域，都把焦点交还给隐形输入框。
    // 这里要阻止 pointerdown 的默认行为，否则浏览器会在随后的 mousedown 默认动作里把焦点移回 body。
    document.addEventListener('pointerdown', function (event) {
      const target = event.target;
      if (target instanceof Element && target.closest('button, a')) return;
      event.preventDefault();
      focusCapture();
    }, true);

    // 虚拟键盘：响应 pointerdown 而不是 click，按下即生效，避免松手才触发的延迟感
    els.keyboard.addEventListener('pointerdown', function (event) {
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      const keyEl = event.target instanceof Element ? event.target.closest('.key') : null;
      if (!keyEl) return;

      // 阻止焦点跳到键帽上，也防止触屏滚动与文本选择
      event.preventDefault();
      activateKey(keyEl);
      focusCapture();
    });

    // 键盘激活（如辅助技术触发的 click，detail 为 0）的兜底
    els.keyboard.addEventListener('click', function (event) {
      if (event.detail !== 0) return;
      const keyEl = event.target instanceof Element ? event.target.closest('.key') : null;
      if (!keyEl) return;
      activateKey(keyEl);
      focusCapture();
    });

    els.newWordBtn.addEventListener('click', function () {
      els.newWordBtn.blur();
      playSwitchSound();
      nextQuestion();
    });

    // BGM 开关
    if (els.bgmBtn) {
      els.bgmBtn.addEventListener('click', function () {
        els.bgmBtn.blur();
        setBgmEnabled(!bgmEnabled);
        focusCapture();
      });
    }

    // 第一次用户手势时解锁 / 启动背景音乐（浏览器自动播放限制）
    window.addEventListener('pointerdown', function (event) {
      const target = event.target;
      if (target instanceof Element && target.closest('#bgmBtn')) return;
      unlockAudio();
    }, true);

    // 长按不弹出系统菜单（复制 / 粘贴 / 保存图片等）
    document.addEventListener('contextmenu', function (event) {
      event.preventDefault();
    });

    // 中英文词库切换
    bindSegSwitch(els.langSwitch, 'lang', function (value) {
      if (value === state.lang) return;
      setLang(value);
    });

    // 基础 / 进阶切换
    bindSegSwitch(els.levelSwitch, 'level', function (value) {
      if (value === state.level) return;
      setLevel(value);
    });
  }

  function bindSegSwitch(container, dataKey, onPick) {
    if (!container) return;
    container.addEventListener('click', function (event) {
      const tab = event.target instanceof Element ? event.target.closest('.seg-tab') : null;
      if (!tab) return;
      const value = tab.dataset[dataKey];
      if (!value) return;
      tab.blur();
      onPick(value);
      focusCapture();
    });
  }

  function focusCapture() {
    if (!els.capture || document.activeElement === els.capture) return;
    try {
      els.capture.focus({ preventScroll: true });
    } catch (error) {
      els.capture.focus();
    }
  }

  function activateKey(keyEl) {
    if (keyEl === backKeyEl) {
      handleBackspace();
      return;
    }
    if (keyEl.dataset.key) pressLetter(keyEl.dataset.key);
  }

  /* ========================================================================
     出题
     ======================================================================== */
  function setLang(lang) {
    const config = LANGS[lang] || LANGS.zh;
    state.lang = lang in LANGS ? lang : 'zh';
    state.deck = [];

    els.card.dataset.lang = state.lang;
    els.card.dataset.level = state.level;
    syncSegTabs(els.langSwitch, 'lang', state.lang);

    // 只有中文基础词固定开场词，其余随机
    const firstWord = state.level === 'basic' ? config.firstWord : null;
    loadWord(pickWord(firstWord));
  }

  function setLevel(level) {
    state.level = LEVELS.indexOf(level) !== -1 ? level : 'basic';
    state.deck = [];

    els.card.dataset.level = state.level;
    syncSegTabs(els.levelSwitch, 'level', state.level);

    loadWord(pickWord());
  }

  function syncSegTabs(container, dataKey, value) {
    if (!container) return;
    Array.from(container.querySelectorAll('.seg-tab')).forEach(function (tab) {
      const active = tab.dataset[dataKey] === value;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  /**
   * 从当前词库 + 难度的牌堆里取下一题。
   * 牌堆抽空后重新洗牌，并保证不会和上一题连续重复。
   */
  function pickWord(preferredZh) {
    const pool = WORD_BANK[state.lang][state.level];

    if (preferredZh) {
      const preferred = pool.find(function (item) { return item.zh === preferredZh; });
      if (preferred) return preferred;
    }

    if (state.deck.length === 0) {
      const lastZh = state.word ? state.word.zh : null;
      // 重洗时直接剔除上一题，避免「晚安」这类固定开场词紧接着重复出现
      const candidates = pool.length > 1
        ? pool.filter(function (item) { return item.zh !== lastZh; })
        : pool.slice();

      state.deck = shuffle(candidates);
    }

    return state.deck.pop();
  }

  function shuffle(list) {
    for (let i = list.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const temp = list[i];
      list[i] = list[j];
      list[j] = temp;
    }
    return list;
  }

  function loadWord(word) {
    clearAdvanceTimer();
    state.word = word;
    state.expected = String(word.py).toLowerCase().replace(/\s+/g, '');
    state.input = [];
    state.phase = 'playing';

    els.word.textContent = word.zh;
    // 字体缩放只区分到 7（更长的英文句子统一用最小号并允许换行）
    els.word.dataset.len = String(Math.min(Array.from(word.zh).length, 7));
    els.word.classList.remove('is-complete');

    buildSlots();
    animateWordIn();
    updateUI();
  }

  /**
   * 把输入格均匀分成若干行：
   *   5  → [5]
   *   10 → [5, 5]
   *   13 → [7, 6]
   *   16 → [8, 8]
   * 长词最多每行 8 格，避免出现 7 + 7 + 2 这种尴尬的尾行。
   */
  function splitSlotRows(total) {
    const maxPerRow = 8;
    if (total <= maxPerRow) return [total];

    const rowCount = Math.ceil(total / maxPerRow);
    const perRow = Math.ceil(total / rowCount);
    const rows = [];
    let remaining = total;

    while (remaining > 0) {
      const count = Math.min(perRow, remaining);
      rows.push(count);
      remaining -= count;
    }
    return rows;
  }

  function buildSlots() {
    els.slots.textContent = '';
    state.slotEls = [];

    const rows = splitSlotRows(state.expected.length);
    const compact = rows.length > 1 || state.expected.length > 8;
    els.slots.dataset.compact = compact ? 'true' : 'false';

    const fragment = document.createDocumentFragment();
    rows.forEach(function (count) {
      const rowEl = document.createElement('div');
      rowEl.className = 'slot-row';

      for (let i = 0; i < count; i += 1) {
        const slot = document.createElement('span');
        slot.className = 'slot';
        state.slotEls.push(slot);
        rowEl.appendChild(slot);
      }

      fragment.appendChild(rowEl);
    });
    els.slots.appendChild(fragment);

    if (prefersReducedMotion()) return;

    state.slotEls.forEach(function (slot, index) {
      slot.animate(
        [
          { opacity: 0, transform: 'translateY(6px) scale(0.9)' },
          { opacity: 1, transform: 'translateY(0) scale(1)' }
        ],
        {
          duration: 260,
          delay: Math.min(index * 22, 240),
          easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
          fill: 'backwards'
        }
      );
    });
  }

  function animateWordIn() {
    if (prefersReducedMotion() || !els.word.animate) return;
    els.word.animate(
      [
        { opacity: 0, transform: 'translateY(8px) scale(0.97)', filter: 'blur(4px)' },
        { opacity: 1, transform: 'translateY(0) scale(1)', filter: 'blur(0px)' }
      ],
      { duration: 320, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
    );
  }

  /* ========================================================================
     输入处理
     ======================================================================== */
  function onKeyDown(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    unlockAudio();

    // 中文输入法处于组合状态时，把焦点拉回隐形输入框
    if (event.isComposing || event.key === 'Process') {
      focusCapture();
      return;
    }

    const key = event.key;

    if (key === 'Backspace') {
      event.preventDefault();
      if (event.repeat) return;
      handleBackspace();
      return;
    }

    if (key.length === 1) {
      const lower = key.toLowerCase();
      if (lower >= 'a' && lower <= 'z') {
        event.preventDefault();
        if (event.repeat) return;
        pressLetter(lower);
      }
    }
  }

  function pressLetter(letter) {
    if (state.phase !== 'playing') return;

    const index = state.input.length;
    if (index >= state.expected.length) return;

    pulseKey(letter);

    const expectedKey = state.expected.charAt(index);
    let status = 'far';

    if (letter === expectedKey) {
      status = 'hit';
    } else if (ADJACENCY.get(expectedKey) && ADJACENCY.get(expectedKey).has(letter)) {
      status = 'near';
    }

    state.input.push({ key: letter, status: status });
    playKeySound(letter, status);
    if (status === 'hit') showLetterPop(letter);

    if (state.input.length === state.expected.length) {
      state.phase = 'complete';
      const allHit = state.input.every(function (item) { return item.status === 'hit'; });
      if (allHit) playFanfare();
      scheduleAdvance();
    }

    updateUI();
  }

  /* ========================================================================
     音效与背景音乐（Web Audio 合成，无外部音频文件）
     ======================================================================== */
  function getAudioContext() {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (!audioCtx) {
      try {
        audioCtx = new Ctor();
      } catch (error) {
        return null;
      }
    }
    if (audioCtx.state === 'suspended') {
      try { audioCtx.resume(); } catch (error) { /* 忽略 */ }
    }
    return audioCtx;
  }

  // 首次用户手势时解锁音频，并按需启动 BGM
  function unlockAudio() {
    const ctx = getAudioContext();
    if (!ctx) return;
    if (bgmEnabled && bgmTimer === null) startBgm();
  }

  function getNoiseBuffer(ctx) {
    if (noiseBuffer) return noiseBuffer;
    const length = Math.floor(ctx.sampleRate * 0.08);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
    noiseBuffer = buffer;
    return buffer;
  }

  /**
   * 单键音效：敲对时是打字机式的机械“咔哒”声；敲错（偏 1 键 / 偏远）时播放低沉的下滑错误音。
   */
  function playKeySound(letter, status) {
    const ctx = getAudioContext();
    if (!ctx) return;

    try {
      const now = ctx.currentTime + 0.004;

      if (status === 'hit') {
        // 打字机：带通滤波的短噪声敲击 + 低频回弹，每次频率略有随机
        const src = ctx.createBufferSource();
        src.buffer = getNoiseBuffer(ctx);
        src.playbackRate.setValueAtTime(0.9 + Math.random() * 0.25, now);

        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(2200 + Math.random() * 900, now);
        filter.Q.setValueAtTime(1.4, now);

        const clickGain = ctx.createGain();
        clickGain.gain.setValueAtTime(0.0001, now);
        clickGain.gain.exponentialRampToValueAtTime(0.34, now + 0.004);
        clickGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.055);

        src.connect(filter);
        filter.connect(clickGain);
        clickGain.connect(ctx.destination);
        src.start(now);
        src.stop(now + 0.07);

        const thump = ctx.createOscillator();
        const thumpGain = ctx.createGain();
        thump.type = 'sine';
        thump.frequency.setValueAtTime(170, now);
        thump.frequency.exponentialRampToValueAtTime(85, now + 0.04);
        thumpGain.gain.setValueAtTime(0.0001, now);
        thumpGain.gain.exponentialRampToValueAtTime(0.16, now + 0.005);
        thumpGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.05);

        thump.connect(thumpGain);
        thumpGain.connect(ctx.destination);
        thump.start(now);
        thump.stop(now + 0.06);
        return;
      }

      // 错误音：短促的低频下滑 buzzer
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(190, now);
      osc.frequency.exponentialRampToValueAtTime(110, now + 0.17);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.085, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.22);
    } catch (error) {
      // 音效失败不影响游戏
    }
  }

  // 点击「换个词再试」时的切换提示音
  function playSwitchSound() {
    const ctx = getAudioContext();
    if (!ctx) return;

    try {
      const now = ctx.currentTime + 0.005;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.11);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.1, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.18);
    } catch (error) {
      // 音效失败不影响游戏
    }
  }

  function playFanfare() {
    const ctx = getAudioContext();
    if (!ctx) return;

    try {
      const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 E5 G5 C6
      const now = ctx.currentTime + 0.01;

      notes.forEach(function (freq, index) {
        const isLast = index === notes.length - 1;
        const start = now + index * 0.085;
        const duration = isLast ? 0.55 : 0.26;

        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = isLast ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(freq, start);

        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(isLast ? 0.18 : 0.13, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + duration + 0.02);
      });
    } catch (error) {
      // 音效失败不影响游戏
    }
  }

  /* ---- 背景音乐：32 步循环的轻柔合成纯音乐 ---- */
  const BGM_STEP = 0.3;
  const BGM_STEPS = 32;
  const BGM_CHORDS = [
    { bass: 130.81, notes: [261.63, 329.63, 392.0, 493.88] },  // Cmaj7
    { bass: 110.0, notes: [220.0, 261.63, 329.63, 392.0] },    // Am7
    { bass: 87.31, notes: [174.61, 220.0, 261.63, 329.63] },   // Fmaj7
    { bass: 98.0, notes: [196.0, 246.94, 293.66, 329.63] }     // G6
  ];
  const BGM_MELODY = [
    523.25, 0, 659.25, 0, 783.99, 0, 659.25, 0,
    587.33, 0, 523.25, 0, 659.25, 0, 0, 0,
    440.0, 0, 523.25, 0, 659.25, 0, 587.33, 0,
    493.88, 0, 587.33, 0, 659.25, 0, 0, 0
  ];

  function setBgmEnabled(enabled) {
    bgmEnabled = enabled;
    if (els.bgmBtn) {
      els.bgmBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
      els.bgmBtn.setAttribute('aria-label', enabled ? '关闭背景音乐' : '开启背景音乐');
    }
    if (enabled) startBgm();
    else stopBgm();
  }

  function startBgm() {
    const ctx = getAudioContext();
    if (!ctx || bgmTimer !== null) return;

    if (bgmGain) {
      try { bgmGain.disconnect(); } catch (error) { /* 忽略 */ }
      bgmGain = null;
    }

    bgmGain = ctx.createGain();
    bgmGain.gain.setValueAtTime(0.0001, ctx.currentTime);
    bgmGain.gain.linearRampToValueAtTime(0.16, ctx.currentTime + 0.6);
    bgmGain.connect(ctx.destination);

    bgmNextTime = ctx.currentTime + 0.12;
    bgmStep = 0;
    bgmTimer = setInterval(scheduleBgm, 80);
    scheduleBgm();
  }

  function stopBgm() {
    if (bgmTimer !== null) clearInterval(bgmTimer);
    bgmTimer = null;

    const ctx = audioCtx;
    const gain = bgmGain;
    bgmGain = null;
    if (!ctx || !gain) return;

    try {
      const now = ctx.currentTime;
      if (gain.gain.cancelAndHoldAtTime) gain.gain.cancelAndHoldAtTime(now);
      else gain.gain.cancelScheduledValues(now);
      gain.gain.linearRampToValueAtTime(0.0001, now + 0.2);
    } catch (error) { /* 忽略 */ }

    setTimeout(function () {
      try { gain.disconnect(); } catch (error) { /* 忽略 */ }
    }, 400);
  }

  function scheduleBgm() {
    const ctx = audioCtx;
    if (!ctx || !bgmEnabled || !bgmGain) return;
    while (bgmNextTime < ctx.currentTime + 0.35) {
      playBgmStep(bgmStep, bgmNextTime);
      bgmStep = (bgmStep + 1) % BGM_STEPS;
      bgmNextTime += BGM_STEP;
    }
  }

  function playBgmStep(step, time) {
    const ctx = audioCtx;
    if (!ctx || !bgmGain) return;

    const chord = BGM_CHORDS[Math.floor(step / 8) % BGM_CHORDS.length];
    const inChord = step % 8;

    try {
      if (inChord === 0) {
        // 和弦铺底
        chord.notes.forEach(function (freq, index) {
          const start = time + index * 0.02;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(freq, start);
          gain.gain.setValueAtTime(0.0001, start);
          gain.gain.exponentialRampToValueAtTime(0.045, start + 0.25);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + BGM_STEP * 8 * 0.98);
          osc.connect(gain);
          gain.connect(bgmGain);
          osc.start(start);
          osc.stop(start + BGM_STEP * 8);
        });
      }

      if (inChord % 4 === 0) {
        // 低音
        const bass = ctx.createOscillator();
        const bassGain = ctx.createGain();
        bass.type = 'sine';
        bass.frequency.setValueAtTime(chord.bass, time);
        bassGain.gain.setValueAtTime(0.0001, time);
        bassGain.gain.exponentialRampToValueAtTime(0.12, time + 0.03);
        bassGain.gain.exponentialRampToValueAtTime(0.0001, time + 0.9);
        bass.connect(bassGain);
        bassGain.connect(bgmGain);
        bass.start(time);
        bass.stop(time + 0.95);
      }

      const melodyFreq = BGM_MELODY[step];
      if (melodyFreq) {
        // 主旋律拨弦
        const pluck = ctx.createOscillator();
        const pluckGain = ctx.createGain();
        pluck.type = 'sine';
        pluck.frequency.setValueAtTime(melodyFreq, time);
        pluckGain.gain.setValueAtTime(0.0001, time);
        pluckGain.gain.exponentialRampToValueAtTime(0.085, time + 0.015);
        pluckGain.gain.exponentialRampToValueAtTime(0.0001, time + 0.42);
        pluck.connect(pluckGain);
        pluckGain.connect(bgmGain);
        pluck.start(time);
        pluck.stop(time + 0.45);
      }
    } catch (error) {
      // 忽略单个音符的调度异常
    }
  }

  function scheduleAdvance() {
    clearAdvanceTimer();
    const allHit = state.input.every(function (item) { return item.status === 'hit'; });
    advanceTimer = setTimeout(function () {
      advanceTimer = null;
      if (state.phase === 'complete') nextQuestion();
    }, allHit ? ADVANCE_DELAY_HIT : ADVANCE_DELAY_MISS);
  }

  function clearAdvanceTimer() {
    if (advanceTimer === null) return;
    clearTimeout(advanceTimer);
    advanceTimer = null;
  }

  function handleBackspace() {
    pulseKey('back');

    if (state.input.length === 0) return;

    // 完成后的自动跳题等待期间退格，取消跳题回到输入状态
    clearAdvanceTimer();
    state.input.pop();
    if (state.phase === 'complete') state.phase = 'playing';
    updateUI();
  }

  function nextQuestion() {
    loadWord(pickWord());
    focusCapture();
  }

  /* ========================================================================
     视图更新
     ======================================================================== */
  function updateUI() {
    const total = state.expected.length;
    const typed = state.input.length;
    const isZh = state.lang === 'zh';
    const vHint = isZh && state.expected.indexOf('v') !== -1 ? ' · ü 用 V' : '';
    const label = isZh ? '全拼 ' : (state.level === 'advanced' ? '句子 ' : '单词 ');

    els.progress.textContent = label + total + ' 键位' + vHint + ' · ' + typed + '/' + total;
    els.card.dataset.phase = state.phase;
    els.word.classList.toggle('is-complete', state.phase === 'complete');

    updateSlots();
    updateKeyboard();
    updateHint();
  }

  function updateSlots() {
    const typed = state.input.length;

    state.slotEls.forEach(function (slot, index) {
      const item = state.input[index];

      if (item) {
        const changed = slot.dataset.status !== item.status || slot.textContent !== item.key;
        slot.textContent = item.key;
        slot.dataset.status = item.status;
        slot.classList.remove('is-next');
        if (changed) popSlot(slot);
        return;
      }

      slot.textContent = '';
      slot.removeAttribute('data-status');
      slot.classList.toggle('is-next', state.phase === 'playing' && index === typed);
    });
  }

  function popSlot(slot) {
    if (prefersReducedMotion() || !slot.animate) return;
    slot.animate(
      [
        { transform: 'scale(0.82)', opacity: 0.55 },
        { transform: 'scale(1.1)', opacity: 1, offset: 0.6 },
        { transform: 'scale(1)', opacity: 1 }
      ],
      { duration: 190, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
    );
  }

  /**
   * 整盘重算键帽颜色：同一个字母被敲了多次时，以最后一次为准。
   * 打对的字母不在虚拟键盘上着色（改由 showLetterPop 弹出字母提示），
   * 只有敲错（偏 1 键 / 偏远）的键帽才保留颜色提示。
   */
  function updateKeyboard() {
    const latestStatus = Object.create(null);
    state.input.forEach(function (item) {
      latestStatus[item.key] = item.status;
    });

    keyEls.forEach(function (el, key) {
      const status = latestStatus[key];
      if (status && status !== 'hit') {
        el.dataset.status = status;
      } else {
        el.removeAttribute('data-status');
      }
    });

    if (backKeyEl) backKeyEl.classList.toggle('is-armed', state.input.length > 0);
  }

  /**
   * 打对字母时，在该字母对应键位的上方弹出一个短暂的字母，随后上浮淡出。
   */
  function showLetterPop(letter) {
    const keyEl = keyEls.get(letter);
    if (!keyEl) return;

    const kbRect = els.keyboard.getBoundingClientRect();
    const keyRect = keyEl.getBoundingClientRect();
    if (!keyRect.width || !kbRect.width) return;

    const pop = document.createElement('span');
    pop.className = 'key-pop';
    pop.textContent = letter;
    pop.setAttribute('aria-hidden', 'true');
    pop.style.left = (keyRect.left - kbRect.left + keyRect.width / 2) + 'px';
    pop.style.top = (keyRect.top - kbRect.top + keyRect.height * 0.1) + 'px';
    els.keyboard.appendChild(pop);

    const remove = function () {
      if (pop.parentNode) pop.parentNode.removeChild(pop);
    };

    if (prefersReducedMotion() || !pop.animate) {
      pop.style.transform = 'translate(-50%, -120%)';
      setTimeout(remove, 420);
      return;
    }

    const anim = pop.animate(
      [
        { opacity: 0, transform: 'translate(-50%, -40%) scale(0.6)' },
        { opacity: 1, transform: 'translate(-50%, -110%) scale(1.15)', offset: 0.35 },
        { opacity: 0, transform: 'translate(-50%, -230%) scale(1)' }
      ],
      { duration: 560, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
    );
    anim.onfinish = remove;
    anim.oncancel = remove;
    setTimeout(remove, 800);
  }

  function updateHint() {
    if (state.phase === 'complete') {
      let misses = 0;
      state.input.forEach(function (item) {
        if (item.status !== 'hit') misses += 1;
      });

      if (misses === 0) {
        renderHint('success', ['全部命中，肌肉记忆在线']);
      } else {
        renderHint('miss', [
          misses + ' 处偏差 · 正确' + (state.lang === 'zh' ? '全拼 ' : '拼写 '),
          { text: state.expected, tag: 'b', className: 'py' }
        ]);
      }
      return;
    }

    // 输入过程中不显示提示条
    renderHint('idle', []);
  }

  /**
   * parts 支持纯字符串，或 { text, tag, className } 描述对象。
   * 全部用 textContent 写入，避免把词库内容当作 HTML 解析。
   */
  function renderHint(tone, parts) {
    const signature = tone + '|' + parts.map(function (part) {
      if (typeof part === 'string') return part;
      return '<' + (part.tag || 'b') + ':' + (part.className || '') + '>' + part.text;
    }).join('|');

    if (els.hintStrip.dataset.signature === signature) return;

    els.hintStrip.dataset.signature = signature;
    els.hintStrip.dataset.tone = tone;
    els.hintStrip.hidden = tone === 'idle';
    els.hintText.textContent = '';

    parts.forEach(function (part) {
      if (typeof part === 'string') {
        els.hintText.appendChild(document.createTextNode(part));
        return;
      }

      const node = document.createElement(part.tag || 'b');
      if (part.className) node.className = part.className;
      node.textContent = part.text;
      els.hintText.appendChild(node);
    });

    if (tone !== 'idle' && !prefersReducedMotion() && els.hintStrip.animate) {
      els.hintStrip.animate(
        [
          { transform: 'translateY(3px)', opacity: 0.55 },
          { transform: 'translateY(0)', opacity: 1 }
        ],
        { duration: 240, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
      );
    }
  }

  /* ========================================================================
     按键反馈
     ======================================================================== */
  function pulseKey(key) {
    const el = key === 'back' ? backKeyEl : keyEls.get(key);
    if (!el) return;

    el.classList.add('is-down');
    clearTimeout(pressTimers.get(el));
    pressTimers.set(el, setTimeout(function () {
      el.classList.remove('is-down');
    }, 115));
  }

  /* ========================================================================
     启动
     ======================================================================== */
  init();
})();
