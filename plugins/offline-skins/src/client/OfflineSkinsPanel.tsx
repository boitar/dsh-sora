/**
 * Settings panel component for `@dsh-mygo/dsh-offline-skins`.
 *
 * Strictly zero bare JSX text literals: every visible string resolves through
 * `locales.ts`.
 * @module @dsh-mygo/dsh-offline-skins/client/OfflineSkinsPanel
 */

import type { BuiltinThemeDefinition, ThemeAppearance } from '../themes.ts'
import { resolveLocale, t, type SupportedLocale } from './locales.ts'
import type { ClientSkinDescriptor } from './theme-color.ts'

export interface OfflineSkinsPanelProps {
  readonly locale?: string
  readonly themes: readonly BuiltinThemeDefinition[]
  readonly skins: readonly ClientSkinDescriptor[]
  readonly activeThemeId: string | null
  readonly activeSkinId: string | null
  readonly appearance: ThemeAppearance
  readonly syncedThemeColor: string
  readonly onSelectTheme: (themeId: string) => void
  readonly onSelectSkin: (skinId: string) => void
  readonly onChangeAppearance: (appearance: ThemeAppearance) => void
}

export function OfflineSkinsPanelView(props: OfflineSkinsPanelProps) {
  const locale: SupportedLocale = resolveLocale(props.locale)

  return (
    <section className="dsh-mygo-offline-skins" aria-label={t(locale, 'panel.title')}>
      <header className="dsh-mygo-offline-skins__header">
        <h2>{t(locale, 'panel.title')}</h2>
        <p>{t(locale, 'panel.subtitle')}</p>
        <span className="dsh-mygo-offline-skins__badge">{t(locale, 'badge.offlineOnly')}</span>
      </header>

      <div className="dsh-mygo-offline-skins__appearance">
        <span>{t(locale, 'appearance.label')}</span>
        <button
          type="button"
          aria-pressed={props.appearance === 'dark'}
          onClick={() => props.onChangeAppearance('dark')}
        >
          {t(locale, 'appearance.dark')}
        </button>
        <button
          type="button"
          aria-pressed={props.appearance === 'light'}
          onClick={() => props.onChangeAppearance('light')}
        >
          {t(locale, 'appearance.light')}
        </button>
        <span className="dsh-mygo-offline-skins__theme-color">
          {t(locale, 'themeColor.label', { color: props.syncedThemeColor })}
        </span>
      </div>

      <div className="dsh-mygo-offline-skins__section">
        <h3>{t(locale, 'section.builtinThemes')}</h3>
        <div className="dsh-mygo-offline-skins__grid">
          {props.themes.map((theme) => {
            const isActive = props.activeSkinId === null && props.activeThemeId === theme.id
            const label = locale === 'zh' ? theme.nameZh : theme.nameEn
            return (
              <div key={theme.id} className="dsh-mygo-offline-skins__card">
                <span className="dsh-mygo-offline-skins__name">{label}</span>
                <button
                  type="button"
                  disabled={isActive}
                  onClick={() => props.onSelectTheme(theme.id)}
                >
                  {isActive ? t(locale, 'status.active') : t(locale, 'actions.apply')}
                </button>
              </div>
            )
          })}
        </div>
      </div>

      <div className="dsh-mygo-offline-skins__section">
        <h3>{t(locale, 'section.localSkins')}</h3>
        {props.skins.length === 0 ? (
          <p className="dsh-mygo-offline-skins__empty">{t(locale, 'empty.localSkins')}</p>
        ) : (
          <div className="dsh-mygo-offline-skins__grid">
            {props.skins.map((skin) => {
              const isActive = props.activeSkinId === skin.id
              const label = locale === 'zh' ? skin.name : skin.nameEn
              return (
                <div key={skin.id} className="dsh-mygo-offline-skins__card">
                  <span className="dsh-mygo-offline-skins__name">{label}</span>
                  <button
                    type="button"
                    disabled={isActive}
                    onClick={() => props.onSelectSkin(skin.id)}
                  >
                    {isActive ? t(locale, 'status.active') : t(locale, 'actions.apply')}
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}
