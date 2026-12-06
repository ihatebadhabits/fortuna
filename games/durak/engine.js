/**
 * Дурак (переводной), 36 карт, 2 игрока — чистый движок правил.
 *
 * Ни DOM, ни сети: один и тот же модуль использует и браузер (подсказки в
 * интерфейсе), и Durable Object в Cloudflare (там он — источник истины).
 *
 * Правила взяты из общепринятого описания «переводного» дурака:
 *  • колода 36 карт (6…туз), по 6 карт на руки, козырь — нижняя карта колоды;
 *  • первым атакует тот, у кого младший козырь (нет козырей — первый игрок);
 *  • отбиваться можно старшей картой той же масти или козырем;
 *  • подкидывать можно карты тех достоинств, что уже лежат на столе, но не
 *    больше, чем карт в руке защищающегося (в первом отбое — максимум 5);
 *  • перевод: защищающийся кладёт карту того же достоинства, что и все
 *    некрытые карты на столе, и атака переходит к сопернику; в первом отбое
 *    перевода нет;
 *  • «бито» — защита удалась, он становится атакующим; «взял» — карты со
 *    стола уходят в руку защищающемуся, атакует тот же игрок;
 *  • после отбоя добирают до 6: сначала атакующий, потом защищающийся;
 *  • проигрывает (дурак) тот, у кого остались карты, когда колода кончилась.
 */

export const SUITS = ['♠', '♥', '♦', '♣'];
export const RANKS = [6, 7, 8, 9, 10, 11, 12, 13, 14];
/** Полная колода: от двойки до туза. */
export const RANKS_52 = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
export const DECK_SIZES = [36, 52];
export const RANK_LABEL = { 6: '6', 7: '7', 8: '8', 9: '9', 10: '10', 11: 'В', 12: 'Д', 13: 'К', 14: 'Т' };
export const HAND_SIZE = 6;
export const MAX_TABLE = 6;
export const FIRST_BOUT_MAX = 5;

/** Ошибка правил: текст показывается игроку, поэтому он по-русски. */
export class RuleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RuleError';
  }
}

/* ─────────────────────────────── колода ─────────────────────────────── */

