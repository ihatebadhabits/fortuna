/**
 * ДУРАК — клиент: лобби, приглашение по ссылке, стол и ходы.
 *
 * Связь между телефонами — Supabase Edge Function: клиент присылает намерение
 * и подписанный Telegram initData, сервер проверяет ход движком и возвращает
 * только вид своего места. Состояние партии живёт в базе, поэтому игра
 * переживает закрытие вкладки и её нельзя «подсмотреть» из браузера.
 *
 * Чем платим: нет websocket-пушей — состояние обновляется опросом раз в 2
 * секунды (для пошаговой игры этого достаточно).
 */

import { viewHints, createGame, viewFor, applyAction, replayLog, RuleError, RANK_LABEL, SUITS, beats, sameCard } from './engine.js'
import { SUPABASE_URL, SUPABASE_ANON, GAME_BOT } from './config.js'

const $ = (id) => document.getElementById(id)
const tg = (() => {
  try {
    const app = window.Telegram?.WebApp
    return app && app.initData !== undefined ? app : null
  } catch { return null }
})()

const isRed = (card) => card.s === 1 || card.s === 2
const cardText = (card) => `${RANK_LABEL[card.r]}${SUITS[card.s]}`
const key = (card) => (card ? `${card.r}:${card.s}` : '')
const randomSeed = () => Math.floor(Math.random() * 0x7fffffff)

/* ── звук и тактильная отдача ───────────────────────────────────────── */

/**
 * Звук синтезируем на WebAudio: никаких файлов, ничего не грузится по сети.
 * Контекст создаётся только после первого касания — этого требует iOS.
 */
const Sound = {
  ctx: null,
  enabled: true,

  init() {
    if (this.ctx) return
    const Ctx = window.AudioContext || window.webkitAudioContext
    if (!Ctx) return
    this.ctx = new Ctx({ latencyHint: 'interactive' })
  },

  resume() {
    this.init()
    if (this.ctx?.state === 'suspended') this.ctx.resume().catch(() => {})
  },

  blip(freq, duration = 0.06, type = 'triangle', gain = 0.18) {
    if (!this.enabled) return
    this.init()
    if (!this.ctx) return
    const t = this.ctx.currentTime
    const osc = this.ctx.createOscillator()
    const env = this.ctx.createGain()
    osc.type = type
    osc.frequency.setValueAtTime(freq, t)
    env.gain.setValueAtTime(0.0001, t)
    env.gain.linearRampToValueAtTime(gain, t + 0.006)
    env.gain.exponentialRampToValueAtTime(0.0001, t + duration)
    osc.connect(env).connect(this.ctx.destination)
    osc.start(t)
    osc.stop(t + duration + 0.02)
  },

  card() { this.blip(320, 0.05, 'triangle', 0.14) },
  beat() { this.blip(520, 0.07, 'square', 0.12) },
  take() { this.blip(150, 0.16, 'sawtooth', 0.16) },
  win() {
    ;[523, 659, 784].forEach((freq, index) => {
      setTimeout(() => this.blip(freq, 0.2, 'triangle', 0.2), index * 90)
    })
  },
  lose() {
    this.blip(220, 0.2, 'sine', 0.18)
    setTimeout(() => this.blip(150, 0.3, 'sine', 0.16), 120)
  },
}

const haptic = {
  tap() { try { tg?.HapticFeedback?.impactOccurred('light') } catch { /* старые клиенты */ } },
  kick() { try { tg?.HapticFeedback?.impactOccurred('heavy') } catch { /* старые клиенты */ } },
  win() { try { tg?.HapticFeedback?.notificationOccurred('success') } catch { /* старые клиенты */ } },
  lose() { try { tg?.HapticFeedback?.notificationOccurred('error') } catch { /* старые клиенты */ } },
}

