/**
 * Настройки «Дурака» на Supabase.
 *
 * anon-ключ публичен по замыслу Supabase: он ходит в браузере у всех игроков
 * как apikey к Edge Function. service_role здесь нет и быть не должно — он
 * даёт полный доступ к проекту.
 *
 * GAME_BOT — username игрового бота для deep-link приглашения
 * (https://t.me/<GAME_BOT>?startapp=durak_<room>).
 */
export const SUPABASE_URL = 'https://rpeoilazwkozuquyxfaz.supabase.co';
export const SUPABASE_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJwZW9pbGF6d2tvenVxdXl4ZmF6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY1MjM1ODAsImV4cCI6MjExMjA5OTU4MH0.W5hJ9ijo7bVX4ERLJ8rWdihOOKDbweNk1HBZMJ2IdJ4';
export const GAME_BOT = 'mptinesgame';