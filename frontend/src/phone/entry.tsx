import { createRoot } from 'react-dom/client'
import { installOverscroll } from '../shared/overscroll'
import { PhoneApp } from './PhoneApp'
import './phone.css'

const root = document.getElementById('phone-root')
if (!root) throw Error('无法打开手机协作')
createRoot(root).render(<PhoneApp />)
const detachOverscroll = installOverscroll(document)
if (import.meta.hot) import.meta.hot.dispose(detachOverscroll)
if (import.meta.env.PROD && 'serviceWorker' in navigator && location.pathname === '/') {
  void navigator.serviceWorker.register('/phone.sw.js').catch(() => {})
}
