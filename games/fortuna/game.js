/**
 * FORTUNA — колесо фортуны.
 * Без зависимостей: canvas-рендер, WebAudio, Telegram WebApp SDK (если он есть).
 *
 * Движок разделён на слои:
 *   • Store  — состояние и localStorage
 *   • Sound  — синтез звуков на WebAudio (тики, фанфары, проигрыш)
 *   • Fx     — частицы: фоновая «золотая пыль», конфетти, монеты, ударная волна
 *   • Wheel  — отрисовка колеса на canvas
 *   • Game   — логика ставки, выбора сектора, анимации вращения
 *
 * Производительность (важно для iOS WebView в Telegram):
 *   • колесо рисуется в битмап ОДИН раз и вращается CSS-трансформом: кадры
 *     анимации делает компоновщик, а не главный поток;
 *   • частицы — заранее испечённые спрайты (drawImage), без createRadialGradient
 *     на каждый кадр: именно градиенты и теневые blur'ы роняли FPS;
 *   • DPR холстов ограничен двумя: на 3× экране iPhone это в 2,25 раза меньше
 *     пикселей без заметной разницы;
 *   • звук планируется по AudioContext.currentTime, а не setTimeout — иначе под
 *     нагрузкой ноты «плывут» и кажутся лагающими;
 *   • полноэкранные CSS-фильтры (blur, drop-shadow, mix-blend-mode) убраны:
 *     iOS не композирует такие слои дёшево и рисует их тайлами — отсюда
 *     «половина страницы не прогружается».
 */

/* ─────────────────────────────── данные ──────────────────────────────── */

/**
 * 12 секторов. `w` — вес при выборе результата (не влияет на размер сектора:
 * колесо визуально ровное, как в мобильных играх).
 * RTP ≈ 1.10 — демо-игра намеренно щедрая, деньги игровые.
 */
const SECTORS = [
  { mult: 1.2, icon: '🍋', w: 9, tone: 'warm' },
  { mult: 0, icon: '💀', w: 14, tone: 'dead' },
  { mult: 1.5, icon: '🍒', w: 8, tone: 'warm' },
  { mult: 0, icon: '💀', w: 14, tone: 'dead' },
  { mult: 2, icon: '🔔', w: 7, tone: 'warm' },
  { mult: 0, icon: '💀', w: 14, tone: 'dead' },
  { mult: 3, icon: '🍇', w: 5, tone: 'rich' },
  { mult: 0, icon: '💀', w: 13, tone: 'dead' },
  { mult: 1.5, icon: '🍊', w: 8, tone: 'warm' },
  { mult: 5, icon: '💎', w: 2, tone: 'rich' },
  { mult: 2, icon: '🍀', w: 7, tone: 'warm' },
  { mult: 25, icon: '👑', w: 1, tone: 'jackpot' },
];

const STAKES = [10, 50, 100, 250, 500];
const START_BALANCE = 5000;
const BONUS_AMOUNT = 2500;
const BONUS_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 часов — демо-режим
const STORAGE_KEY = 'fortuna.state.v1';
const TAU = Math.PI * 2;
const SECTOR_ANGLE = TAU / SECTORS.length;

const TONES = {
  dead: { inner: '#1c1220', outer: '#120b16', text: '#8d7f95', edge: 'rgba(224, 55, 79, 0.16)' },
  warm: { inner: '#3a2a10', outer: '#1b1208', text: '#ffe9ac', edge: 'rgba(246, 201, 92, 0.20)' },
  rich: { inner: '#4a2f0a', outer: '#1d1206', text: '#ffd47a', edge: 'rgba(246, 201, 92, 0.32)' },
  jackpot: { inner: '#5a1f14', outer: '#22090a', text: '#fff6d8', edge: 'rgba(255, 122, 61, 0.45)' },
};

/* ────────────────────────────── утилиты ─────────────────────────────── */

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const mod = (v, m) => ((v % m) + m) % m;
const rand = (a, b) => a + Math.random() * (b - a);
const easeOutQuint = (t) => 1 - Math.pow(1 - t, 5);
const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
const fmt = (n) => Math.round(n).toLocaleString('ru-RU').replace(/\u00A0/g, ' ');

/** Маленький offscreen-canvas: спрайт рисуется один раз и потом только копируется. */
function makeSprite(size, paint) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  try { paint(canvas.getContext('2d'), size); } catch { /* нет 2d — обойдёмся без спрайта */ }
  return canvas;
}

/* ────────────────────────────── качество ─────────────────────────────── */

/**
 * Бюджет эффектов. Дешёвый режим включается сам (после серии медленных кадров),
 * при `prefers-reduced-motion` и вручную через `?fx=low`; `?fx=high` отключает
 * автоснижение — удобно для скриншотов.
 */
const QUALITY = {
  dprCap: 2,
  dust: 22,
  dustLite: 10,
  confetti: 70,
  confettiJackpot: 110,
  confettiLite: 40,
  confettiJackpotLite: 60,
  slowFrameMs: 28,
  degradeAfter: 40,
};

const fxMode = (() => {
  try { return new URLSearchParams(location.search).get('fx') || 'auto'; } catch { return 'auto'; }
})();

const Perf = {
  lite: false,
  locked: fxMode === 'high',

  downgrade() {
    if (this.lite) return;
    this.lite = true;
    try { document.body.classList.add('lowfx'); } catch { /* нет body */ }
    // Уже созданные эффекты тоже урезаем: иначе пыль останется в прежнем объёме.
    try { Fx?.applyBudget?.(); } catch { /* Fx ещё не поднялся */ }
  },

  init() {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;
    if (fxMode === 'low' || reduced) this.downgrade();
  },

  dustCount() { return this.lite ? QUALITY.dustLite : QUALITY.dust; },

  confettiCount(jackpot) {
    if (this.lite) return jackpot ? QUALITY.confettiJackpotLite : QUALITY.confettiLite;
    return jackpot ? QUALITY.confettiJackpot : QUALITY.confetti;
  },
};

