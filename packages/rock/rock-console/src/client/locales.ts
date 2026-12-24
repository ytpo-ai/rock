/** Rock console shell copy, owned by the Rock workbench. */

export const NS = 'rock-console'

/** English dictionary. */
export const en = {
  'brand.name': 'Rock',
} as const

/** Locale keys. */
export type RockConsoleKey = keyof typeof en

/** Chinese dictionary. */
export const zh: Record<RockConsoleKey, string> = {
  'brand.name': 'Rock',
}
