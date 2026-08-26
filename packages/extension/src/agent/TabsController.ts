import { isContentScriptAllowed } from './RemotePageController'

const PREFIX = '[TabsController]'

const debug = console.debug.bind(console, `\x1b[90m${PREFIX}\x1b[0m`)

function sendMessage(message: {
	type: 'TAB_CONTROL'
	action: TabAction
	payload?: any
}): Promise<any> {
	return chrome.runtime.sendMessage(message).catch((error) => {
		console.error(PREFIX, message.action, error)
		return null
	})
}

/**
 * Controller for managing browser tabs.
 * - live in the agent env (extension page or content script)
 * - no chrome apis. call sw for tab operations
 */
export class TabsController {
	currentTabId: number | null = null
	private fixedTargetTabId: number | null = null

	private disposed = false
	private port?: chrome.runtime.Port
	private portRetries = 0
	private reconnectTimer: ReturnType<typeof globalThis.setTimeout> | null = null

	private windowId: number | null = null
	private tabs: TabMeta[] = []
	private initialTabId: number | null = null
	private tabGroupId: number | null = null
	private experimentalIncludeAllTabs = false
	private task: string = ''
	private assertTargetCurrent: (() => Promise<void>) | null = null

	async init(task: string, options: TabsInitOptions = {}) {
		const { includeInitialTab = true, experimentalIncludeAllTabs = false, targetTabId } = options
		debug('init', task, options)

		if (this.disposed) {
			throw new Error('TabsController already disposed')
		}

		const storedCurrentTabId = await this.readStoredCurrentTabId()
		await this.updateCurrentTabId(null)
		this.disposed = false
		this.port = undefined
		this.portRetries = 0
		this.clearReconnectTimer()

		this.windowId = null
		this.tabs = []
		this.tabGroupId = null
		this.initialTabId = null
		this.experimentalIncludeAllTabs = experimentalIncludeAllTabs
		this.task = task
		this.fixedTargetTabId = Number.isInteger(targetTabId) ? Number(targetTabId) : null
		this.assertTargetCurrent = typeof options.assertTargetCurrent === 'function'
			? options.assertTargetCurrent
			: null

		if (this.fixedTargetTabId !== null) {
			const target = await sendMessage({
				type: 'TAB_CONTROL', action: 'get_tab_info', payload: { tabId: this.fixedTargetTabId },
			})
			if (
				target?.id !== this.fixedTargetTabId || !Number.isInteger(target?.windowId) ||
				!isContentScriptAllowed(target?.url)
			) throw targetChangedError()
			this.initialTabId = this.fixedTargetTabId
			this.windowId = target.windowId
			this.addTab({
				id: this.fixedTargetTabId,
				windowId: target.windowId,
				isInitial: true,
				url: target.url,
				title: target.title,
				status: target.status,
			})
			this.currentTabId = this.fixedTargetTabId
			this.connectTabEvents()
			await this.createTabGroup([this.fixedTargetTabId])
			await this.updateCurrentTabId(this.fixedTargetTabId)
			return
		}

		const activeTabResult = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'get_active_tab',
		})

		this.initialTabId = activeTabResult.tab?.id
		this.windowId = activeTabResult.tab?.windowId

		if (!this.initialTabId || !this.windowId) {
			if (activeTabResult.error) {
				throw new Error(activeTabResult.error)
			} else {
				throw new Error('Failed to get active tab')
			}
		}

		this.connectTabEvents()

		if (experimentalIncludeAllTabs) {
			const allTabs = await sendMessage({
				type: 'TAB_CONTROL',
				action: 'get_window_tabs',
				payload: { windowId: this.windowId },
			})
			for (const tab of allTabs.tabs as chrome.tabs.Tab[]) {
				if (tab.id && !tab.pinned && isContentScriptAllowed(tab.url)) {
					this.addTab({
						id: tab.id,
						isInitial: tab.id === this.initialTabId,
						url: tab.url,
						title: tab.title,
						status: tab.status,
					})
				}
			}
			const preferredTabId =
				this.findTrackedTabId(storedCurrentTabId) ?? this.findTrackedTabId(this.initialTabId)
			if (preferredTabId) {
				this.currentTabId = preferredTabId
				await this.createTabGroup([preferredTabId])
			}
		} else if (includeInitialTab) {
			const info = await sendMessage({
				type: 'TAB_CONTROL',
				action: 'get_tab_info',
				payload: { tabId: this.initialTabId },
			})

			if (isContentScriptAllowed(info.url) && !info.pinned) {
				this.addTab({
					id: this.initialTabId,
					isInitial: true,
					url: info.url,
					title: info.title,
					status: info.status,
				})

				this.currentTabId =
					this.findTrackedTabId(storedCurrentTabId) ?? this.findTrackedTabId(this.initialTabId)

				await this.createTabGroup([this.initialTabId])
			}
		}

		await this.updateCurrentTabId(this.currentTabId)
	}

	async openNewTab(url: string): Promise<string> {
		if (this.fixedTargetTabId !== null) throw targetChangedError()
		debug('openNewTab', url)

		const result = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'open_new_tab',
			payload: { url },
		})

		if (!result.success) {
			throw new Error(`Failed to open new tab: ${result.error}`)
		}

		const tabId = result.tabId as number

		this.addTab({
			id: tabId,
			isInitial: false,
		})

		await this.switchToTab(tabId)

		if (!this.tabGroupId) {
			await this.createTabGroup([tabId])
		} else {
			await sendMessage({
				type: 'TAB_CONTROL',
				action: 'add_tab_to_group',
				payload: { tabId: result.tabId, groupId: this.tabGroupId },
			})
		}

		await this.waitUntilTabLoaded(tabId)

		return `✅ Opened new tab ID ${tabId} with URL ${url}`
	}

	async switchToTab(tabId: number): Promise<string> {
		debug('switchToTab', tabId)
		if (this.fixedTargetTabId !== null && tabId !== this.fixedTargetTabId) {
			throw targetChangedError()
		}

		const targetTab = this.tabs.find((t) => t.id === tabId)
		if (!targetTab) {
			throw new Error(`Tab ID ${tabId} not found in tab list.`)
		}

		await this.updateCurrentTabId(tabId)

		return `✅ Switched to tab ID ${tabId}.`
	}

	async closeTab(tabId: number): Promise<string> {
		debug('closeTab', tabId)
		if (this.fixedTargetTabId !== null) throw targetChangedError()

		const targetTab = this.tabs.find((t) => t.id === tabId)
		if (!targetTab) {
			throw new Error(`Tab ID ${tabId} not found in tab list.`)
		}
		if (targetTab.isInitial) {
			throw new Error(`Cannot close the initial tab ID ${tabId}.`)
		}

		const result = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'close_tab',
			payload: { tabId },
		})

		if (result.success) {
			this.tabs = this.tabs.filter((t) => t.id !== tabId)
			if (this.currentTabId === tabId) {
				const newCurrentTab = this.tabs[this.tabs.length - 1] || null
				if (newCurrentTab) {
					await this.switchToTab(newCurrentTab.id)
				} else {
					await this.updateCurrentTabId(null)
				}
			}

			return `✅ Closed tab ID ${tabId}.`
		} else {
			throw new Error(`Failed to close tab ID ${tabId}: ${result.error}`)
		}
	}

	async listTabs(): Promise<TabMeta[]> {
		const list: TabMeta[] = []
		for (const tab of this.tabs) {
			try {
				const latest = await this.getTabInfo(tab.id)
				list.push({
					...tab,
					url: latest.url,
					title: latest.title,
					isCurrent: this.currentTabId === tab.id,
				})
			} catch {
				list.push({ ...tab, isCurrent: this.currentTabId === tab.id })
			}
		}
		return list
	}

	async getCurrentTab(): Promise<TabMeta | null> {
		if (!this.currentTabId) return null
		const tab = this.tabs.find((t) => t.id === this.currentTabId)
		if (!tab) return null
		const [current] = await this.listTabs().then((tabs) => tabs.filter((t) => t.id === tab.id))
		return current || tab
	}

	async activateTab(tabId: number): Promise<string> {
		debug('activateTab', tabId)
		if (this.fixedTargetTabId !== null && tabId !== this.fixedTargetTabId) {
			throw targetChangedError()
		}
		this.assertTrackedTab(tabId)

		const result = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'activate_tab',
			payload: { tabId },
		})

		if (!result?.success) {
			throw new Error(`Failed to activate tab ID ${tabId}: ${result?.error}`)
		}

		await this.updateCurrentTabId(tabId)
		return `✅ Activated tab ID ${tabId}.`
	}

	async reloadTab(tabId?: number): Promise<string> {
		const targetTabId = this.resolveTabId(tabId)
		debug('reloadTab', targetTabId)
		const tab = this.assertTrackedTab(targetTabId)

		const result = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'reload_tab',
			payload: { tabId: targetTabId },
		})

		if (!result?.success) {
			throw new Error(`Failed to reload tab ID ${targetTabId}: ${result?.error}`)
		}

		tab.status = 'loading'
		return `✅ Reloaded tab ID ${targetTabId}.`
	}

	async goBack(tabId?: number): Promise<string> {
		const targetTabId = this.resolveTabId(tabId)
		debug('goBack', targetTabId)
		this.assertTrackedTab(targetTabId)

		const result = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'go_back',
			payload: { tabId: targetTabId },
		})

		if (!result?.success) {
			throw new Error(`Failed to go back in tab ID ${targetTabId}: ${result?.error}`)
		}

		return `✅ Navigated back in tab ID ${targetTabId}.`
	}

	async goForward(tabId?: number): Promise<string> {
		const targetTabId = this.resolveTabId(tabId)
		debug('goForward', targetTabId)
		this.assertTrackedTab(targetTabId)

		const result = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'go_forward',
			payload: { tabId: targetTabId },
		})

		if (!result?.success) {
			throw new Error(`Failed to go forward in tab ID ${targetTabId}: ${result?.error}`)
		}

		return `✅ Navigated forward in tab ID ${targetTabId}.`
	}

	async captureVisibleTab(): Promise<string> {
		if (!this.windowId) throw new Error('TabsController not initialized.')
		debug('captureVisibleTab', this.windowId)
		if (this.fixedTargetTabId !== null) {
			await this.assertTargetCurrent?.()
			await this.activateTab(this.fixedTargetTabId)
			await this.assertTargetCurrent?.()
		}

		const result = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'capture_visible_tab',
			payload: {
				windowId: this.windowId,
				...(this.fixedTargetTabId !== null ? { tabId: this.fixedTargetTabId } : {}),
			},
		})

		if (!result?.success) {
			if (result?.error === 'DISCORD_TARGET_CHANGED') throw targetChangedError()
			throw new Error(`Failed to capture visible tab: ${result?.error}`)
		}
		if (this.fixedTargetTabId !== null) await this.assertTargetCurrent?.()

		const dataUrl = String(result.dataUrl || '')
		const preview = dataUrl.length > 140 ? `${dataUrl.slice(0, 140)}...` : dataUrl
		return `✅ Captured visible tab (${dataUrl.length} chars): ${preview}`
	}

	private async createTabGroup(tabIds: number[]) {
		const result = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'create_tab_group',
			payload: { tabIds, windowId: this.windowId },
		})

		if (!result?.success) {
			throw new Error(`Failed to create tab group: ${result?.error}`)
		}

		this.tabGroupId = result.groupId as number

		await sendMessage({
			type: 'TAB_CONTROL',
			action: 'update_tab_group',
			payload: {
				groupId: this.tabGroupId,
				properties: {
					title: `PageAgent(${this.task})`,
					color: randomColor(),
					collapsed: false,
				},
			},
		})
	}

	private addTab(meta: TabMeta) {
		if (this.tabs.find((t) => t.id === meta.id)) return
		this.tabs.push(meta)
	}

	async updateCurrentTabId(tabId: number | null) {
		debug('updateCurrentTabId', tabId)

		this.currentTabId = tabId
		await chrome.storage.local.set({ currentTabId: tabId })
	}

	private async readStoredCurrentTabId(): Promise<number | null> {
		const result = await chrome.storage.local.get('currentTabId')
		return typeof result.currentTabId === 'number' ? result.currentTabId : null
	}

	private findTrackedTabId(tabId: number | null): number | null {
		if (typeof tabId !== 'number') return null
		return this.tabs.some((tab) => tab.id === tabId) ? tabId : null
	}

	async getTabInfo(tabId: number): Promise<{ title: string; url: string; id?: number; windowId?: number }> {
		// use cached tab info if available
		const tabMeta = this.tabs.find((t) => t.id === tabId)
		if (tabMeta && tabMeta.url && tabMeta.title) {
			return { title: tabMeta.title, url: tabMeta.url }
		}

		// otherwise, pull the latest tab info from the background script
		debug('getTabInfo: pulling from background script', tabId)
		const result = await sendMessage({
			type: 'TAB_CONTROL',
			action: 'get_tab_info',
			payload: { tabId },
		})

		if (tabMeta) {
			tabMeta.url = result.url
			tabMeta.title = result.title
		}

		return result
	}

	async summarizeTabs(): Promise<string> {
		const summaries = [`| Tab ID | URL | Title | Current |`, `|-----|-----|-----|-----|`]
		for (const tab of this.tabs) {
			const { title, url } = await this.getTabInfo(tab.id)
			summaries.push(
				`| ${tab.id} | ${url} | ${title} | ${this.currentTabId === tab.id ? '✅' : ''} |`
			)
		}
		if (!this.tabs.length) {
			summaries.push('\nNo tabs available. Open a tab if needed.')
		}

		return summaries.join('\n')
	}

	async waitUntilTabLoaded(tabId?: number, timeoutMS = 4_000): Promise<string> {
		const targetTabId = this.resolveTabId(tabId)
		const tab = this.assertTrackedTab(targetTabId)

		if (tab.status === 'unloaded') throw new Error(`Tab ID ${targetTabId} is unloaded.`)
		if (tab.status === 'complete') return `✅ Tab ID ${targetTabId} is loaded.`

		debug('waitUntilTabLoaded', targetTabId, timeoutMS)
		const loaded = await waitUntil(() => tab.status === 'complete', timeoutMS)
		if (!loaded) throw new Error(`Timed out waiting for tab ID ${targetTabId} to load.`)
		return `✅ Tab ID ${targetTabId} finished loading.`
	}

	/**
	 * Connect to background SW via port to receive tab change events.
	 *
	 * @note Port is 1:1 (runtime.connect → background SW has no frames),
	 * so onDisconnect fires exactly once and we can safely reconnect.
	 */
	private connectTabEvents() {
		this.clearReconnectTimer()

		const port = chrome.runtime.connect({ name: 'tab-events' })
		this.port = port

		port.onMessage.addListener((message: any) => {
			if (this.disposed) return
			this.portRetries = 0

			if (message.action === 'created') {
				const tab = message.payload.tab as chrome.tabs.Tab
				const shouldTrack = this.experimentalIncludeAllTabs || tab.groupId === this.tabGroupId
				if (shouldTrack && tab.id != null) {
					this.addTab({ id: tab.id, isInitial: false })
					this.switchToTab(tab.id)
				}
			} else if (message.action === 'removed') {
				const { tabId } = message.payload as { tabId: number }
				const targetTab = this.tabs.find((t) => t.id === tabId)
				if (targetTab) {
					this.tabs = this.tabs.filter((t) => t.id !== tabId)
					if (this.currentTabId === tabId) {
						const newCurrentTab = this.tabs[this.tabs.length - 1] || null
						if (newCurrentTab) {
							this.switchToTab(newCurrentTab.id)
						} else {
							this.updateCurrentTabId(null)
						}
					}
				}
			} else if (message.action === 'updated') {
				const { tabId, tab } = message.payload as { tabId: number; tab: chrome.tabs.Tab }
				const targetTab = this.tabs.find((t) => t.id === tabId)
				if (targetTab) {
					targetTab.url = tab.url
					targetTab.title = tab.title
					targetTab.status = tab.status
				}
			}
		})

		port.onDisconnect.addListener(() => {
			if (this.port === port) this.port = undefined
			if (this.disposed) return
			if (this.portRetries >= 7) {
				console.warn(PREFIX, 'tab events port failed after 7 retries, giving up')
				return
			}
			const delayMs = Math.min(2_000, 100 * 2 ** this.portRetries)
			debug('port disconnected, reconnecting...', { delayMs })
			this.portRetries++
			this.reconnectTimer = globalThis.setTimeout(() => {
				this.reconnectTimer = null
				if (this.disposed) return
				this.connectTabEvents()
				void this.refreshTrackedTabs()
			}, delayMs)
		})
	}

	dispose() {
		debug('dispose')
		this.disposed = true
		this.clearReconnectTimer()
		this.port?.disconnect()
		this.port = undefined
	}

	private clearReconnectTimer() {
		if (this.reconnectTimer !== null) {
			globalThis.clearTimeout(this.reconnectTimer)
			this.reconnectTimer = null
		}
	}

	private async refreshTrackedTabs() {
		if (!this.windowId || this.tabs.length === 0) return

		try {
			const result = await sendMessage({
				type: 'TAB_CONTROL',
				action: 'get_window_tabs',
				payload: { windowId: this.windowId },
			})
			if (!Array.isArray(result?.tabs)) return

			const latestTabs = new Map<number, chrome.tabs.Tab>()
			for (const tab of result.tabs as chrome.tabs.Tab[]) {
				if (tab.id != null) latestTabs.set(tab.id, tab)
			}

			this.tabs = this.tabs
				.filter((tab) => latestTabs.has(tab.id))
				.map((tab) => {
					const latest = latestTabs.get(tab.id)
					return {
						...tab,
						url: latest?.url ?? tab.url,
						title: latest?.title ?? tab.title,
						status: latest?.status ?? tab.status,
					}
				})

			if (this.currentTabId != null && !this.tabs.some((tab) => tab.id === this.currentTabId)) {
				await this.updateCurrentTabId(this.tabs.at(-1)?.id ?? null)
			}
		} catch (error) {
			console.warn(PREFIX, 'failed to refresh tracked tabs after reconnect', error)
		}
	}

	private resolveTabId(tabId?: number): number {
		const targetTabId = tabId ?? this.currentTabId
		if (!targetTabId) throw new Error('No current tab selected.')
		return targetTabId
	}

	private assertTrackedTab(tabId: number): TabMeta {
		const tab = this.tabs.find((t) => t.id === tabId)
		if (!tab) throw new Error(`Tab ID ${tabId} not found in tab list.`)
		return tab
	}
}

