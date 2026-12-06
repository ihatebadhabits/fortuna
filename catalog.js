/**
 * Каталог игр: читает ./catalog.json и рисует карточки.
 *
 * Манифест — единственное место, куда добавляется игра: папка в `games/`
 * плюс строка здесь. Если манифест не загрузился (file://, старый кэш),
 * каталог не пустеет — остаётся встроенный список с «Фортуной».
 */

const FALLBACK = {
  title: 'DeepSeek Games',
  subtitle: 'каталог игр',
  games: [{ slug: 'fortuna', title: 'Фортуна', tagline: 'Колесо фортуны', emoji: '🎡', status: 'live', href: './games/fortuna/' }],
  soon: [],
}

const tg = window.Telegram?.WebApp

/**
 * Deep link из бота: t.me/<бот>?startapp=durak_<room> открывает каталог с
 * параметром start_param. Сразу уводим за стол, чтобы другу не пришлось
 * искать игру в списке.
 */
const startParam = (() => {
  try { return String(tg?.initDataUnsafe?.start_param ?? '') } catch { return '' }
})()
// Запасной путь: параметр можно передать и в адресе (?startapp=durak_…) —
// так ссылку проще проверить в браузере и она переживает потерю start_param.
const queryParam = new URLSearchParams(location.search).get('startapp') ?? ''
const deepLink = startParam || queryParam
if (deepLink.startsWith('durak_')) {
  const room = deepLink.slice('durak_'.length).replace(/[^a-z0-9]/gi, '').toLowerCase()
  if (room.length >= 4) location.replace(`./games/durak/?room=${room}`)
}

const el = (tag, className, text) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/** Карточка доступной игры: обычная ссылка, чтобы работали и «назад», и новое окно. */
function liveCard(game) {
  const card = el('a', 'game')
  card.href = game.href
  card.style.setProperty('--card-accent', game.accent ?? '#f6c95c')

  const emoji = el('span', 'game__emoji', game.emoji ?? '🎮')
  emoji.setAttribute('aria-hidden', 'true')

  const body = el('span', 'game__body')
  body.append(el('b', 'game__title', game.title))
  if (game.tagline) body.append(el('span', 'game__tagline', game.tagline))
  if (game.description) body.append(el('span', 'game__desc', game.description))

  const go = el('span', 'game__go', '›')
  go.setAttribute('aria-hidden', 'true')

  card.append(emoji, body, go)
  return card
}

/** Карточка будущей игры: ничего не открывает, честно говорит «скоро». */
function soonCard(item) {
  const card = el('div', 'game game--soon')
  const emoji = el('span', 'game__emoji', item.emoji ?? '✦')
  emoji.setAttribute('aria-hidden', 'true')

  const body = el('span', 'game__body')
  body.append(el('b', 'game__title', item.title))
  body.append(el('span', 'game__tagline', 'скоро'))
  if (item.description) body.append(el('span', 'game__desc', item.description))

  card.append(emoji, body)
  return card
}

function render(data) {
  const games = document.getElementById('games')
  if (!games) return
  games.textContent = ''

  const list = Array.isArray(data.games) ? data.games.filter((game) => game?.href) : []
  for (const game of list) games.append(liveCard(game))

  const soon = Array.isArray(data.soon) ? data.soon : []
  for (const item of soon) if (item?.title) games.append(soonCard(item))

  // Ни одной игры — не молчим пустым экраном.
  if (list.length === 0) {
    const empty = el('p', 'catalog__note', 'Игры ещё не подключены.')
    games.append(empty)
  }

  const title = document.getElementById('catalogTitle')
  const sub = document.getElementById('catalogSub')
  if (title && typeof data.title === 'string') title.textContent = data.title
  if (sub && typeof data.subtitle === 'string') sub.textContent = data.subtitle
}

function initTelegram() {
  if (!tg) return
  try {
    tg.ready()
    tg.expand()
    tg.setHeaderColor?.('#07050c')
    tg.setBackgroundColor?.('#07050c')
  } catch {
    // В обычном браузере WebApp может быть заглушкой без этих методов.
  }
}

async function main() {
  initTelegram()

  let data = FALLBACK
  try {
    const response = await fetch('./catalog.json', { cache: 'no-cache' })
    if (response.ok) {
      const parsed = await response.json()
      if (parsed && typeof parsed === 'object') data = parsed
    }
  } catch {
    // Открыли как файл или сеть недоступна — показываем встроенный список.
  }

  render(data)
}

main()
