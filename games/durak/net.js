/**
 * Сетевая логика «Дурака»: одна партия на клиента, обмен снимками состояния.
 *
 * Своего сервера нет, поэтому оба игрока держат одинаковое состояние,
 * собранное из одного seed, и после каждого хода рассылают снимок целиком.
 * Этот модуль — единственное место, где решается, чей снимок свежее, поэтому
 * его можно проверить в node без браузера и без Supabase.
 *
 * Транспорт (Supabase Realtime) сюда не входит: наружу отдаются методы
 * snapshot()/accept(), а канал подключает интерфейс.
 */

import { createGame, viewFor, applyAction, RuleError } from './engine.js'

export class DurakSession {
  /**
   * @param {{seed: number, seat: number}} options
   */
  constructor({ seed, seat }) {
    this.seat = seat === 0 ? 0 : 1
    this.game = createGame({ seed })
    // Ревизия — число записей в журнале: монотонна и переживает пересылку.
    this.rev = this.game.log.length
  }

  get state() {
    return this.game
  }

  /** Вид для своего места: чужие карты скрыты. */
  view() {
    return viewFor(this.game, this.seat)
  }

  /** Свой ход: проверяем движком и сразу считаем новую ревизию. */
  act(action) {
    if (this.game.phase !== 'play') return { ok: false, error: 'Игра уже закончена' }
    try {
      this.game = applyAction(this.game, this.seat, action)
    } catch (error) {
      return { ok: false, error: error instanceof RuleError ? error.message : 'Не получилось сделать ход' }
    }
    this.rev = this.game.log.length
    return { ok: true }
  }

  /** Снимок для отправки сопернику. */
  snapshot() {
    return { state: this.game, rev: this.rev, from: this.seat }
  }

  /**
   * Принять чужой снимок. Свой — игнорируем (эхо канала), устаревший — тоже:
   * иначе запоздавшее сообщение откатило бы партию назад.
   */
  accept(payload) {
    if (!payload || !payload.state || typeof payload.rev !== 'number') return false
    if (payload.from === this.seat) return false
    if (payload.rev < this.rev) return false
    this.game = payload.state
    this.rev = payload.rev
    return true
  }

  /** Нужно ли просить состояние у соперника (мы ещё ничего не сыграли). */
  needsSync() {
    return this.rev <= 1
  }
}

/** Ссылка на стол: room + seed, чтобы у друга раздача была та же. */
export function roomLink(base, room, seed) {
  const url = new URL(base)
  url.searchParams.set('room', room)
  url.searchParams.set('seed', String(seed))
  return url.toString()
}
