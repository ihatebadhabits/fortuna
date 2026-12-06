/**
 * ДУРАК — клиент: лобби, приглашение по ссылке, стол и ходы.
 *
 * Связь между телефонами — Supabase Realtime (broadcast + presence), потому
 * что workers.dev в РФ режется по TLS для браузера, а supabase.co открывается.
 * Сервера у нас нет: оба клиента держат одинаковое состояние партии, собранное
 * из одного seed (он в ссылке), и обмениваются им после каждого хода. Правила
 * проверяет движок engine.js — на обеих сторонах один и тот же код.
 *
 * Что это даёт: ссылка открывается в Telegram, второй игрок садится за стол,
 * ходы доходят за доли секунды. Чем платим: состояние лежит в браузере, и если
 * оба закроют игру, партия пропадёт (демо-игра, денег нет).
 */

import { viewHints, RANK_LABEL, SUITS, beats, sameCard } from './engine.js'
import { DurakSession, roomLink } from './net.js'
import { SUPABASE_URL, SUPABASE_ANON } from './config.js'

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
const randomRoom = () => {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  return Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')
}

const App = {
  room: '',
  seed: 0,
  seat: 0,
  session: null,
  channel: null,
  client: null,
  selected: null,
  target: null,
  rev: 0,
  online: false,
  syncTimer: null,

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
    $('share').addEventListener('click', () => this.share())
    $('copy').addEventListener('click', () => this.copyLink())
    $('inviteClose').addEventListener('click', () => { $('invite').hidden = true })
    for (const button of document.querySelectorAll('.act')) {
      button.addEventListener('click', () => this.act(button.dataset.act))
    }

    const params = new URLSearchParams(location.search)
    const room = (params.get('room') ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
    const seed = Number(params.get('seed')) || 0

    if (room.length >= 4) {
      this.room = room
      this.seed = seed || randomSeed()
      this.seat = Number(localStorage.getItem(`durak.seat.${room}`) ?? 1) === 0 ? 0 : 1
      $('lobby').hidden = true
      this.setStatus('Подключаюсь к столу…')
      this.startTable()
      return
    }

    if (!SUPABASE_URL || !SUPABASE_ANON) {
      $('lobbyError').textContent = 'Онлайн ещё не настроен: нет ключей Supabase.'
    }
  },

  /* ── комната ── */

  createRoom() {
    if (!SUPABASE_URL || !SUPABASE_ANON) {
      $('lobbyError').textContent = 'Онлайн ещё не настроен: нет ключей Supabase.'
      return
    }
    this.room = randomRoom()
    this.seed = randomSeed()
    this.seat = 0
    localStorage.setItem(`durak.seat.${this.room}`, '0')
    const url = new URL(location.href)
    url.searchParams.set('room', this.room)
    url.searchParams.set('seed', String(this.seed))
    history.replaceState(null, '', url)
    $('lobby').hidden = true
    this.showInvite()
    this.startTable()
  },

  showInvite() {
    $('inviteCode').textContent = this.room.toUpperCase()
    $('invite').hidden = false
  },

  inviteLink() {
    return roomLink(location.href, this.room, this.seed)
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

  startTable() {
    this.session = new DurakSession({ seed: this.seed, seat: this.seat })
    this.render()
    this.connect()
  },

  connect() {
    if (!SUPABASE_URL || !SUPABASE_ANON) {
      this.setStatus('Онлайн не настроен: нет ключей Supabase')
      $('invite').hidden = true
      return
    }
    if (!window.supabase?.createClient) {
      this.setStatus('Онлайн не настроен: SDK Supabase не загрузился')
      this.toast('SDK Supabase не загрузился')
      return
    }
    if (this.channel) return

    this.client ??= window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON)
    const channel = this.client.channel(`durak:${this.room}`, {
      config: {
        broadcast: { self: false },
        presence: { key: `${this.seat}-${Math.random().toString(36).slice(2, 7)}` },
      },
    })
    this.channel = channel

    channel.on('broadcast', { event: 'state' }, ({ payload }) => this.adopt(payload))
    channel.on('broadcast', { event: 'hello' }, () => this.sendState())
    channel.on('presence', { event: 'sync' }, () => {
      const state = channel.presenceState()
      const seats = Object.values(state).flat().map((item) => Number(item?.seat))
      this.online = seats.some((seat) => seat !== this.seat)
      const view = this.view()
      if (view) this.renderOpponent(view)
      if (this.online && this.session?.needsSync()) setTimeout(() => this.askState(), 300)
    })

    channel.subscribe((status) => {
      if (status !== 'SUBSCRIBED') return
      channel.track({ seat: this.seat, at: Date.now() }).catch(() => {})
      this.askState()
    })
  },

  askState() {
    try { this.channel?.send({ type: 'broadcast', event: 'hello', payload: { seat: this.seat } }) } catch { /* ещё не подписан */ }
  },

  sendState() {
    if (!this.channel || !this.session) return
    try {
      this.channel.send({
        type: 'broadcast',
        event: 'state',
        payload: this.session.snapshot(),
      })
    } catch { /* обрыв, переподключится сам */ }
  },

  /** Чужое состояние принимаем, только если оно не старше нашего. */
  adopt(payload) {
    if (!this.session?.accept(payload)) return
    this.selected = null
    this.target = null
    $('invite').hidden = true
    this.render()
  },

  /** Свой ход: сначала проверяем движком, потом рассылаем новое состояние. */
  submit(action) {
    if (!this.session) return false
    const result = this.session.act(action)
    if (!result.ok) {
      this.toast(result.error)
      return false
    }
    this.sendState()
    this.render()
    return true
  },

  /* ── отрисовка ── */

  view() {
    return this.session ? this.session.view() : null
  },

  render() {
    const view = this.view()
    if (!view) return
    this.renderTrump(view)
    this.renderOpponent(view)
    this.renderTable(view)
    this.renderHand(view)
    this.renderActions(view)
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

  renderHand(view) {
    const hand = $('hand')
    hand.innerHTML = ''
    const hints = viewHints(view)
    const playable = new Set([
      ...hints.attack.map(key),
      ...hints.transfer.map(key),
      ...hints.beat.flat().map(key),
    ])
    const cards = view.hand ?? []
    hand.classList.toggle('hand--tight', cards.length > 7)

    for (const card of cards) {
      const node = this.cardNode(card)
      if (playable.has(key(card))) node.classList.add('is-playable')
      if (sameCard(this.selected, card)) node.classList.add('is-selected')
      node.addEventListener('click', () => this.pickCard(card))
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

  renderStatus(view) {
    if (view.phase === 'over') {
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
    this.setStatus(view.table.length === 0 ? 'Соперник ходит…' : 'Отбивайся или бери карты')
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

  pickCard(card) {
    const view = this.view()
    if (!view || view.phase !== 'play') return
    const hints = viewHints(view)

    // Атакующему достаточно тапа по карте: подкидывание — самый частый ход.
    if (view.attacker === view.you && hints.attack.some((item) => sameCard(item, card))) {
      if (this.submit({ type: 'attack', card })) {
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

  act(action) {
    const view = this.view()
    if (!view || view.phase !== 'play') return
    if (action === 'beat') {
      if (this.selected && this.target !== null) {
        if (this.submit({ type: 'beat', slot: this.target, card: this.selected })) {
          this.selected = null
          this.target = null
        }
      }
      return
    }
    if (action === 'transfer') {
      if (this.selected && this.submit({ type: 'transfer', card: this.selected })) this.selected = null
      return
    }
    if (action === 'pass') { this.submit({ type: 'pass' }); return }
    if (action === 'take') {
      this.submit({ type: 'take' })
      this.selected = null
      this.target = null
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