/* ─────────────────────────────— Telegram ────────────────────────────── */

const tg = (() => {
  try {
    const w = window.Telegram?.WebApp;
    return w && w.initData !== undefined ? w : null;
  } catch {
    return null;
  }
})();

const haptic = {
  tap() { try { tg?.HapticFeedback?.impactOccurred('light'); } catch { /* noop */ } },
  kick() { try { tg?.HapticFeedback?.impactOccurred('heavy'); } catch { /* noop */ } },
  win() { try { tg?.HapticFeedback?.notificationOccurred('success'); } catch { /* noop */ } },
  lose() { try { tg?.HapticFeedback?.notificationOccurred('error'); } catch { /* noop */ } },
};

/**
 * Высота приложения берётся у Telegram: в iOS-клиенте `100dvh` больше видимой
 * области (шапка и нижняя панель клиента), из-за чего нижняя часть игры
 * уезжала за экран — выглядело как «не прогрузилось».
 */
function applyTelegramViewport() {
  if (!tg) return;
  const root = document.documentElement;
  const height = Number(tg.viewportStableHeight || tg.viewportHeight || 0);
  if (height > 0) root.style.setProperty('--app-h', `${height}px`);
  const content = tg.contentSafeAreaInset;
  const safe = tg.safeAreaInset;
  if (content) {
    if (typeof content.top === 'number') root.style.setProperty('--safe-top', `${content.top}px`);
    if (typeof content.bottom === 'number') root.style.setProperty('--safe-bottom', `${content.bottom}px`);
  }
  if (safe && typeof safe.top === 'number') {
    root.style.setProperty('--safe-top', `${Math.max(Number(content?.top ?? 0), safe.top)}px`);
  }
}

function initTelegram() {
  if (!tg) return;
  try {
    tg.ready();
    tg.expand();
    if (tg.setHeaderColor) tg.setHeaderColor('#06040a');
    if (tg.setBackgroundColor) tg.setBackgroundColor('#06040a');
    if (tg.disableVerticalSwipes) tg.disableVerticalSwipes();
    if (tg.enableClosingConfirmation) tg.enableClosingConfirmation();
    applyTelegramViewport();
  } catch { /* старые клиенты */ }
}

/* ─────────────────────────────── Store ──────────────────────────────── */

const Store = {
  state: null,

  defaults() {
    return {
      balance: START_BALANCE,
      stake: 50,
      sound: true,
      spins: 0,
      best: 0,
      history: [],
      lastBonus: 0,
    };
  },

  load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      this.state = { ...this.defaults(), ...(parsed ?? {}) };
    } catch {
      this.state = this.defaults();
    }
    this.state.balance = Math.max(0, Number(this.state.balance) || 0);
    if (!Array.isArray(this.state.history)) this.state.history = [];
    return this.state;
  },

  save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state)); } catch { /* приватный режим */ }
  },

  spend(amount) {
    this.state.balance = Math.max(0, this.state.balance - amount);
    this.save();
  },

  earn(amount) {
    this.state.balance += amount;
    this.save();
  },
};

/* ─────────────────────────────── Sound ──────────────────────────────── */

const Sound = {
  ctx: null,
  master: null,
  enabled: true,
  _lastTick: 0,

  init() {
    if (this.ctx) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try { this.ctx = new Ctx({ latencyHint: 'interactive' }); } catch { this.ctx = new Ctx(); }
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.32;
    this.master.connect(this.ctx.destination);
  },

  resume() {
    this.init();
    if (this.ctx?.state === 'suspended') this.ctx.resume().catch(() => {});
  },

  /** Нота с точным временем старта: setTimeout под нагрузкой давал «плывущий» звук. */
  voice(freq, when, duration = 0.045, type = 'square', gain = 0.35) {
    if (!this.enabled || !this.ctx) return;
    const t = Math.max(when, this.ctx.currentTime);
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(60, freq * 0.72), t + duration);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(gain, t + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    osc.connect(env).connect(this.master);
    osc.start(t);
    osc.stop(t + duration + 0.02);
  },

  blip(freq, duration = 0.045, type = 'square', gain = 0.35) {
    if (!this.enabled) return;
    this.init();
    if (!this.ctx) return;
    this.voice(freq, this.ctx.currentTime, duration, type, gain);
  },

  tick(progress) {
    // Чем ближе к остановке, тем реже (и выше) тики.
    if (!this.enabled) return;
    this.init();
    if (!this.ctx) return;
    // Ограничение частоты: на быстром участке колесо пересекает сектор чаще,
    // чем 30 раз в секунду, и лишние ноты только грузят аудиопоток.
    if (this.ctx.currentTime - this._lastTick < 0.034) return;
    this._lastTick = this.ctx.currentTime;
    this.blip(1500 + rand(-90, 90) - progress * 300, 0.035, 'square', 0.16);
  },

  spinStart() {
    if (!this.enabled) return;
    this.init();
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.voice(180, t, 0.28, 'sawtooth', 0.22);
    this.voice(260, t + 0.07, 0.22, 'sawtooth', 0.16);
  },

  win(tier) {
    if (!this.enabled) return;
    this.init();
    if (!this.ctx) return;
    const notes = tier >= 3 ? [523.25, 659.25, 783.99, 1046.5, 1318.5] : [523.25, 659.25, 783.99];
    const t = this.ctx.currentTime + 0.01;
    notes.forEach((freq, i) => this.voice(freq, t + i * 0.07, 0.22, 'triangle', 0.3));
  },

  lose() {
    if (!this.enabled) return;
    this.init();
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.voice(160, t, 0.22, 'sawtooth', 0.2);
    this.voice(110, t + 0.09, 0.3, 'sine', 0.22);
  },

  jackpot() {
    if (!this.enabled) return;
    this.init();
    if (!this.ctx) return;
    const seq = [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98, 2093];
    const t = this.ctx.currentTime + 0.01;
    seq.forEach((freq, i) => this.voice(freq, t + i * 0.06, 0.3, 'triangle', 0.32));
    this.voice(261.63, t + 0.42, 0.9, 'sine', 0.25);
  },
};

