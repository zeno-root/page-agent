import { describe, expect, it } from 'vitest'

import {
	type ExtensionAppearancePreference,
	applyExtensionAppearancePreference,
	normalizeExtensionAppearance,
	resolveExtensionTheme,
} from './appearance'

describe('extension appearance sync', () => {
	it('normalizes platform appearance and keeps Indofun brand tokens', () => {
		expect(
			normalizeExtensionAppearance({
				themeMode: 'system',
				resolvedTheme: 'light',
				tokensVersion: 'v18.10.31',
				tokens: { brand: '#8b6dff', brand2: '#ff6dc4', accent: '#00e6c3' },
			})
		).toEqual({
			themeMode: 'system',
			resolvedTheme: 'light',
			tokensVersion: 'v18.10.31',
			tokens: { brand: '#8b6dff', brand2: '#ff6dc4', accent: '#00e6c3' },
		})
	})

	it('resolves manual override before platform and system preferences', () => {
		const platform = normalizeExtensionAppearance({ themeMode: 'light', resolvedTheme: 'light' })
		const systemDark = () => true

		expect(resolveExtensionTheme({ mode: 'dark', platform }, systemDark)).toBe('dark')
		expect(resolveExtensionTheme({ mode: 'light', platform }, systemDark)).toBe('light')
		expect(resolveExtensionTheme({ mode: 'platform', platform }, systemDark)).toBe('light')
		expect(resolveExtensionTheme({ mode: 'system', platform }, systemDark)).toBe('dark')
	})

	it('applies dark class and Indofun token CSS variables', () => {
		const classList = new Set<string>()
		const styleValues = new Map<string, string>()
		const element = {
			classList: {
				toggle(name: string, enabled: boolean) {
					if (enabled) classList.add(name)
					else classList.delete(name)
				},
			},
			style: {
				setProperty(name: string, value: string) {
					styleValues.set(name, value)
				},
			},
		} as unknown as HTMLElement
		const preference: ExtensionAppearancePreference = {
			mode: 'platform',
			platform: normalizeExtensionAppearance({
				themeMode: 'dark',
				resolvedTheme: 'dark',
				tokens: { brand: '#8b6dff', brand2: '#ff6dc4', accent: '#00e6c3' },
			}),
		}

		applyExtensionAppearancePreference(preference, element, () => false)

		expect(classList.has('dark')).toBe(true)
		expect(styleValues.get('--primary')).toBe('#8b6dff')
		expect(styleValues.get('--ring')).toBe('#8b6dff')
		expect(styleValues.get('--indofun-brand-2')).toBe('#ff6dc4')
		expect(styleValues.get('--indofun-accent')).toBe('#00e6c3')
	})
})
