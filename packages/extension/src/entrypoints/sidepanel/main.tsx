import React from 'react'
import ReactDOM from 'react-dom/client'

import {
	applyExtensionAppearancePreference,
	readExtensionAppearancePreference,
} from '@/agent/appearance'
import { ErrorBoundary } from '@/components/ErrorBoundary'

import App from './App'

import '@/assets/index.css'

const systemDarkQuery = matchMedia('(prefers-color-scheme: dark)')
let activeAppearancePreference = await readExtensionAppearancePreference()

const syncDarkMode = () => {
	applyExtensionAppearancePreference(activeAppearancePreference)
}

syncDarkMode()
systemDarkQuery.addEventListener('change', syncDarkMode)
chrome.storage.onChanged.addListener((changes, areaName) => {
	if (areaName !== 'local') return
	if (!changes.advancedConfig && !changes.platformAppearance) return
	readExtensionAppearancePreference()
		.then((preference) => {
			activeAppearancePreference = preference
			syncDarkMode()
		})
		.catch(console.error)
})

ReactDOM.createRoot(document.getElementById('root')!).render(
	<React.StrictMode>
		<ErrorBoundary>
			<App />
		</ErrorBoundary>
	</React.StrictMode>
)