/* ───────────────────────────────── Fx ───────────────────────────────── */

/** Полноэкранный canvas: фоновая пыль, конфетти, монеты, ударные волны. */
const Fx = {
  canvas: null,
  ctx: null,
  w: 0,
  h: 0,
  dpr: 1,
  dust: [],
  parts: [],
  waves: [],
  last: 0,
  raf: 0,
  slow: 0,
  reduced: false,
  dustSprite: null,
  coinSprite: null,
  bound: null,

  init() {
    this.canvas = $('fx');
    this.ctx = this.canvas.getContext('2d');
    this.reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;

    // Пылинка: мягкое золотое пятно. 64 px хватает на любой размер на экране.
    this.dustSprite = makeSprite(64, (g, size) => {
      const r = size / 2;
      const gr = g.createRadialGradient(r, r, 0, r, r, r);
      gr.addColorStop(0, 'rgba(255, 236, 186, 1)');
      gr.addColorStop(0.4, 'rgba(255, 220, 140, 0.55)');
      gr.addColorStop(1, 'rgba(255, 200, 90, 0)');
      g.fillStyle = gr;
      g.fillRect(0, 0, size, size);
    });

    // Монета: одним спрайтом рисуются все «деньги» в конфетти.
    this.coinSprite = makeSprite(64, (g, size) => {
      const c = size / 2;
      const r = c - 2;
      const gr = g.createRadialGradient(c - r * 0.35, c - r * 0.4, r * 0.1, c, c, r);
      gr.addColorStop(0, '#fff8dd');
      gr.addColorStop(0.5, '#f6c95c');
      gr.addColorStop(1, '#a8752a');
      g.fillStyle = gr;
      g.beginPath();
      g.arc(c, c, r, 0, TAU);
      g.fill();
      g.strokeStyle = 'rgba(90, 58, 14, 0.7)';
      g.lineWidth = 1.6;
      g.stroke();
    });

    this.resize();
    window.addEventListener('resize', () => this.resize(), { passive: true });

    this.dust = Array.from({ length: Perf.dustCount() }, () => this.spawnDust(true));
    this.bound = (t) => this.loop(t);
    document.addEventListener('visibilitychange', () => this.wake(), { passive: true });
    this.raf = requestAnimationFrame(this.bound);
  },

  /** iOS и Telegram сворачивают WebView — там нечего рисовать и греть батарею. */
  wake() {
    if (document.hidden) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.last = 0;
      return;
    }
    this.last = 0;
    if (!this.raf) this.raf = requestAnimationFrame(this.bound);
  },

  resize() {
    this.dpr = Math.min(window.devicePixelRatio || 1, QUALITY.dprCap);
    this.w = window.innerWidth;
    this.h = window.innerHeight;
    this.canvas.width = Math.floor(this.w * this.dpr);
    this.canvas.height = Math.floor(this.h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  },

  spawnDust(initial = false) {
    return {
      x: rand(0, this.w || window.innerWidth),
      y: initial ? rand(0, this.h || window.innerHeight) : (this.h || window.innerHeight) + 12,
      r: rand(0.6, 2.1),
      vy: rand(-0.16, -0.5),
      vx: rand(-0.12, 0.12),
      a: rand(0.15, 0.55),
      tw: rand(0, TAU),
      tws: rand(0.008, 0.03),
    };
  },

  /** Взрыв конфетти из точки (x, y) в CSS-пикселях. */
  burst(x, y, intensity = 1, jackpot = false) {
    if (this.reduced) return;
    const count = Math.round(Perf.confettiCount(jackpot) * intensity);
    for (let i = 0; i < count; i++) {
      const angle = rand(-Math.PI * 0.92, -Math.PI * 0.08);
      const speed = rand(4.5, 15) * (jackpot ? 1.25 : 1);
      const kind = Math.random() < (jackpot ? 0.62 : 0.42) ? 'coin' : 'shard';
      this.parts.push({
        kind,
        x, y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        g: rand(0.16, 0.3),
        drag: 0.988,
        size: kind === 'coin' ? rand(3.5, 7) : rand(3, 8),
        rot: rand(0, TAU),
        vr: rand(-0.22, 0.22),
        life: 1,
        fade: rand(0.006, 0.013),
        hue: jackpot ? rand(28, 52) : rand(36, 50),
        sparkle: Math.random() < 0.3,
      });
    }
    // Потолок: два джекпота подряд не должны копить тысячи частиц.
    const cap = Perf.lite ? 140 : 260;
    if (this.parts.length > cap) this.parts.splice(0, this.parts.length - cap);
    this.waves.push({ x, y, r: 10, life: 1 });
  },

  /** Пересобрать бюджет частиц после смены режима качества. */
  applyBudget() {
    const want = Perf.dustCount();
    if (this.dust.length > want) this.dust.length = want;
    const cap = Perf.lite ? 140 : 260;
    if (this.parts.length > cap) this.parts.splice(0, this.parts.length - cap);
  },

  /** Адаптивное качество: серия тяжёлых кадров — урезаем эффекты один раз. */
  watch(ms) {
    if (Perf.lite || Perf.locked) return;
    if (ms > QUALITY.slowFrameMs) this.slow += 1;
    else this.slow = Math.max(0, this.slow - 2);
    if (this.slow > QUALITY.degradeAfter) Perf.downgrade();
  },

  loop(t) {
    this.raf = 0;
    if (document.hidden) { this.last = 0; return; }
    // Дешёвый режим: пыль перерисовываем ~30 раз в секунду вместо 60.
    // На слабых Android это заметная экономия батареи, на глаз не отличить.
    if (Perf.lite && t - (this.drawnAt || 0) < 30) {
      this.raf = requestAnimationFrame(this.bound);
      return;
    }
    this.drawnAt = t;
    const ms = this.last ? t - this.last : 16.7;
    this.watch(ms);
    const dt = Math.min(2.6, ms / 16.67 || 1);
    this.last = t;

    const { ctx, w, h } = this;
    ctx.clearRect(0, 0, w, h);

    // пыль
    if (this.dust.length) {
      ctx.globalCompositeOperation = 'lighter';
      const sprite = this.dustSprite;
      for (const p of this.dust) {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.tw += p.tws * dt;
        if (p.y < -14 || p.x < -14 || p.x > w + 14) Object.assign(p, this.spawnDust());
        ctx.globalAlpha = clamp(p.a * (0.55 + 0.45 * Math.sin(p.tw)), 0, 1);
        const size = p.r * 10;
        ctx.drawImage(sprite, p.x - size / 2, p.y - size / 2, size, size);
      }
      ctx.globalAlpha = 1;
    }

    // ударные волны
    for (let i = this.waves.length - 1; i >= 0; i--) {
      const wv = this.waves[i];
      wv.r += 13 * dt;
      wv.life -= 0.022 * dt;
      if (wv.life <= 0) { this.waves.splice(i, 1); continue; }
      ctx.strokeStyle = `rgba(255, 226, 150, ${wv.life * 0.5})`;
      ctx.lineWidth = 3 * wv.life + 0.6;
      ctx.beginPath();
      ctx.arc(wv.x, wv.y, wv.r, 0, TAU);
      ctx.stroke();
    }

    // конфетти
    const coin = this.coinSprite;
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const p = this.parts[i];
      p.vy += p.g * dt;
      p.vx *= p.drag;
      p.vy *= p.drag;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rot += p.vr * dt;
      p.life -= p.fade * dt;
      if (p.life <= 0 || p.y > h + 40) { this.parts.splice(i, 1); continue; }

      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.globalAlpha = clamp(p.life, 0, 1);
      if (p.kind === 'coin') {
        // Вращение монеты — сплющивание спрайта, а не новый градиент.
        const squash = Math.abs(Math.cos(p.rot)) * 0.9 + 0.1;
        ctx.drawImage(coin, -p.size, -p.size * squash, p.size * 2, p.size * 2 * squash);
      } else {
        ctx.fillStyle = `hsl(${p.hue} 92% ${p.sparkle ? 82 : 62}%)`;
        ctx.fillRect(-p.size / 2, -p.size / 6, p.size, p.size / 3);
        if (p.sparkle) {
          ctx.globalAlpha = clamp(p.life, 0, 1) * 0.9;
          ctx.fillStyle = 'rgba(255,255,255,0.85)';
          ctx.fillRect(-0.7, -p.size * 0.6, 1.4, p.size * 1.2);
        }
      }
      ctx.restore();
    }

    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    this.raf = requestAnimationFrame(this.bound);
  },
};

