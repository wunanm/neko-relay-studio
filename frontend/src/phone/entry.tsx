import { createRoot } from 'react-dom/client'
import { PhoneApp } from './PhoneApp'
import './phone.css'

const root = document.getElementById('phone-root')
if (!root) throw Error('无法打开手机协作')
createRoot(root).render(<PhoneApp />)
if (import.meta.env.PROD && 'serviceWorker' in navigator && location.pathname === '/') {
  void navigator.serviceWorker.register('/phone.sw.js').catch(() => {})
}
