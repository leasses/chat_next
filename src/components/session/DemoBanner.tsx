import { useTranslate } from '../../i18n/index.js'
import { actions, useAuthStore } from '../../lib/authStore.js'
import styles from './DemoBanner.module.css'

/**
 * 体验模式横幅：未登录时顶部常驻一条弱提示——数据只在本机、无法同步，
 * 点击去登录。不打断使用体验（不遮挡内容、浅色细条）。
 */
export const DemoBanner = () => {
  const t = useTranslate()
  const goLogin = () => {
    if (useAuthStore.getState().phase === 'demo') {
      void actions.enterDemoLogin()
    }
  }
  return (
    <div className={styles.banner} role="status" onClick={goLogin}>
      <span className={styles.text}>{t('demoBannerText')}</span>
      <span className={styles.action}>{t('demoBannerLogin')}</span>
    </div>
  )
}