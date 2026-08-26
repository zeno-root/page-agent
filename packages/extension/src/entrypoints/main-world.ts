import type { AgentActivity, AgentStatus, ExecutionResult, HistoricalEvent } from '@page-agent/core'

import { buildPageAgentExecuteConfig, createDiscordBridgeApi } from '@/agent/pageBridgeAuth'
import { installPlatformBridgeMain } from '@/agent/platformBridge.main'

export type Execute = (task: string, config: ExecuteConfig) => Promise<ExecutionResult>

export interface PlatformAppearanceConfig {
	themeMode?: 'dark' | 'light' | 'system'
	resolvedTheme?: 'dark' | 'light'
	tokensVersion?: string
	tokens?: { brand?: string; brand2?: string; accent?: string }
}

export interface ExecuteConfig {
	baseURL: string
	model: string
	apiKey?: string
	discordConnectionId?: string | null
	targetTabId?: number

	/**
	 * Global system-level instructions for the agent.
	 * Equivalent to `AgentConfig.instructions.system`.
	 */
	systemInstruction?: string

	/**
	 * Whether to include the initial tab (that holds this main world script) in the task.
	 * @default true
	 */
	includeInitialTab?: boolean

	/** Control all unpinned tabs in the window instead of only the tab group. */
	experimentalIncludeAllTabs?: boolean

	onStatusChange?: (status: AgentStatus) => void
	onActivity?: (activity: AgentActivity) => void
	onHistoryUpdate?: (history: HistoricalEvent[]) => void
	appearance?: PlatformAppearanceConfig
}

export default defineUnlistedScript(() => {
	const targetOrigin = pageMessageTargetOrigin()
	if ((window as any).__PAGE_AGENT_MAIN_WORLD_V2_INSTALLED__ === true) {
		installPlatformBridgeMain(window, targetOrigin)
		return
	}
	;(window as any).__PAGE_AGENT_MAIN_WORLD_V2_INSTALLED__ = true
	let _lastId = 0
	function getId() {
		_lastId += 1
		return _lastId
	}

	const execute: Execute = async (task, config) => {
		if (typeof task !== 'string') throw new Error('Task must be a string')
		if (task.trim().length === 0) throw new Error('Task cannot be empty')
		if (!config) throw new Error('Config is required')
		if (!config.baseURL) throw new Error('Config must have a baseURL')
		if (!config.model) throw new Error('Config must have a model')

		const id = getId()

		const promise = new Promise<ExecutionResult>((resolve, reject) => {
			function handleMessage(e: MessageEvent) {
				if (e.source !== window) return

				const data = e.data
				if (typeof data !== 'object' || data === null) return
				if (data.channel !== 'PAGE_AGENT_EXT_RESPONSE') return
				if (data.id !== id) return

				// events

				if (data.action === 'status_change_event' && config.onStatusChange) {
					config.onStatusChange(data.payload)
					return
				}

				if (data.action === 'activity_event' && config.onActivity) {
					config.onActivity(data.payload)
					return
				}

				if (data.action === 'history_change_event' && config.onHistoryUpdate) {
					config.onHistoryUpdate(data.payload)
					return
				}

				if (data.action !== 'execute_result') return

				// execute_result

				window.removeEventListener('message', handleMessage)

				if (data.error) {
					reject(new Error(data.error))
				} else {
					resolve(data.payload)
				}
			}

			// @note will be removed on dispose or result
			window.addEventListener('message', handleMessage)
		})

		window.postMessage(
			{
				channel: 'PAGE_AGENT_EXT_REQUEST',
				id,
				action: 'execute',
				payload: {
					task,
					config: buildPageAgentExecuteConfig(config as unknown as Record<string, any>),
				},
			},
			targetOrigin
		)

		return promise
	}

	const setAppearance = async (appearance: PlatformAppearanceConfig) => {
		const id = getId()

		window.postMessage(
			{
				channel: 'PAGE_AGENT_EXT_REQUEST',
				id,
				action: 'setAppearance',
				payload: { appearance },
			},
			targetOrigin
		)
	}

	const stop = () => {
		const id = getId()

		window.postMessage(
			{
				channel: 'PAGE_AGENT_EXT_REQUEST',
				id,
				action: 'stop',
			},
			targetOrigin
		)
	}

	const discordBridge = createDiscordBridgeApi(window, targetOrigin, getId)

	;(window as any).PAGE_AGENT_EXT_VERSION = __VERSION__
	;(window as any).PAGE_AGENT_EXT = {
		version: __VERSION__,
		capabilities: ['execute', 'stop', 'appearance', ...discordBridge.capabilities],
		execute,
		stop,
		setAppearance,
		scanDiscordTabs: discordBridge.scanDiscordTabs,
		getDiscordTabSnapshot: discordBridge.getDiscordTabSnapshot,
		selectDiscordTarget: discordBridge.selectDiscordTarget,
		clearDiscordTarget: discordBridge.clearDiscordTarget,
		confirmDiscordAction: discordBridge.confirmDiscordAction,
		rejectDiscordAction: discordBridge.rejectDiscordAction,
	}
	installPlatformBridgeMain(window, targetOrigin)
})

function pageMessageTargetOrigin(): string {
	const origin = window.location.origin
	return origin && origin !== 'null' ? origin : '*'
}
