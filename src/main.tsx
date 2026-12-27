import { platformReady } from './platform/boot'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles/tokens.css'

const container = document.getElementById('root')
if (!container) throw new Error('root element missing from index.html')

// The app renders once the bridge exists, so no screen reads window.roster early.
// A visitor who is not signed in is sent to sign-in instead, and nothing renders.
void platformReady.then(() => {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