export interface TabsInitOptions {
	includeInitialTab?: boolean
	experimentalIncludeAllTabs?: boolean
	targetTabId?: number
	assertTargetCurrent?: () => Promise<void>
}

export type TabAction =
	| 'get_active_tab'
	| 'get_tab_info'
	| 'open_new_tab'
	| 'activate_tab'
	| 'reload_tab'
	| 'go_back'
	| 'go_forward'
	| 'capture_visible_tab'
	| 'create_tab_group'
	| 'update_tab_group'
	| 'add_tab_to_group'
	| 'close_tab'
	| 'get_tab_title'
	| 'get_window_tabs'

interface TabMeta {
	id: number
	windowId?: number
	isInitial: boolean
	isCurrent?: boolean
	url?: string
	title?: string
	status?: 'loading' | 'unloaded' | 'complete'
}

function targetChangedError(): Error & { code: string } {
	const error = new Error('DISCORD_TARGET_CHANGED') as Error & { code: string }
	error.code = 'DISCORD_TARGET_CHANGED'
	return error
}

const TAB_GROUP_COLORS = ['blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan'] as const

type TabGroupColor = (typeof TAB_GROUP_COLORS)[number]

function randomColor(): TabGroupColor {
	return TAB_GROUP_COLORS[Math.floor(Math.random() * TAB_GROUP_COLORS.length)]
}

/**
 * Wait until condition becomes true
 * @returns Returns when condition becomes true, throws otherwise
 * @param timeoutMS Timeout in milliseconds, default 1 minutes, throws error on timeout
 * @param error Error object to reject on timeout. If not provided, will resolve with false
 */
export async function waitUntil(
	check: () => boolean | Promise<boolean>,
	timeoutMS = 60_000,
	error?: string
): Promise<boolean> {
	if (await check()) return true

	return new Promise((resolve, reject) => {
		const start = Date.now()
		const poll = async () => {
			if (await check()) return resolve(true)
			if (Date.now() - start > timeoutMS) {
				if (error) {
					return reject(new Error(error))
				} else {
					return resolve(false)
				}
			}
			setTimeout(poll, 100)
		}
		setTimeout(poll, 100)
	})
}