/* ─────────────────────────────── Wheel ──────────────────────────────── */

/**
 * Колесо рисуется в canvas ОДИН раз (draw), а крутится CSS-трансформом на
 * обёртке .wheel-disc. Поэтому во время спина главный поток свободен: нет ни
 * одного вызова canvas-отрисовки на кадр.
 */
const Wheel = {
  canvas: null,
  ctx: null,
  disc: null,
  px: 0,
  rot: -0.6,
  highlight: -1,

  init() {
    this.canvas = $('wheel');
    this.ctx = this.canvas.getContext('2d');
    this.disc = $('wheelDisc');
    this.resize();
    this.setRot(this.rot);
  },

  resize() {
    // clientWidth, а не getBoundingClientRect: диск повёрнут CSS-трансформом,
    // и rect вернул бы bounding box повёрнутого квадрата (до 1.4× больше).
    const raw = this.canvas.clientWidth || this.canvas.offsetWidth || this.disc?.clientWidth || 320;
    const cssPx = Math.max(220, raw);
    const dpr = Math.min(window.devicePixelRatio || 1, QUALITY.dprCap);
    const px = Math.round(cssPx * dpr);
    if (px === this.px && this.canvas.width === px) return;
    this.px = px;
    this.canvas.width = px;
    this.canvas.height = px;
    this.draw(this.highlight);
  },

  setRot(rad) {
    this.rot = rad;
    if (this.disc) this.disc.style.transform = `rotate(${rad}rad)`;
  },

  /** Подсветка «выпавшего» сектора: вплавлена в битмап, живёт до нового спина. */
  highlightSector(index) {
    this.highlight = index;
    this.draw(index);
  },

  /** Сектор, который сейчас под указателем (указатель сверху). */
  sectorAtPointer() {
    const local = mod(-Math.PI / 2 - this.rot, TAU);
    return Math.floor(local / SECTOR_ANGLE) % SECTORS.length;
  },

  /**
   * Полная отрисовка колеса в битмап. `highlight` — индекс подсвеченного
   * сектора в локальных координатах колеса (диск повернёт CSS).
   */
  draw(highlight = -1) {
    const ctx = this.ctx;
    if (!ctx) return;
    const S = this.canvas.width;
    if (!S) return;
    // База (колесо без подсветки) рисуется один раз на размер: иначе
    // подсветка выигрыша стоила бы полной перерисовки на десятки мс и
    // подвешивала кадр ровно в момент остановки колеса.
    if (!this.base || this.base.width !== S) {
      this.base = document.createElement('canvas');
      this.base.width = S;
      this.base.height = S;
      this.paintBase(this.base.getContext('2d'), S);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, S, S);
    ctx.drawImage(this.base, 0, 0);
    if (highlight >= 0 && highlight < SECTORS.length) this.paintHighlight(highlight, S);
  },

  /** Всё статичное колесо — один раз в отдельный canvas. */
  paintBase(ctx, S) {
    const k = S / 760;
    const cx = S / 2;
    const cy = S / 2;
    const R = 330 * k;

    // Мягкая тень вокруг диска — раньше это был CSS drop-shadow на canvas,
    // который iOS пересчитывал на каждом кадре вращения.
    const shade = ctx.createRadialGradient(cx, cy, R * 0.98, cx, cy, R * 1.17);
    shade.addColorStop(0, 'rgba(0, 0, 0, 0.55)');
    shade.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = shade;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 1.17, 0, TAU);
    ctx.fill();

    // внешнее тёмное кольцо
    ctx.beginPath();
    ctx.arc(cx, cy, R + 22 * k, 0, TAU);
    ctx.fillStyle = '#0a060d';
    ctx.fill();

    // сектора
    for (let i = 0; i < SECTORS.length; i++) {
      const s = SECTORS[i];
      const tone = TONES[s.tone];
      const a0 = i * SECTOR_ANGLE;
      const a1 = a0 + SECTOR_ANGLE;

      const g = ctx.createRadialGradient(cx, cy, R * 0.18, cx, cy, R);
      g.addColorStop(0, tone.inner);
      g.addColorStop(1, tone.outer);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, R, a0, a1);
      ctx.closePath();
      ctx.fillStyle = g;
      ctx.fill();

      if (s.tone === 'jackpot' || s.tone === 'rich') {
        ctx.save();
        ctx.clip();
        const gg = ctx.createRadialGradient(cx, cy, R * 0.4, cx, cy, R);
        gg.addColorStop(0, 'rgba(246, 201, 92, 0)');
        gg.addColorStop(1, s.tone === 'jackpot' ? 'rgba(255, 122, 61, 0.42)' : 'rgba(246, 201, 92, 0.22)');
        ctx.fillStyle = gg;
        ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
        ctx.restore();
      }

      // разделитель
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(a0) * R, cy + Math.sin(a0) * R);
      ctx.strokeStyle = 'rgba(246, 201, 92, 0.28)';
      ctx.lineWidth = 1.6 * k;
      ctx.stroke();

      // текст: иконка и множитель вдоль радиуса
      const mid = a0 + SECTOR_ANGLE / 2;
      // На левой половине подписи переворачиваем, иначе читаются вверх ногами.
      const flip = Math.cos(mid) < 0;
      const dir = flip ? -1 : 1;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(flip ? mid + Math.PI : mid);
      ctx.textBaseline = 'middle';

      ctx.textAlign = 'center';
      ctx.font = `${Math.round(46 * k)}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;
      ctx.fillText(s.icon, dir * R * 0.74, 0);

      ctx.font = `700 ${Math.round(40 * k)}px Cinzel, Georgia, serif`;
      ctx.fillStyle = tone.text;
      ctx.shadowColor = 'rgba(0,0,0,0.55)';
      ctx.shadowBlur = 8 * k;
      ctx.fillText(s.mult > 0 ? `×${s.mult}` : '—', dir * R * 0.44, 0);
      ctx.restore();
    }

    // золотой обод
    const rim = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
    rim.addColorStop(0, '#ffeec0');
    rim.addColorStop(0.32, '#f6c95c');
    rim.addColorStop(0.55, '#a8752a');
    rim.addColorStop(0.78, '#f6c95c');
    rim.addColorStop(1, '#6d4a13');
    ctx.beginPath();
    ctx.arc(cx, cy, R + 7 * k, 0, TAU);
    ctx.lineWidth = 14 * k;
    ctx.strokeStyle = rim;
    ctx.shadowColor = 'rgba(246, 201, 92, 0.55)';
    ctx.shadowBlur = 26 * k;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // заклёпки на ободе
    for (let i = 0; i < SECTORS.length; i++) {
      const a = i * SECTOR_ANGLE;
      const px = cx + Math.cos(a) * (R + 7 * k);
      const py = cy + Math.sin(a) * (R + 7 * k);
      const pg = ctx.createRadialGradient(px - 2 * k, py - 2 * k, 0, px, py, 6 * k);
      pg.addColorStop(0, '#fff8dd');
      pg.addColorStop(0.55, '#f6c95c');
      pg.addColorStop(1, '#8a5c1c');
      ctx.beginPath();
      ctx.arc(px, py, 5.2 * k, 0, TAU);
      ctx.fillStyle = pg;
      ctx.fill();
    }

    // ступица
    const hubR = R * 0.235;
    const hub = ctx.createRadialGradient(cx - hubR * 0.3, cy - hubR * 0.4, hubR * 0.1, cx, cy, hubR);
    hub.addColorStop(0, '#2a1c0c');
    hub.addColorStop(0.55, '#120c14');
    hub.addColorStop(1, '#07050a');
    ctx.beginPath();
    ctx.arc(cx, cy, hubR, 0, TAU);
    ctx.fillStyle = hub;
    ctx.fill();
    ctx.lineWidth = 3 * k;
    ctx.strokeStyle = 'rgba(246, 201, 92, 0.85)';
    ctx.shadowColor = 'rgba(246, 201, 92, 0.6)';
    ctx.shadowBlur = 18 * k;
    ctx.stroke();
    ctx.shadowBlur = 0;

    ctx.beginPath();
    ctx.arc(cx, cy, hubR * 0.62, 0, TAU);
    ctx.strokeStyle = 'rgba(246, 201, 92, 0.30)';
    ctx.lineWidth = 1.4 * k;
    ctx.stroke();

    const crown = ctx.createLinearGradient(cx, cy - hubR * 0.6, cx, cy + hubR * 0.6);
    crown.addColorStop(0, '#fff6d8');
    crown.addColorStop(0.5, '#f6c95c');
    crown.addColorStop(1, '#a8752a');
    ctx.font = `${Math.round(hubR * 0.86)}px "Apple Color Emoji","Segoe UI Emoji",serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = crown;
    ctx.fillText('♛', cx, cy + hubR * 0.04);
  },

  /** Подсветка выигравшего сектора поверх базы: один градиент, без перерисовки. */
  paintHighlight(highlight, S) {
    const ctx = this.ctx;
    const k = S / 760;
    const cx = S / 2;
    const cy = S / 2;
    const R = 330 * k;
    const a0 = highlight * SECTOR_ANGLE;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, R, a0, a0 + SECTOR_ANGLE);
    ctx.closePath();
    ctx.clip();
    const hg = ctx.createRadialGradient(cx, cy, R * 0.15, cx, cy, R);
    hg.addColorStop(0, 'rgba(255, 246, 216, 0.10)');
    hg.addColorStop(0.65, 'rgba(255, 226, 150, 0.42)');
    hg.addColorStop(1, 'rgba(246, 201, 92, 0.55)');
    ctx.fillStyle = hg;
    ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
    ctx.restore();
  },
};

