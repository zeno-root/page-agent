export type ExtensionTheme = 'dark' | 'light'
export type PlatformThemeMode = 'dark' | 'light' | 'system'
export type ExtensionAppearanceMode = 'platform' | 'light' | 'dark' | 'system'

export interface PlatformAppearanceSnapshot {
	themeMode: PlatformThemeMode
	resolvedTheme: ExtensionTheme
	tokensVersion: string
	tokens: {
		brand: string
		brand2: string
		accent: string
	}
}

export interface ExtensionAppearancePreference {
	mode: ExtensionAppearanceMode
	platform: PlatformAppearanceSnapshot
}

export const INDOFUN_PLATFORM_THEME_TOKENS = {
	brand: '#8b6dff',
	brand2: '#ff6dc4',
	accent: '#00e6c3',
}

export const DEFAULT_PLATFORM_APPEARANCE: PlatformAppearanceSnapshot = {
	themeMode: 'dark',
	resolvedTheme: 'dark',
	tokensVersion: 'v18.10.31',
	tokens: { ...INDOFUN_PLATFORM_THEME_TOKENS },
}

export const DEFAULT_APPEARANCE_MODE: ExtensionAppearanceMode = 'platform'

function isObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === 'object')
}

function themeMode(value: unknown): PlatformThemeMode {
	return value === 'dark' || value === 'light' || value === 'system' ? value : 'dark'
}

function extensionTheme(value: unknown, fallback: ExtensionTheme): ExtensionTheme {
	return value === 'dark' || value === 'light' ? value : fallback
}

function appearanceMode(value: unknown): ExtensionAppearanceMode {
	return value === 'platform' || value === 'light' || value === 'dark' || value === 'system'
		? value
		: DEFAULT_APPEARANCE_MODE
}

function token(value: unknown, fallback: string): string {
	return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

export function normalizeExtensionAppearance(value: unknown): PlatformAppearanceSnapshot {
	const raw = isObject(value) ? value : {}
	const rawTokens = isObject(raw.tokens) ? raw.tokens : {}
	const mode = themeMode(raw.themeMode)
	const resolved = extensionTheme(raw.resolvedTheme, mode === 'light' ? 'light' : 'dark')
	return {
		themeMode: mode,
		resolvedTheme: resolved,
		tokensVersion: token(raw.tokensVersion, DEFAULT_PLATFORM_APPEARANCE.tokensVersion),
		tokens: {
			brand: token(rawTokens.brand, INDOFUN_PLATFORM_THEME_TOKENS.brand),
			brand2: token(rawTokens.brand2, INDOFUN_PLATFORM_THEME_TOKENS.brand2),
			accent: token(rawTokens.accent, INDOFUN_PLATFORM_THEME_TOKENS.accent),
		},
	}
}

export function normalizeAppearancePreference(value: unknown): ExtensionAppearancePreference {
	const raw = isObject(value) ? value : {}
	return {
		mode: appearanceMode(raw.mode),
		platform: normalizeExtensionAppearance(raw.platform),
	}
}

export function resolveExtensionTheme(
	preference: ExtensionAppearancePreference,
	systemPrefersDark: () => boolean
): ExtensionTheme {
	if (preference.mode === 'dark' || preference.mode === 'light') return preference.mode
	if (preference.mode === 'system') return systemPrefersDark() ? 'dark' : 'light'
	return preference.platform.resolvedTheme
}

export function applyExtensionAppearancePreference(
	preference: ExtensionAppearancePreference,
	element: HTMLElement = document.documentElement,
	systemPrefersDark: () => boolean = () => matchMedia('(prefers-color-scheme: dark)').matches
): ExtensionTheme {
	const theme = resolveExtensionTheme(preference, systemPrefersDark)
	element.classList.toggle('dark', theme === 'dark')
	element.style.setProperty('--primary', preference.platform.tokens.brand)
	element.style.setProperty('--ring', preference.platform.tokens.brand)
	element.style.setProperty('--sidebar-primary', preference.platform.tokens.brand)
	element.style.setProperty('--chart-4', preference.platform.tokens.brand2)
	element.style.setProperty('--chart-2', preference.platform.tokens.accent)
	element.style.setProperty('--indofun-brand-2', preference.platform.tokens.brand2)
	element.style.setProperty('--indofun-accent', preference.platform.tokens.accent)
	return theme
}

export async function readExtensionAppearancePreference(): Promise<ExtensionAppearancePreference> {
	const result = await chrome.storage.local.get(['advancedConfig', 'platformAppearance'])
	const advancedConfig = isObject(result.advancedConfig) ? result.advancedConfig : {}
	return normalizeAppearancePreference({
		mode: advancedConfig.appearanceMode,
		platform: result.platformAppearance,
	})
}

export async function savePlatformAppearanceSnapshot(
	appearance: unknown
): Promise<PlatformAppearanceSnapshot> {
	const platform = normalizeExtensionAppearance(appearance)
	await chrome.storage.local.set({ platformAppearance: platform })
	return platform
}
