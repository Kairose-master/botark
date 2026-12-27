import '@fontsource-variable/inter'
import '../styles/globals.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ErrorBoundary } from '../components/ui/ErrorBoundary'
import { UpdateWindowApp } from './UpdateWindowApp'

const media = window.matchMedia?.('(prefers-color-scheme: dark)')
const applyTheme = () => {
  document.documentElement.dataset.theme = media?.matches ? 'dark' : 'light'
}
applyTheme()
media?.addEventListener?.('change', applyTheme)

const container = document.getElementById('root')
if (!container) throw new Error('Root element #root not found')

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <UpdateWindowApp />
    </ErrorBoundary>
  </StrictMode>
)