/* ──────────────────────────────── Ticker ────────────────────────────── */

/** Соцдоказательство: строка «кто-то только что выиграл». Декоративная. */
const Ticker = {
  names: ['Алексей', 'Марина', 'Кот_777', 'Игрок', 'Даша', 'Роман', 'Ночной', 'Вика', 'Макс', 'Сова'],
  el: null,
  timer: null,

  start() {
    this.el = $('tickerText');
    if (!this.el) return;
    this.timer = setInterval(() => this.next(), 4400);
  },

  next() {
    const el = this.el;
    if (!el) return;
    el.classList.add('ticker__text--out');
    setTimeout(() => {
      el.innerHTML = this.build();
      el.classList.remove('ticker__text--out');
      el.classList.add('ticker__text--in');
      requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('ticker__text--in')));
    }, 280);
  },

  build() {
    const name = this.names[Math.floor(Math.random() * this.names.length)];
    const winners = SECTORS.filter((s) => s.mult > 0);
    const pick = winners[Math.floor(Math.random() * winners.length)];
    const bet = 10 * (1 + Math.floor(Math.random() * 50));
    const sum = Math.round(bet * pick.mult);
    return `${name}: <b>×${pick.mult}</b> · +${fmt(sum)}`;
  },
};

/* ──────────────────────────────── Game ──────────────────────────────── */

