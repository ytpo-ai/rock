/** The Rock brand name occupant, localized through the console dictionary. */
import type { ReactElement } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/** Props for the Rock brand name occupant. */
export type RockBrandNameProps = PropsRuntime<'sidebar.brand.name'> & PropsLocale<'rock-console'>

/**
 * Render the Rock brand name the sidebar shows beside the mark.
 * @param props - the sidebar's brand-name share and the localized copy seat.
 * @returns the brand-name element.
 */
export function RockBrandName({ t }: RockBrandNameProps): ReactElement {
  return <span>{t('brand.name')}</span>
}
