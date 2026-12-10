/** Connector-key settings section: view the current key and replace it after confirmation. */
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConnectorIdentity, ConnectorKeyView } from '@ytpo-ai/rock-onboarding/types'
import css from './rock-onboarding.module.css'

const DEFAULT_BASE_URL = 'http://localhost:3100'

/** Host operations injected into the Cordis-free connector settings section. */
export interface ConnectorSectionInjected {
  remote: {
    getKeyView(): Promise<RemoteResult<ConnectorKeyView | null>>
    addKey(baseUrl: string, key: string): Promise<RemoteResult<ConnectorIdentity>>
  }
}

export type ConnectorSectionProps =
  PropsRuntime<'settings.section'> & PropsLocale<'rock-onboarding'> & InjectFace<ConnectorSectionInjected>

/** Render the current connector key and a confirmed replace-key flow. */
export function ConnectorSection({ t, remote }: ConnectorSectionProps): ReactElement {
  const [view, setView] = useState<ConnectorKeyView | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [baseUrl, setBaseUrl] = useState(DEFAULT_BASE_URL)
  const [key, setKey] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback((): void => {
    void remote.getKeyView().then((result) => {
      setLoaded(true)
      if (!result.ok) return
      setView(result.value)
      if (result.value !== null) setBaseUrl(result.value.baseUrl)
    })
  }, [remote])

  useEffect(() => { load() }, [load])

  const submitKey = (): void => {
    if (submitting) return
    setSubmitting(true)
    setError(null)
    void remote.addKey(baseUrl, key).then((result) => {
      setSubmitting(false)
      if (!result.ok) {
        setError(t('error.invalid'))
        return
      }
      setKey('')
      setEditing(false)
      setConfirming(false)
      load()
    }).catch(() => {
      setSubmitting(false)
      setError(t('error.generic'))
    })
  }

  if (!loaded) return <div className={css.stack} />

  if (view === null) {
    return (
      <div className={css.stack}>
        <p className={css.confirm}>{t('settings.empty')}</p>
        <div className={css.body}>
          <Input
            value={baseUrl}
            onChange={(event) => { setBaseUrl(event.target.value) }}
            placeholder={DEFAULT_BASE_URL}
            aria-label={t('baseUrl.label')}
            disabled={submitting}
          />
          <Input
            value={key}
            onChange={(event) => { setKey(event.target.value) }}
            placeholder={t('placeholder')}
            aria-label={t('key.label')}
            disabled={submitting}
          />
          {error !== null && <p role="alert" className={css.error}>{error}</p>}
        </div>
        <div className={css.actions}>
          <Button variant="primary" onClick={submitKey} disabled={submitting || key.trim() === ''}>
            {submitting ? t('settings.saving') : t('settings.add')}
          </Button>
        </div>
      </div>
    )
  }

  if (!editing) {
    return (
      <div className={css.stack}>
        <div className={css.row}>
          <span className={css.label}>{t('settings.currentKey')}</span>
          <span className={css.value}>{view.maskedKey}</span>
        </div>
        <div className={css.row}>
          <span className={css.label}>{t('baseUrl.label')}</span>
          <span className={css.value}>{view.baseUrl}</span>
        </div>
        <div className={css.row}>
          <span className={css.label}>{t('settings.clientId')}</span>
          <span className={css.value}>{view.clientId}</span>
        </div>
        <div className={css.row}>
          <span className={css.label}>{t('settings.employeeId')}</span>
          <span className={css.value}>{view.employeeId}</span>
        </div>
        <div className={css.actions}>
          <Button variant="outline" onClick={() => { setEditing(true); setKey(''); setError(null) }}>
            {t('settings.replace')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className={css.stack}>
      <p className={css.label}>{t('settings.replace.title')}</p>
      <div className={css.body}>
        <Input
          value={baseUrl}
          onChange={(event) => { setBaseUrl(event.target.value) }}
          placeholder={DEFAULT_BASE_URL}
          aria-label={t('baseUrl.label')}
          disabled={submitting}
        />
        <Input
          value={key}
          onChange={(event) => { setKey(event.target.value) }}
          placeholder={t('placeholder')}
          aria-label={t('key.label')}
          disabled={submitting}
        />
        {error !== null && <p role="alert" className={css.error}>{error}</p>}
      </div>
      {confirming
        ? (
          <>
            <p className={css.confirm}>{t('settings.replace.confirm')}</p>
            <div className={css.actions}>
              <Button variant="outline" onClick={() => { setConfirming(false) }} disabled={submitting}>
                {t('cancel')}
              </Button>
              <Button variant="primary" onClick={submitKey} disabled={submitting}>
                {submitting ? t('settings.saving') : t('settings.confirm')}
              </Button>
            </div>
          </>
        )
        : (
          <div className={css.actions}>
            <Button variant="outline" onClick={() => { setEditing(false); setKey(''); setError(null) }}>
              {t('cancel')}
            </Button>
            <Button variant="primary" onClick={() => { setConfirming(true) }} disabled={key.trim() === ''}>
              {t('settings.save')}
            </Button>
          </div>
        )}
    </div>
  )
}