const Game = {
  spinning: false,
  stake: 50,
  lastPointerSector: -1,
  balanceView: START_BALANCE,
  balanceAnim: 0,
  _kickAt: 0,

  init() {
    Store.load();
    this.stake = clamp(Store.state.stake, STAKES[0], STAKES[STAKES.length - 1]);
    Sound.enabled = Store.state.sound !== false;
    this.balanceView = Store.state.balance;

    $('soundIcon').textContent = Sound.enabled ? '🔊' : '🔇';

    this.renderStakes();
    this.renderWallet(true);
    this.renderHistory();
    this.updateSpinState();

    $('spin').addEventListener('click', () => this.spin());
    $('sound').addEventListener('click', () => this.toggleSound());
    $('bonusBtn').addEventListener('click', () => this.claimBonus());

    // тап по колесу — тоже крутить
    $('wheel').addEventListener('click', () => this.spin());

    this.maybeOfferBonus();
  },

  /* ── интерфейс ── */

  renderStakes() {
    const box = $('stakes');
    box.innerHTML = '';
    for (const value of STAKES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'stake' + (value === this.stake ? ' stake--on' : '');
      btn.textContent = fmt(value);
      btn.dataset.stake = String(value);
      btn.addEventListener('click', () => {
        if (this.spinning) return;
        this.stake = value;
        Store.state.stake = value;
        Store.save();
        haptic.tap();
        this.renderStakes();
        this.updateSpinState();
      });
      box.appendChild(btn);
    }
  },

  renderWallet(instant = false) {
    const el = $('balance');
    const target = Store.state.balance;
    if (instant) {
      this.balanceView = target;
      el.textContent = fmt(target);
      return;
    }
    const from = this.balanceView;
    const start = performance.now();
    const dur = 520;
    cancelAnimationFrame(this.balanceAnim);
    const step = (now) => {
      const t = clamp((now - start) / dur, 0, 1);
      this.balanceView = from + (target - from) * easeOutCubic(t);
      el.textContent = fmt(this.balanceView);
      if (t < 1) this.balanceAnim = requestAnimationFrame(step);
      else this.balanceView = target;
    };
    this.balanceAnim = requestAnimationFrame(step);
    const wallet = $('wallet');
    wallet.classList.add('wallet--pop');
    setTimeout(() => wallet.classList.remove('wallet--pop'), 190);
  },

  renderHistory() {
    const box = $('history');
    box.innerHTML = '';
    for (const item of Store.state.history.slice(0, 8)) {
      const el = document.createElement('span');
      el.className = 'history__item'
        + (item.mult >= 10 ? ' history__item--jackpot' : item.mult > 0 ? ' history__item--win' : '');
      el.textContent = item.mult > 0 ? `×${item.mult}` : '0';
      box.appendChild(el);
    }
    const spins = $('statSpins');
    const best = $('statBest');
    if (spins) spins.textContent = fmt(Store.state.spins);
    if (best) best.textContent = fmt(Store.state.best);
  },

  updateSpinState() {
    const btn = $('spin');
    const poor = Store.state.balance < this.stake;
    btn.disabled = this.spinning || poor;
    $('spinLabel').textContent = this.spinning ? 'КРУТИМ…' : poor ? 'МАЛО МОНЕТ' : 'КРУТИТЬ';

    for (const el of document.querySelectorAll('.stake')) {
      const value = Number(el.dataset.stake);
      el.classList.toggle('stake--off', !this.spinning && Store.state.balance < value);
    }
    $('stakes').classList.toggle('stakes--locked', this.spinning);
    if (!(this._payoutUntil > Date.now())) {
      $('readoutSub').textContent = poor ? 'нужен бонус' : `ставка ${fmt(this.stake)}`;
    }
  },

  toggleSound() {
    Sound.enabled = !Sound.enabled;
    Store.state.sound = Sound.enabled;
    Store.save();
    $('soundIcon').textContent = Sound.enabled ? '🔊' : '🔇';
    if (Sound.enabled) { Sound.resume(); Sound.blip(880, 0.08, 'triangle', 0.25); }
    this.toast(Sound.enabled ? 'Звук включён' : 'Звук выключен');
  },

  toast(text) {
    const el = $('toast');
    el.textContent = text;
    el.classList.add('toast--on');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => el.classList.remove('toast--on'), 1800);
  },

  /** Строка под множителем: сумма выигрыша на пару секунд. */
  showPayout(amount) {
    const el = $('readoutSub');
    if (!el) return;
    el.textContent = `+${fmt(amount)}`;
    el.classList.add('readout__sub--win');
    this._payoutUntil = Date.now() + 2600;
    clearTimeout(this._payoutTimer);
    this._payoutTimer = setTimeout(() => {
      el.classList.remove('readout__sub--win');
      this.updateSpinState();
    }, 2600);
  },

  /* ── бонус ── */

  maybeOfferBonus() {
    const { balance, lastBonus } = Store.state;
    const ready = Date.now() - Number(lastBonus || 0) > BONUS_COOLDOWN_MS;
    $('bonus').hidden = !(ready && balance < STAKES[0]);
  },

  claimBonus() {
    Store.state.lastBonus = Date.now();
    Store.earn(BONUS_AMOUNT);
    Store.save();
    $('bonus').hidden = true;
    this.renderWallet();
    this.renderStakes();
    this.updateSpinState();
    haptic.win();
    Sound.win(2);
    const rect = $('wheel').getBoundingClientRect();
    Fx.burst(rect.left + rect.width / 2, rect.top + rect.height / 2, 1.1);
    this.toast(`+${fmt(BONUS_AMOUNT)} бонусных монет`);
  },

  /* ── основной цикл ── */

  pickSector() {
    const total = SECTORS.reduce((sum, s) => sum + s.w, 0);
    let roll = Math.random() * total;
    for (let i = 0; i < SECTORS.length; i++) {
      roll -= SECTORS[i].w;
      if (roll <= 0) return i;
    }
    return SECTORS.length - 1;
  },

  /** Тик на границе сектора + микро-подскок колеса. */
  onSectorChange(progress) {
    this.lastPointerSector = Wheel.sectorAtPointer();
    Sound.tick(progress);
    const now = performance.now();
    if (now - this._kickAt < 100) return;
    this._kickAt = now;
    const holder = $('wheelHolder');
    if (!holder || Perf.lite || typeof holder.animate !== 'function') return;
    // WAAPI живёт на компоновщике: в отличие от inline-style + offsetWidth,
    // не вызывает пересчёт макета посреди анимации.
    holder.animate(
      [{ transform: 'scale(1.012)' }, { transform: 'scale(1)' }],
      { duration: 90, easing: 'ease-out' },
    );
  },

  async spin() {
    if (this.spinning) return;
    if (Store.state.balance < this.stake) {
      this.maybeOfferBonus();
      if ($('bonus').hidden) this.toast('Не хватает монет — ставь меньше');
      else $('bonus').hidden = false;
      haptic.lose();
      return;
    }

    Sound.resume();
    this.spinning = true;
    this.updateSpinState();
    Store.spend(this.stake);
    Store.state.spins += 1;
    Store.save();
    this.renderWallet();
    Sound.spinStart();
    haptic.kick();

    const index = this.pickSector();
    const target = SECTORS[index];

    // Снимаем подсветку прошлого спина — одна перерисовка битмапа.
    if (Wheel.highlight >= 0) Wheel.highlightSector(-1);

    // Угол, при котором центр сектора смотрит вверх, с дрожанием внутри сектора.
    const jitter = rand(-0.38, 0.38) * SECTOR_ANGLE;
    const desired = mod(-Math.PI / 2 - (index + 0.5) * SECTOR_ANGLE + jitter, TAU);
    const current = mod(Wheel.rot, TAU);
    const turns = 5 + Math.floor(Math.random() * 3);
    const delta = mod(desired - current, TAU) + turns * TAU;

    const duration = rand(4600, 5800);
    const from = Wheel.rot;
    const to = from + delta;

    // Само вращение — CSS-анимация на компоновщике: плавность не зависит от
    // того, занят ли главный поток тиками и конфетти.
    const anim = Wheel.disc?.animate
      ? Wheel.disc.animate(
        [{ transform: `rotate(${from}rad)` }, { transform: `rotate(${to}rad)` }],
        { duration, easing: 'cubic-bezier(0.16, 0.86, 0.3, 1)', fill: 'forwards' },
      )
      : null;

    this.lastPointerSector = Wheel.sectorAtPointer();

    await new Promise((resolve) => {
      if (!anim) {
        // Запасной путь для старых WebView без WAAPI.
        const startTime = performance.now();
        const frame = (now) => {
          const t = clamp((now - startTime) / duration, 0, 1);
          Wheel.setRot(from + delta * easeOutQuint(t));
          if (Wheel.sectorAtPointer() !== this.lastPointerSector) this.onSectorChange(t);
          if (t < 1) requestAnimationFrame(frame);
          else resolve();
        };
        requestAnimationFrame(frame);
        return;
      }
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      anim.addEventListener('finish', finish, { once: true });
      anim.addEventListener('cancel', finish, { once: true });
      const tick = () => {
        const t = clamp((anim.currentTime || 0) / duration, 0, 1);
        Wheel.rot = from + delta * easeOutQuint(t);
        if (Wheel.sectorAtPointer() !== this.lastPointerSector) this.onSectorChange(t);
        if (!done) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    // Анимация закончилась — фиксируем точный угол и убираем WAAPI-эффект,
    // иначе следующий спин начнётся с чужого transform.
    Wheel.setRot(to);
    try { anim?.cancel(); } catch { /* уже снята */ }

    this.spinning = false;
    this.settle(target);
  },

  settle(sector) {
    const win = Math.round(this.stake * sector.mult);
    const index = SECTORS.indexOf(sector);
    // Подсветка вплавлена в битмап: одна перерисовка вместо 70 кадров пульсации.
    if (index >= 0) Wheel.highlightSector(index);
    Store.state.history.unshift({ mult: sector.mult, ts: Date.now() });
    Store.state.history = Store.state.history.slice(0, 20);
    if (win > Store.state.best) Store.state.best = win;

    const multEl = $('readoutMult');
    const holder = $('wheelHolder');

    if (win > 0) {
      Store.earn(win);
      multEl.textContent = `×${sector.mult}`;
      multEl.classList.remove('readout__mult--miss');
      multEl.classList.add('readout__mult--bump');
      setTimeout(() => multEl.classList.remove('readout__mult--bump'), 650);

      const rect = $('wheel').getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;

      if (sector.mult >= 10) {
        Sound.jackpot();
        Fx.burst(cx, cy, 1.5, true);
        holder.classList.add('wheel-holder--kick');
        setTimeout(() => holder.classList.remove('wheel-holder--kick'), 420);
        setTimeout(() => Fx.burst(cx, cy * 0.7, 1.1, true), 220);
        haptic.win();
        this.showPayout(win);
      } else if (sector.mult >= 3) {
        Sound.win(3);
        Fx.burst(cx, cy, 1.1);
        haptic.win();
        this.showPayout(win);
      } else {
        Sound.win(1);
        Fx.burst(cx, cy, 0.62);
        haptic.tap();
        this.showPayout(win);
      }
    } else {
      multEl.textContent = 'МИМО';
      multEl.classList.add('readout__mult--miss', 'readout__mult--bump');
      setTimeout(() => {
        multEl.classList.remove('readout__mult--bump');
      }, 650);
      Sound.lose();
      haptic.lose();
      holder.animate?.(
        [{ transform: 'translateX(0)' }, { transform: 'translateX(-7px)' }, { transform: 'translateX(7px)' }, { transform: 'translateX(0)' }],
        { duration: 260, easing: 'ease-in-out' },
      );
    }

    this.renderWallet();
    this.renderHistory();
    this.renderStakes();
    this.updateSpinState();
    this.maybeOfferBonus();

    if (Store.state.balance < STAKES[0]) {
      setTimeout(() => { if (Store.state.balance < STAKES[0]) $('bonus').hidden = false; }, 900);
    }
  },
};

/* ──────────────────────────────── старт ─────────────────────────────── */

// Отладочная ручка: удобно дергать состояние из консоли и из tools/devshot.mjs.
if (typeof window !== 'undefined') {
  window.__fortuna = { Game, Wheel, Fx, Sound, Store, Perf, SECTORS, Ticker, QUALITY };
}

function boot() {
  Perf.init();
  initTelegram();
  Fx.init();
  Wheel.init();
  Game.init();
  Ticker.start();
  if (tg?.onEvent) {
    tg.onEvent('viewportChanged', () => {
      applyTelegramViewport();
      Wheel.resize();
      Fx.resize();
    });
  }
  // тёплая подсветка после загрузки
  setTimeout(() => $('wheelHolder')?.classList.add('wheel-holder--kick'), 260);
  setTimeout(() => $('wheelHolder')?.classList.remove('wheel-holder--kick'), 700);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