const App = {
  room: '',
  mode: 'online',
  game: null,
  hotSeat: 0,
  seat: 0,
  snapshot: null,
  initData: '',
  selected: null,
  target: null,
  online: false,
  pollTimer: null,

  /* ── запуск ── */

  init() {
    if (tg) {
      try {
        tg.ready()
        tg.expand()
        if (tg.setHeaderColor) tg.setHeaderColor('#07050c')
        if (tg.setBackgroundColor) tg.setBackgroundColor('#07050c')
        if (tg.disableVerticalSwipes) tg.disableVerticalSwipes()
      } catch { /* старые клиенты */ }
      const height = Number(tg.viewportStableHeight || tg.viewportHeight || 0)
      if (height > 0) document.documentElement.style.setProperty('--app-h', `${height}px`)
      tg.onEvent?.('viewportChanged', () => {
        const h = Number(tg.viewportStableHeight || tg.viewportHeight || 0)
        if (h > 0) document.documentElement.style.setProperty('--app-h', `${h}px`)
      })
    }

    $('create').addEventListener('click', () => this.createRoom())
    $('find').addEventListener('click', () => this.toggleFind())
    $('hotseat').addEventListener('click', () => this.startHotseat())
    $('passBtn').addEventListener('click', () => this.hidePass())
    $('share').addEventListener('click', () => this.share())
    $('copy').addEventListener('click', () => this.copyLink())
    $('inviteClose').addEventListener('click', () => { $('invite').hidden = true })
    $('again').addEventListener('click', () => this.rematch())
    $('logBtn').addEventListener('click', () => {
      this.renderLog(this.snapshot)
      $('logsheet').hidden = false
    })
    $('logClose').addEventListener('click', () => { $('logsheet').hidden = true })
    $('topBtn').addEventListener('click', () => this.openTop())
    $('topClose').addEventListener('click', () => { $('topsheet').hidden = true })
    $('replayBtn').addEventListener('click', () => this.openReplay())
    $('replayClose').addEventListener('click', () => { $('replay').hidden = true })
    $('replayPrev').addEventListener('click', () => this.renderReplay(this.replayIndex - 1))
    $('replayNext').addEventListener('click', () => this.renderReplay(this.replayIndex + 1))

    // Escape закрывает верхний открытый лист — привычно для клавиатуры.
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      for (const id of ['logsheet', 'topsheet', 'replay', 'pass']) {
        const sheet = $(id)
        if (sheet && !sheet.hidden) { sheet.hidden = true; return }
      }
    })
    this.sound = localStorage.getItem('durak.sound') !== '0'
    Sound.enabled = this.sound
    $('soundIcon').textContent = this.sound ? '🔊' : '🔇'
    $('sound').addEventListener('click', () => this.toggleSound())

    this.deckSize = Number(localStorage.getItem('durak.deck')) === 52 ? 52 : 36
    for (const button of document.querySelectorAll('.deck-btn[data-deck]')) {
      button.addEventListener('click', () => {
        this.deckSize = Number(button.dataset.deck) === 52 ? 52 : 36
        localStorage.setItem('durak.deck', String(this.deckSize))
        this.renderDeckChoice()
      })
    }
    this.renderDeckChoice()
    this.playersCount = Number(localStorage.getItem('durak.players')) || 2
    for (const button of document.querySelectorAll('[data-players]')) {
      button.addEventListener('click', () => {
        this.playersCount = Number(button.dataset.players) || 2
        localStorage.setItem('durak.players', String(this.playersCount))
        this.renderPlayersChoice()
      })
    }
    this.renderPlayersChoice()
    for (const button of document.querySelectorAll('.act')) {
      button.addEventListener('click', () => this.act(button.dataset.act))
    }

    // В Telegram initData подписан ботом; вне Telegram вход запрещён.
    // window.__durakInitData — только для тестов: подпись генерирует сервер.
    this.initData = window.__durakInitData || tg?.initData || ''
    if (this.initData) this.loadStats()

    const params = new URLSearchParams(location.search)
    const room = (params.get('room') ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

    if (room.length >= 4) {
      this.room = room
      this.joinRoom()
      return
    }

    if (!SUPABASE_URL || !SUPABASE_ANON) {
      $('lobbyError').textContent = 'Онлайн не настроен: нет ключей Supabase.'
    } else if (!this.initData) {
      $('lobbyError').textContent = 'Откройте игру из Telegram — без входа за стол не пустят.'
    }
  },

  /* ── комната ── */

  /** Подсветить выбранную колоду: 36 или 52 карты. */
  renderDeckChoice() {
    for (const button of document.querySelectorAll('.deck-btn[data-deck]')) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.deck) === this.deckSize))
    }
  },

  /** Подсветить число игроков за столом. */
  renderPlayersChoice() {
    for (const button of document.querySelectorAll('[data-players]')) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.players) === this.playersCount))
    }
  },

  /* ── hot-seat: двое за одним телефоном ── */

  /**
   * Локальная игра без сервера: состояние считает тот же движок прямо в
   * браузере, а перед ходом второго игрока показываем заслонку «передай
   * телефон», чтобы карты не увидели раньше времени.
   */
  startHotseat() {
    this.mode = 'hotseat'
    this.game = createGame({ seed: randomSeed(), deckSize: this.deckSize })
    this.hotSeat = this.game.attacker
    $('lobby').hidden = true
    $('invite').hidden = true
    this.showPass()
    this.render()
  },

  showPass() {
    $('passTitle').textContent = `Ход игрока ${this.hotSeat + 1}`
    $('pass').hidden = false
    $('passBtn').focus()
  },

  hidePass() {
    $('pass').hidden = true
    this.render()
  },

  /** Кто должен действовать следующим: защитник, пока есть некрытые карты. */
  nextActor(state) {
    if (state.phase !== 'play') return null
    if ((state.table ?? []).length === 0) return state.attacker
    return state.table.every((slot) => slot.d) ? state.attacker : 1 - state.attacker
  },

  submitHotseat(action) {
    if (!this.game || this.game.phase !== 'play') return false
    try {
      this.game = applyAction(this.game, this.hotSeat, action)
    } catch (error) {
      this.toast(error instanceof RuleError ? error.message : 'Так ходить нельзя')
      return false
    }
    const next = this.nextActor(this.game)
    if (next !== null && next !== this.hotSeat) {
      this.hotSeat = next
      this.showPass()
    }
    if (action.type === 'take') { Sound.take(); haptic.kick() }
    else if (action.type === 'beat') { Sound.beat(); haptic.tap() }
    else { Sound.card(); haptic.tap() }
    this.render()
    return true
  },

  async createRoom() {
    if (!this.initData) {
      $('lobbyError').textContent = 'Откройте игру из Telegram — без входа за стол не пустят.'
      return
    }
    $('lobbyError').textContent = ''
    $('create').disabled = true
    try {
      const data = await this.api('create', { seed: randomSeed(), deckSize: this.deckSize, players: this.playersCount })
      this.room = data.roomId
      this.seat = data.seat
      const url = new URL(location.href)
      url.searchParams.set('room', this.room)
      history.replaceState(null, '', url)
      $('lobby').hidden = true
      this.showInvite()
      this.adopt(data.view)
      this.startPolling()
    } catch (error) {
      $('lobbyError').textContent = error.status === 401
        ? 'Откройте игру из Telegram — без входа за стол не пустят.'
        : error.message
    } finally {
      $('create').disabled = false
    }
  },

  /**
   * Быстрый подбор: сервер сводит нас с игроком близкого рейтинга. Пока ждём —
   * опрашиваем раз в 2 секунды; повторное нажатие отменяет поиск.
   */
  async toggleFind() {
    if (!this.initData) {
      $('lobbyError').textContent = 'Откройте игру из Telegram — без входа за стол не пустят.'
      return
    }
    if (this.finding) {
      this.finding = false
      $('find').textContent = 'Найти соперника'
      await this.api('cancel').catch(() => {})
      return
    }
    this.finding = true
    $('find').textContent = 'Ищу соперника… (нажмите, чтобы отменить)'
    $('lobbyError').textContent = ''
    while (this.finding) {
      try {
        const data = await this.api('find', { rating: this.stats?.rating ?? 1000 })
        if (data.matched) {
          this.finding = false
          this.room = data.roomId
          const url = new URL(location.href)
          url.searchParams.set('room', this.room)
          history.replaceState(null, '', url)
          $('lobby').hidden = true
          await this.joinRoom()
          return
        }
      } catch (error) {
        this.finding = false
        $('lobbyError').textContent = error.message
        $('find').textContent = 'Найти соперника'
        return
      }
      await this.sleep(2000)
    }
  },

  showInvite() {
    $('inviteCode').textContent = this.room.toUpperCase()
    $('invite').hidden = false
  },

  /** Приглашение — deep link в бота: друг попадает сразу за стол. */
  inviteLink() {
    if (GAME_BOT) return `https://t.me/${GAME_BOT}?startapp=durak_${this.room}`
    const url = new URL(location.href)
    url.searchParams.set('room', this.room)
    return url.toString()
  },

  share() {
    const link = this.inviteLink()
    const text = 'Играем в дурака? Открой ссылку — сядешь напротив.'
    const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`
    if (tg?.openTelegramLink) {
      try { tg.openTelegramLink(shareUrl); return } catch { /* откроем окном */ }
    }
    window.open(shareUrl, '_blank')
  },

  async copyLink() {
    const link = this.inviteLink()
    try {
      await navigator.clipboard.writeText(link)
      this.toast('Ссылка скопирована')
    } catch {
      this.toast(link)
    }
  },

  /* ── стол и связь ── */

  /** Вход за стол по ссылке: id комнаты уже в адресе. */
  async joinRoom() {
    $('lobby').hidden = true
    this.setStatus('Подключаюсь к столу…')
    try {
      const data = await this.api('join', { room: this.room })
      this.seat = data.seat
      this.adopt(data.view)
      if ((data.view.seated ?? 1) < 2) this.showInvite()
      else $('invite').hidden = true
      this.startPolling()
    } catch (error) {
      this.fail(error)
    }
  },

  /** Один вход к серверу: намерение + подпись Telegram, ответ — свой вид. */
  async api(op, payload = {}) {
    if (!this.initData) {
      const error = new Error('Откройте игру из Telegram — без входа за стол не пустят.')
      error.status = 401
      throw error
    }
    // Шлюз изредка отдаёт 200 с пустым телом (видели на быстрых сериях ходов):
    // один повтор лечит это без участия игрока.
    let lastError = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(`${SUPABASE_URL}/functions/v1/durak`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            apikey: SUPABASE_ANON,
            authorization: `Bearer ${SUPABASE_ANON}`,
          },
          body: JSON.stringify({ op, initData: this.initData, ...payload }),
        })
        const text = await response.text()
        let data = null
        try { data = text === '' ? null : JSON.parse(text) } catch { data = null }

        if (response.ok && data === null) {
          lastError = new Error('Пустой ответ сервера, пробую ещё раз')
          lastError.status = 0
          await this.sleep(250)
          continue
        }
        if (!response.ok) {
          const error = new Error(data?.error || `Сервер ответил ${response.status}`)
          error.status = response.status
          throw error
        }
        return data
      } catch (error) {
        lastError = error
        if (error.status && error.status >= 400) throw error
        await this.sleep(250)
      }
    }
    throw lastError ?? new Error('Сервер недоступен')
  },

  /**
   * Долгий опрос: сервер держит запрос до 12 с и отвечает сразу, как только
   * версия комнаты изменилась. Ход соперника приходит почти мгновенно, без
   * лишних запросов каждые две секунды.
   */
  startPolling() {
    clearInterval(this.tickTimer)
    this.tickTimer = setInterval(() => this.tick(), 1000)
    this.polling = true
    if (!this.loopStarted) {
      this.loopStarted = true
      this.pollLoop()
    }
  },

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  },

  async pollLoop() {
    while (this.polling) {
      if (document.hidden) {
        await this.sleep(1500)
        continue
      }
      try {
        const since = this.snapshot?.version ?? 0
        const data = await this.api('wait', { room: this.room, sinceVersion: since, waitMs: 12000 })
        if (!this.snapshot || data.view.version !== this.snapshot.version) this.adopt(data.view)
      } catch (error) {
        if (error.status === 403) this.setStatus('Вы не за этим столом')
        else if (error.status === 404) this.setStatus('Стол не найден: возможно, ссылка устарела')
        await this.sleep(1500)
      }
    }
  },

  /** Явное обновление (после конфликта версий). */
  async refresh() {
    if (!this.room || !this.initData) return
    try {
      const data = await this.api('state', { room: this.room })
      if (!this.snapshot || data.view.version !== this.snapshot.version) this.adopt(data.view)
    } catch { /* долгий опрос подхватит */ }
  },

  adopt(view) {
    const wasOver = this.snapshot?.phase === 'over'
    this.snapshot = view
    this.seat = view.seat
    this.online = (view.seated ?? 1) > 1
    this.selected = null
    this.target = null
    if (!wasOver && view.phase === 'over') {
      if (view.loser === view.you) { Sound.lose(); haptic.lose() } else { Sound.win(); haptic.win() }
      this.loadStats()
    }
    this.render()
  },

  toggleSound() {
    this.sound = !this.sound
    Sound.enabled = this.sound
    localStorage.setItem('durak.sound', this.sound ? '1' : '0')
    $('soundIcon').textContent = this.sound ? '🔊' : '🔇'
    Sound.resume()
    Sound.blip(880, 0.08, 'triangle', 0.2)
    haptic.tap()
  },

  /** Ход: проверяет сервер, ответ — новый вид. */
  async submit(action) {
    if (this.mode === 'hotseat') return this.submitHotseat(action)
    if (!this.snapshot || this.snapshot.phase !== 'play') return false
    Sound.resume()
    try {
      const data = await this.api('act', { room: this.room, action })
      if (action.type === 'take') { Sound.take(); haptic.kick() }
      else if (action.type === 'beat') { Sound.beat(); haptic.tap() }
      else { Sound.card(); haptic.tap() }
      this.adopt(data.view)
      return true
    } catch (error) {
      this.toast(error.message)
      haptic.kick()
      if (error.status === 409) this.refresh()
      return false
    }
  },

  fail(error) {
    const text = error.status === 401 ? 'Откройте игру из Telegram — без входа за стол не пустят.'
      : error.status === 404 ? 'Стол не найден — возможно, ссылка устарела'
        : error.status === 409 ? 'За этим столом уже двое'
          : error.message
    this.setStatus(text)
    this.toast(text)
  },

  /* ── отрисовка ── */

  view() {
    if (this.mode === 'hotseat') return this.game ? viewFor(this.game, this.hotSeat) : null
    return this.snapshot
  },

  render() {
    const view = this.view()
    if (!view) return
    this.renderTrump(view)
    this.renderOpponent(view)
    this.renderTable(view)
    this.renderHand(view)
    this.renderActions(view)
    this.renderRoundbar(view)
    this.renderStatus(view)
  },

  renderTrump(view) {
    const card = view.trumpCard
    const box = $('trumpCard')
    box.textContent = card ? cardText(card) : SUITS[view.trump]
    box.classList.toggle('is-red', isRed(card ?? { s: view.trump }))
    $('deckCount').textContent = String(view.deckCount)
  },

  renderOpponent(view) {
    $('oppCount').textContent = String(view.opponentCount)
    const strip = $('oppCards')
    strip.innerHTML = ''
    const shown = Math.min(view.opponentCount, 8)
    for (let i = 0; i < shown; i++) strip.appendChild(document.createElement('i'))
    $('oppDot').classList.toggle('is-online', this.online)

    // Больше двух игроков — показываем чипы всех соперников с числом карт.
    const list = $('oppList')
    const players = view.players ?? 2
    if (players > 2) {
      list.hidden = false
      list.innerHTML = ''
      const active = view.active ?? []
      ;(view.opponents ?? []).forEach((count, seat) => {
        if (count === null || count === undefined || seat === view.you) return
        const chip = document.createElement('span')
        chip.className = 'opp-chip'
        if (seat === view.defender) chip.classList.add('is-defender')
        if (!active.includes(seat)) chip.classList.add('is-out')
        chip.textContent = `И${seat + 1}: ${count}`
        list.append(chip)
      })
      $('oppName').textContent = `Игроков: ${players}`
    } else {
      list.hidden = true
      $('oppName').textContent = 'Соперник'
    }
  },

  cardNode(card, extra = '') {
    const node = document.createElement('div')
    node.className = `card ${extra} ${isRed(card) ? 'is-red' : ''}`.trim()
    node.innerHTML = `<span class="card__rank">${RANK_LABEL[card.r]}</span>`
      + `<span class="card__big">${SUITS[card.s]}</span>`
      + `<span class="card__suit">${SUITS[card.s]}</span>`
    return node
  },

  renderTable(view) {
    const pairs = $('pairs')
    pairs.innerHTML = ''
    const defender = view.attacker !== view.you

    view.table.forEach((slot, index) => {
      const pair = document.createElement('div')
      pair.className = 'pair'

      const slotButton = document.createElement('button')
      slotButton.type = 'button'
      slotButton.className = 'pair__slot'
      slotButton.setAttribute('aria-label', `Карта ${RANK_LABEL[slot.a.r]} ${SUITS[slot.a.s]}${slot.d ? ' — отбита' : defender ? ' — ваша цель' : ''}`)
      if (defender && !slot.d) {
        slotButton.classList.add('is-target')
        if (this.target === index) slotButton.classList.add('is-selected')
        slotButton.addEventListener('click', () => this.pickSlot(index))
      }
      slotButton.appendChild(this.cardNode(slot.a, 'card--table'))
      pair.appendChild(slotButton)

      if (slot.d) pair.appendChild(this.cardNode(slot.d, 'card--table card--defense'))
      pairs.appendChild(pair)
    })

    $('emptyHint').hidden = view.table.length > 0
    if (view.table.length === 0 && view.phase === 'play') {
      $('emptyHint').textContent = view.attacker === view.you ? 'Твой ход' : 'Соперник ходит'
    }
  },

  /** Рука в привычном порядке: масти по возрастанию, козыри в конце. */
  sortHand(cards, trump) {
    return [...cards].sort((a, b) => {
      const aTrump = a.s === trump ? 1 : 0
      const bTrump = b.s === trump ? 1 : 0
      if (aTrump !== bTrump) return aTrump - bTrump
      if (a.s !== b.s) return a.s - b.s
      return a.r - b.r
    })
  },

  renderHand(view) {
    const hand = $('hand')
    hand.innerHTML = ''
    const hints = viewHints(view)
    const playable = new Set([
      ...hints.attack.map(key),
      ...hints.transfer.map(key),
      ...hints.beat.flat().map(key),
    ])
    const cards = this.sortHand(view.hand ?? [], view.trump)
    hand.classList.toggle('hand--tight', cards.length > 7)

    for (const card of cards) {
      const node = this.cardNode(card)
      node.setAttribute('role', 'button')
      node.setAttribute('tabindex', '0')
      node.setAttribute('aria-label', `${RANK_LABEL[card.r]} ${SUITS[card.s]}${playable.has(key(card)) ? ', доступна' : ''}`)
      if (playable.has(key(card))) node.classList.add('is-playable')
      if (sameCard(this.selected, card)) node.classList.add('is-selected')
      node.addEventListener('click', () => this.pickCard(card))
      node.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          this.pickCard(card)
        }
      })
      hand.appendChild(node)
    }
  },

  renderActions(view) {
    const hints = viewHints(view)
    const canBeat = this.selected && this.target !== null
      && beats(this.selected, view.table[this.target]?.a, view.trump)
    const canTransfer = this.selected && hints.transfer.some((card) => sameCard(card, this.selected))

    this.setEnabled('beat', Boolean(canBeat))
    this.setEnabled('transfer', Boolean(canTransfer))
    this.setEnabled('pass', Boolean(hints.canPass))
    this.setEnabled('take', Boolean(hints.canTake))
  },

  /** Рейтинг и счёт побед — из статистики на сервере. */
  async loadStats() {
    if (!this.initData) return
    try {
      const data = await this.api('stats')
      this.stats = data.me
      if (this.snapshot) this.renderRoundbar(this.snapshot)
    } catch { /* не критично */ }
  },

  /** Раунд, счёт серии, рейтинг и живой таймер хода. */
  renderRoundbar(view) {
    const bar = $('roundbar')
    const you = view.series?.you ?? 0
    const opponent = view.series?.opponent ?? 0
    const left = Math.max(0, Math.round(((view.deadline ?? 0) - Date.now()) / 1000))
    const time = view.phase === 'play' && this.mode !== 'hotseat' ? this.timeText(left) : ''
    const rating = this.stats?.rating
    bar.innerHTML = `<span>раунд <b>${view.round ?? 1}</b></span>`
      + `<span>серия <b>${you}:${opponent}</b></span>`
      + (rating ? `<span>рейтинг <b>${rating}</b></span>` : '')
      + (time ? `<span class="roundbar__time${left <= 10 ? ' is-hot' : ''}" id="roundTime">${time}</span>` : '')
  },

  timeText(seconds) {
    const mm = String(Math.floor(seconds / 60)).padStart(2, '0')
    const ss = String(seconds % 60).padStart(2, '0')
    return `⏳ ${mm}:${ss}`
  },

  /** Тик раз в секунду: перерисовывать всё ради цифры не нужно. */
  tick() {
    const view = this.snapshot
    if (!view || view.phase !== 'play') return
    const node = document.getElementById('roundTime')
    if (!node) return
    const left = Math.max(0, Math.round(((view.deadline ?? 0) - Date.now()) / 1000))
    node.textContent = this.timeText(left)
    node.classList.toggle('is-hot', left <= 10)
  },

  /** Ещё партия в том же столе: счёт серии ведёт сервер. */
  async rematch() {
    if (this.mode === 'hotseat') {
      this.startHotseat()
      return
    }
    $('again').disabled = true
    try {
      const data = await this.api('rematch', { room: this.room })
      this.adopt(data.view)
      this.startPolling()
    } catch (error) {
      this.toast(error.message)
    } finally {
      $('again').disabled = false
    }
  },

  renderStatus(view) {
    const over = view.phase === 'over'
    $('againBox').hidden = !over
    $('actions').hidden = over
    if (over) {
      const text = view.loser === 'draw'
        ? 'Ничья — оба вышли'
        : view.loser === view.you ? 'Ты дурак 🃏' : 'Соперник дурак 🎉'
      this.setStatus(text)
      return
    }
    if (view.attacker === view.you) {
      this.setStatus(view.table.length === 0 ? 'Твой ход: подкинь карту' : 'Подкинь ещё или жми «Бито»')
      return
    }
    // За столом на троих и больше свободный игрок может подкинуть карту.
    if ((view.players ?? 2) > 2 && view.defender !== view.you && view.attacker !== view.you) {
      const hints = viewHints(view)
      this.setStatus(hints.attack.length > 0
        ? 'Можешь подкинуть карту'
        : `Ходит игрок ${view.attacker + 1}`)
      return
    }
    const hints = viewHints(view)
    const helpless = view.table.length > 0 && hints.beat.every((cards) => cards.length === 0)
    this.setStatus(helpless ? 'Нечем бить — бери карты' : view.table.length === 0 ? 'Соперник ходит…' : 'Отбивайся или бери карты')
  },

  /** История партии из журнала сервера: те же события, что видят обе стороны. */
  renderLog(view) {
    const list = $('logList')
    list.innerHTML = ''
    if (!view) return
    const who = (seat) => (seat === view.you ? 'Ты' : 'Соперник')
    const card = (item) => `${RANK_LABEL[item.r]}${SUITS[item.s]}`
    const entries = (view.log ?? []).slice(-30)
    if (entries.length === 0) {
      const empty = document.createElement('li')
      empty.textContent = 'Пока пусто'
      list.append(empty)
      return
    }
    for (const entry of entries) {
      const li = document.createElement('li')
      if (entry.t === 'start') li.innerHTML = `раздача, козырь <b>${SUITS[entry.trump]}</b>, ходит ${who(entry.attacker)}`
      else if (entry.t === 'attack') li.innerHTML = `${who(entry.seat)} подкинул <b>${card(entry.card)}</b>`
      else if (entry.t === 'beat') li.innerHTML = `${who(entry.seat)} отбился <b>${card(entry.card)}</b>`
      else if (entry.t === 'transfer') li.innerHTML = `${who(entry.seat)} перевёл <b>${card(entry.card)}</b>`
      else if (entry.t === 'pass') li.innerHTML = `${who(entry.seat)} закрыл отбой (${entry.cards} карт)`
      else if (entry.t === 'take') li.innerHTML = `${who(entry.seat)} забрал ${entry.cards} карт`
      else if (entry.t === 'over') li.innerHTML = entry.loser === 'draw' ? 'ничья' : `дурак — ${who(entry.loser)}`
      else continue
      list.append(li)
    }
    list.scrollTop = list.scrollHeight
  },

  /** Лидерборд: топ-10 по рейтингу с подсветкой своей строки. */
  async openTop() {
    const list = $('topList')
    list.innerHTML = '<li>Загружаю…</li>'
    $('topsheet').hidden = false
    try {
      const data = await this.api('stats')
      this.stats = data.me
      const rows = data.top ?? []
      list.innerHTML = ''
      if (rows.length === 0) {
        list.innerHTML = '<li>Пока никто не играл</li>'
        return
      }
      rows.forEach((row, index) => {
        const li = document.createElement('li')
        const name = row.name || `Игрок ${String(row.user_id ?? '').slice(-4)}`
        li.innerHTML = `${index + 1}. <b>${this.escapeHtml(name)}</b> — ${row.rating} · ${row.wins}:${row.losses}`
        if (String(row.user_id ?? '') === String(data.me?.userId ?? '')) li.classList.add('is-mine')
        list.append(li)
      })
    } catch (error) {
      list.innerHTML = ''
      const li = document.createElement('li')
      li.textContent = error.message
      list.append(li)
    }
  },

  /** Реплей: заново проигрываем журнал сервера и листаем по шагам. */
  openReplay() {
    const view = this.view()
    if (!view) return
    this.replayStates = replayLog({
      seed: view.seed,
      players: view.players ?? 2,
      deckSize: view.deckSize ?? 36,
      log: view.log ?? [],
    })
    $('replay').hidden = false
    this.renderReplay(0)
  },

  renderReplay(index) {
    const states = this.replayStates ?? []
    if (states.length === 0) return
    const step = Math.max(0, Math.min(index, states.length - 1))
    this.replayIndex = step
    const view = viewFor(states[step], Math.min(this.seat ?? 0, states[step].hands.length - 1))

    const body = $('replayBody')
    body.innerHTML = ''
    const pairs = document.createElement('div')
    pairs.className = 'replay__pairs'
    if (view.table.length === 0) pairs.textContent = 'Стол пуст'
    for (const slot of view.table) {
      const pair = document.createElement('div')
      pair.className = 'pair'
      pair.append(this.cardNode(slot.a, 'card--table'))
      if (slot.d) pair.append(this.cardNode(slot.d, 'card--table card--defense'))
      pairs.append(pair)
    }
    body.append(pairs)

    const meta = document.createElement('div')
    meta.className = 'replay__meta'
    const others = (view.opponents ?? [])
      .map((count, seat) => (count === null ? null : `И${seat + 1}: ${count}`))
      .filter(Boolean)
      .join(' · ')
    meta.textContent = `колода ${view.deckCount} · козырь ${SUITS[view.trump]}` + (others ? ` · ${others}` : '')
    body.append(meta)

    $('replayStep').textContent = `${step} / ${states.length - 1}`
    $('replayPrev').disabled = step === 0
    $('replayNext').disabled = step === states.length - 1
  },

  escapeHtml(text) {
    return String(text).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]))
  },

  /** «Взять» подтверждаем вторым нажатием: промахнуться легко, отменить нельзя. */
  askTake() {
    if (this.takeArmed) {
      this.takeArmed = false
      clearTimeout(this.takeTimer)
      this.submit({ type: 'take' })
      return
    }
    this.takeArmed = true
    this.toast('Ещё раз «Взять» — заберёте карты')
    clearTimeout(this.takeTimer)
    this.takeTimer = setTimeout(() => { this.takeArmed = false }, 2500)
  },

  setEnabled(action, enabled) {
    const button = document.querySelector(`.act[data-act="${action}"]`)
    if (button) button.disabled = !enabled
  },

  setStatus(text) {
    $('status').textContent = text
  },

  /* ── выбор и ходы ── */

  pickSlot(index) {
    const view = this.view()
    if (!view || view.table[index]?.d) return
    this.target = this.target === index ? null : index
    this.render()
  },

  async pickCard(card) {
    const view = this.view()
    if (!view || view.phase !== 'play') return
    const hints = viewHints(view)

    // Подкинуть может любой, кроме защищающегося, — и соседи тоже.
    if (hints.attack.some((item) => sameCard(item, card))) {
      const done = await this.submit({ type: 'attack', card })
      if (done) {
        this.selected = null
        this.target = null
      }
      return
    }

    this.selected = sameCard(this.selected, card) ? null : card
    if (this.selected && view.attacker !== view.you && this.target === null) {
      const open = view.table.map((slot, index) => (slot.d ? -1 : index)).filter((index) => index >= 0)
      const fitting = open.filter((index) => beats(this.selected, view.table[index].a, view.trump))
      if (fitting.length === 1) this.target = fitting[0]
    }
    this.render()
  },

  async act(action) {
    const view = this.view()
    if (!view || view.phase !== 'play') return
    if (action === 'beat') {
      if (this.selected && this.target !== null) {
        const done = await this.submit({ type: 'beat', slot: this.target, card: this.selected })
        if (done) {
          this.selected = null
          this.target = null
        }
      }
      return
    }
    if (action === 'transfer') {
      if (this.selected && await this.submit({ type: 'transfer', card: this.selected })) this.selected = null
      return
    }
    if (action === 'pass') { this.submit({ type: 'pass' }); return }
    if (action === 'take') {
      this.selected = null
      this.target = null
      this.askTake()
    }
  },

  toast(text) {
    const node = $('toast')
    node.textContent = text
    node.classList.add('toast--on')
    clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => node.classList.remove('toast--on'), 2200)
  },
}

window.__durak = App
App.init()