/** mulberry32: детерминированный PRNG, чтобы раздачу можно было повторить в тесте. */
export function makeRng(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return function next() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeDeck(size = 36) {
  const ranks = size === 52 ? RANKS_52 : RANKS;
  const deck = [];
  for (let s = 0; s < SUITS.length; s++) {
    for (const r of ranks) deck.push({ r, s });
  }
  return deck;
}

export function shuffle(cards, rng) {
  const out = cards.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

export const cardName = (card) => `${RANK_LABEL[card.r]}${SUITS[card.s]}`;
export const sameCard = (a, b) => a && b && a.r === b.r && a.s === b.s;
export const sameRank = (a, b) => a && b && a.r === b.r;

/**
 * Бьёт ли `def` карту `atk`. Козырь старше любой некозырной; козыри между
 * собой сравниваются по достоинству.
 */
export function beats(def, atk, trump) {
  if (!def || !atk) return false;
  const defTrump = def.s === trump;
  const atkTrump = atk.s === trump;
  if (defTrump && !atkTrump) return true;
  if (atkTrump && !defTrump) return false;
  if (def.s !== atk.s) return false;
  return def.r > atk.r;
}

/* ──────────────────────────────── игра ──────────────────────────────── */

const clone = (value) => JSON.parse(JSON.stringify(value));

function draw(state, seat, count) {
  for (let i = 0; i < count; i++) {
    if (state.deck.length === 0) break;
    state.hands[seat].push(state.deck.pop());
  }
}

function refill(state) {
  // Добираем по кругу от атакующего: он первый, дальше против часовой стрелки.
  const count = state.hands.length;
  for (let step = 0; step < count; step++) {
    const seat = (state.attacker + step) % count;
    if (!isActive(state, seat)) continue;
    draw(state, seat, HAND_SIZE - state.hands[seat].length);
  }
}

/** Игроки, которые ещё в игре: по умолчанию — все места. */
function activeSeats(state) {
  return state.active ?? state.hands.map((_, seat) => seat);
}

function isActive(state, seat) {
  return activeSeats(state).includes(seat);
}

/** Следующее место по кругу, пропуская выбывших. */
function nextActive(state, from) {
  const count = state.hands.length;
  for (let step = 1; step <= count; step++) {
    const seat = (from + step) % count;
    if (isActive(state, seat)) return seat;
  }
  return from;
}

function defenderOf(state) {
  return nextActive(state, state.attacker);
}

function tableLimit(state) {
  return state.boutNo === 1 ? FIRST_BOUT_MAX : MAX_TABLE;
}

/** Кто атакует первым: младший козырь, иначе первый игрок. */
function firstAttacker(hands, trump) {
  let best = -1;
  let bestCard = null;
  for (let seat = 0; seat < hands.length; seat++) {
    for (const card of hands[seat]) {
      if (card.s !== trump) continue;
      if (bestCard === null || card.r < bestCard.r) {
        bestCard = card;
        best = seat;
      }
    }
  }
  return best === -1 ? 0 : best;
}

/**
 * Новая игра. `seed` делает раздачу воспроизводимой (тесты, повтор по ссылке).
 * Возвращает состояние, готовое к ходу: `attacker` уже определён.
 */
export function createGame({ seed = Date.now(), players = 2, deckSize = 36 } = {}) {
  if (!Number.isInteger(players) || players < 2 || players > 6) {
    throw new RuleError('Играют от 2 до 6 человек');
  }
  if (!DECK_SIZES.includes(deckSize)) throw new RuleError('Колода бывает на 36 или 52 карты');
  const rng = makeRng(seed);
  const deck = shuffle(makeDeck(deckSize), rng);
  const hands = Array.from({ length: players }, () => []);
  for (let i = 0; i < HAND_SIZE; i++) {
    for (let seat = 0; seat < players; seat++) hands[seat].push(deck.pop());
  }
  const trumpCard = deck[deck.length - 1] ?? null;
  const state = {
    v: 1,
    seed,
    deckSize,
    deck,
    trump: trumpCard ? trumpCard.s : 0,
    trumpCard,
    hands,
    active: Array.from({ length: players }, (_, seat) => seat),
    table: [],
    attacker: 0,
    boutNo: 1,
    phase: 'play',
    loser: null,
    log: [],
  };
  state.attacker = firstAttacker(hands, state.trump);
  state.log.push({ t: 'start', trump: state.trump, attacker: state.attacker });
  return state;
}

/** Копия состояния с точки зрения игрока: чужие карты — только количество. */
export function viewFor(state, seat) {
  if (!Number.isInteger(seat) || seat < 0 || seat >= state.hands.length) {
    throw new RuleError('Нет такого места за столом');
  }
  return {
    v: state.v,
    you: seat,
    players: state.hands.length,
    active: activeSeats(state),
    seed: state.seed,
    hand: state.hands[seat],
    opponentCount: state.hands[defenderOf(state)].length,
    opponents: state.hands.map((hand, index) => (index === seat ? null : hand.length)),
    deckCount: state.deck.length,
    deckSize: state.deckSize ?? 36,
    trump: state.trump,
    trumpCard: state.trumpCard,
    table: state.table,
    attacker: state.attacker,
    defender: defenderOf(state),
    boutNo: state.boutNo,
    phase: state.phase,
    loser: state.loser,
    limit: tableLimit(state),
    log: state.log.slice(-200),
  };
}

/* ───────────────────────────── проверки ходов ───────────────────────── */

const handIndex = (state, seat, card) => state.hands[seat].findIndex((item) => sameCard(item, card));

/** Карты, которыми можно атаковать (подкинуть). */
export function attackable(state, seat) {
  if (state.phase !== 'play') return [];
  const defender = defenderOf(state);
  // Защищающийся не подкидывает. Первую карту отбоя кладёт только атакующий,
  // дальше — он же и соседи («подкидывают все, кроме защищающегося»).
  if (seat === defender || !isActive(state, seat)) return [];
  if (state.hands[defender].length === 0 && state.deck.length === 0) return [];
  if (state.table.length >= tableLimit(state)) return [];
  // Больше карт, чем у защищающегося на руках, подкинуть нельзя.
  if (state.table.length >= state.hands[defender].length) return [];
  if (state.table.length === 0) return seat === state.attacker ? state.hands[seat].slice() : [];
  const ranks = new Set(state.table.flatMap((slot) => [slot.a?.r, slot.d?.r]).filter(Boolean));
  return state.hands[seat].filter((card) => ranks.has(card.r));
}

/** Чем можно отбить конкретную карту стола. */
export function beatable(state, seat, slotIndex) {
  const slot = state.table[slotIndex];
  if (state.phase !== 'play' || seat !== defenderOf(state) || !slot || slot.d) return [];
  return state.hands[seat].filter((card) => beats(card, slot.a, state.trump));
}

/** Можно ли перевести: все карты стола одного достоинства и некрытые. */
export function transferable(state, seat) {
  if (state.phase !== 'play' || seat !== defenderOf(state)) return [];
  // Перевод — правило игры вдвоём; за столом на троих и больше его нет.
  if (state.hands.length > 2) return [];
  if (state.boutNo === 1) return [];
  if (state.table.length === 0) return [];
  if (state.table.some((slot) => slot.d)) return [];
  const rank = state.table[0].a.r;
  if (!state.table.every((slot) => slot.a.r === rank)) return [];
  if (state.table.length >= tableLimit(state)) return [];
  const defender = seat;
  if (state.hands[defender].length === 0) return [];
  return state.hands[seat].filter((card) => card.r === rank);
}

/** Можно ли закрыть отбой («бито»): стол непустой и всё отбито. */
export function canPass(state, seat) {
  return state.phase === 'play'
    && seat === state.attacker
    && state.table.length > 0
    && state.table.every((slot) => slot.d !== null);
}

/** Можно ли взять карты со стола. */
export function canTake(state, seat) {
  return state.phase === 'play'
    && seat === defenderOf(state)
    && state.table.length > 0;
}

/* ──────────────────────────────── ходы ──────────────────────────────── */

/**
 * Применить ход игрока. Возвращает НОВОЕ состояние; исходное не меняется.
 * Недопустимый ход — RuleError с понятным текстом.
 */
export function applyAction(state, seat, action) {
  const next = clone(state);
  if (next.phase !== 'play') throw new RuleError('Игра уже закончена');
  const type = action?.type;

  if (type === 'attack') {
    if (seat === defenderOf(next)) throw new RuleError('Защищающийся не подкидывает');
    const card = action.card;
    if (handIndex(next, seat, card) === -1) throw new RuleError('Такой карты нет на руке');
    if (!attackable(next, seat).some((item) => sameCard(item, card))) {
      throw new RuleError('Этой картой сейчас подкинуть нельзя');
    }
    next.hands[seat].splice(handIndex(next, seat, card), 1);
    next.table.push({ a: card, d: null });
    next.log.push({ t: 'attack', seat, card });
    return next;
  }

  if (type === 'beat') {
    if (seat !== defenderOf(next)) throw new RuleError('Сейчас отбивается соперник');
    const slot = next.table[action.slot];
    if (!slot) throw new RuleError('Нет такой карты на столе');
    if (slot.d) throw new RuleError('Эта карта уже отбита');
    const card = action.card;
    if (handIndex(next, seat, card) === -1) throw new RuleError('Такой карты нет на руке');
    if (!beats(card, slot.a, next.trump)) throw new RuleError('Карта не бьёт');
    next.hands[seat].splice(handIndex(next, seat, card), 1);
    slot.d = card;
    next.log.push({ t: 'beat', seat, card, slot: action.slot });
    return next;
  }

  if (type === 'transfer') {
    if (seat !== defenderOf(next)) throw new RuleError('Переводить может только защищающийся');
    const card = action.card;
    if (handIndex(next, seat, card) === -1) throw new RuleError('Такой карты нет на руке');
    if (!transferable(next, seat).some((item) => sameCard(item, card))) {
      throw new RuleError('Перевести этой картой нельзя');
    }
    next.hands[seat].splice(handIndex(next, seat, card), 1);
    next.table.push({ a: card, d: null });
    // Атака уходит сопернику: он становится защищающимся.
    next.attacker = seat;
    next.log.push({ t: 'transfer', seat, card });
    return next;
  }

  if (type === 'pass') {
    if (!canPass(next, seat)) throw new RuleError('Отбой ещё не закрыт');
    next.log.push({ t: 'pass', seat, cards: next.table.length });
    next.table = [];
    next.boutNo += 1;
    // Защита удалась — он и атакует следующим.
    next.attacker = defenderOf(next);
    refill(next);
    return settle(next);
  }

  if (type === 'take') {
    if (!canTake(next, seat)) throw new RuleError('Взять сейчас нечего');
    const taken = next.table.flatMap((slot) => [slot.a, slot.d]).filter(Boolean);
    next.table = [];
    next.hands[seat].push(...taken);
    next.log.push({ t: 'take', seat, cards: taken.length });
    next.boutNo += 1;
    // Взял — атакует тот же игрок.
    refill(next);
    return settle(next);
  }

  throw new RuleError('Неизвестный ход');
}

/**
 * После отбоя убираем игроков без карт (колода уже пуста) и смотрим, не
 * закончилась ли партия: дурак — последний, у кого остались карты.
 */
function settle(state) {
  if (state.deck.length > 0) return state;

  state.active = activeSeats(state).filter((seat) => state.hands[seat].length > 0);
  // Атакующий мог выйти из игры — передаём ход следующему живому.
  if (state.active.length > 0 && !state.active.includes(state.attacker)) {
    state.attacker = nextActive(state, state.attacker);
  }
  if (state.active.length > 1) return state;

  state.phase = 'over';
  if (state.active.length === 0) {
    state.loser = 'draw';
  } else {
    state.loser = state.active[0];
  }
  state.log.push({ t: 'over', loser: state.loser });
  return state;
}

/**
 * Восстановить партию по журналу: отдаёт состояния после каждого хода.
 * Нужно для реплея — журнал хранит намерения, движок их повторяет.
 */
export function replayLog({ seed, players = 2, deckSize = 36, log = [] }, limit = 200) {
  const states = [];
  let state;
  try {
    state = createGame({ seed, players, deckSize });
  } catch {
    return states;
  }
  states.push(state);

  for (const entry of log) {
    if (!entry || entry.t === 'start' || entry.t === 'over') continue;
    let next;
    try {
      if (entry.t === 'attack') next = applyAction(state, entry.seat, { type: 'attack', card: entry.card });
      else if (entry.t === 'beat') next = applyAction(state, entry.seat, { type: 'beat', slot: entry.slot, card: entry.card });
      else if (entry.t === 'transfer') next = applyAction(state, entry.seat, { type: 'transfer', card: entry.card });
      else if (entry.t === 'pass') next = applyAction(state, entry.seat, { type: 'pass' });
      else if (entry.t === 'take') next = applyAction(state, entry.seat, { type: 'take' });
      else continue;
    } catch {
      break;
    }
    state = next;
    states.push(state);
    if (states.length >= limit) break;
  }
  return states;
}
/** Сводка подсказок для интерфейса: что сейчас можно нажать. */
export function hints(state, seat) {
  return {
    attack: attackable(state, seat),
    transfer: transferable(state, seat),
    beat: state.table.map((slot, index) => (slot.d ? [] : beatable(state, seat, index))),
    canPass: canPass(state, seat),
    canTake: canTake(state, seat),
  };
}

/**
 * Те же подсказки, но по «виду» игрока: в браузере нет чужих карт, зато есть
 * их количество. Отдельная функция, чтобы логика подсказок не разъезжалась
 * между клиентом и сервером.
 */
export function viewHints(view) {
  const you = view.you;
  const isAttacker = you === view.attacker;
  const limit = view.limit ?? MAX_TABLE;
  const table = view.table ?? [];
  const hand = view.hand ?? [];
  const empty = { attack: [], transfer: [], beat: [], canPass: false, canTake: false };
  if (view.phase !== 'play') return empty;

  const beat = table.map((slot) => (slot?.d ? [] : hand.filter((card) => beats(card, slot.a, view.trump))));

  // Подкидывать может любой, кроме защищающегося; первую карту отбоя — только
  // атакующий (см. attackable в движке).
  const isDefender = you === view.defender;
  if (!isDefender) {
    const allowed = table.length === 0
      ? you === view.attacker
      : table.length < limit && table.length < view.opponentCount;
    let attack = [];
    if (allowed) {
      if (table.length === 0) attack = hand.slice();
      else {
        const ranks = new Set(table.flatMap((slot) => [slot?.a?.r, slot?.d?.r]).filter(Boolean));
        attack = hand.filter((card) => ranks.has(card.r));
      }
    }
    return {
      attack,
      transfer: [],
      beat,
      canPass: you === view.attacker && table.length > 0 && table.every((slot) => Boolean(slot?.d)),
      canTake: false,
    };
  }

  const unbeaten = table.filter((slot) => !slot?.d);
  let transfer = [];
  // Перевод — правило игры вдвоём; на троих и больше его нет.
  if ((view.players ?? 2) === 2 && view.boutNo > 1 && unbeaten.length === table.length && table.length > 0 && table.length < limit) {
    const rank = table[0]?.a?.r;
    if (table.every((slot) => slot?.a?.r === rank)) {
      transfer = hand.filter((card) => card.r === rank);
    }
  }
  return { attack: [], transfer, beat, canPass: false, canTake: table.length > 0 };
}
