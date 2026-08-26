import { type AgentConfig, PageAgentCore } from '@page-agent/core'
import type { UploadFilePayload } from '@page-agent/page-controller'

import { RemotePageController } from './RemotePageController'
import { TabsController } from './TabsController'
import { withExtensionBackgroundFetch } from './backgroundFetch'
import SYSTEM_PROMPT from './system_prompt.md?raw'
import { createTabTools } from './tabTools'
import {
	activateDiscordConfirmationGate,
	DiscordConfirmationGate,
	type DiscordRiskConfirmation,
} from './discord/DiscordConfirmationGate'

/** Detect user language from browser settings */
function detectLanguage(): 'en-US' | 'zh-CN' {
	const lang = navigator.language || navigator.languages?.[0] || 'en-US'
	return lang.startsWith('zh') ? 'zh-CN' : 'en-US'
}

interface MultiPageAgentConfig extends AgentConfig {
	includeInitialTab?: boolean
	experimentalIncludeAllTabs?: boolean
	enableJavascriptExecution?: boolean
	getSelectedUploadFile?: () => UploadFilePayload | null
	discordConnectionId?: string | null
	targetTabId?: number
}

export interface DiscordTaskContext {
	discordConnectionId: string | null
	targetTabId: number
}

interface DiscordTargetSnapshot {
	tabId: number
	origin: string
	username?: string | null
	displayName?: string | null
	avatarUrl?: string | null
	loginState?: string
}

type DiscordSnapshotReader = (tabId: number) => Promise<DiscordTargetSnapshot | null>

export class DiscordTaskTargetBinding {
	readonly context: DiscordTaskContext
	private frozenSnapshot: DiscordTargetSnapshot | null = null

	constructor(context: DiscordTaskContext, private readonly getSnapshot: DiscordSnapshotReader) {
		this.context = Object.freeze({
			discordConnectionId: context.discordConnectionId,
			targetTabId: context.targetTabId,
		})
	}

	async freeze(): Promise<void> {
		const snapshot = await this.getSnapshot(this.context.targetTabId)
		if (!isValidDiscordTargetSnapshot(snapshot, this.context.targetTabId)) throw targetChangedError()
		this.frozenSnapshot = { ...snapshot }
	}

	async assertCurrent(): Promise<void> {
		if (!this.frozenSnapshot) throw targetChangedError()
		const current = await this.getSnapshot(this.context.targetTabId)
		if (!isValidDiscordTargetSnapshot(current, this.context.targetTabId)) throw targetChangedError()
		for (const key of ['tabId', 'origin', 'username', 'displayName', 'avatarUrl', 'loginState'] as const) {
			if (targetIdentityValue(current, key) !== targetIdentityValue(this.frozenSnapshot, key)) {
				throw targetChangedError()
			}
		}
	}
}

function targetIdentityValue(
	snapshot: DiscordTargetSnapshot,
	key: 'tabId' | 'origin' | 'username' | 'displayName' | 'avatarUrl' | 'loginState'
): string | number | null {
	const value = snapshot[key]
	if (key === 'username' || key === 'displayName') {
		return typeof value === 'string' ? value.trim().toLowerCase() : null
	}
	if (key === 'avatarUrl' && typeof value === 'string') {
		try {
			const url = new URL(value)
			return `${url.origin}${url.pathname}`
		} catch {
			return null
		}
	}
	return value ?? null
}

function isValidDiscordTargetSnapshot(
	snapshot: DiscordTargetSnapshot | null,
	tabId: number
): snapshot is DiscordTargetSnapshot {
	if (!snapshot || snapshot.tabId !== tabId) return false
	try {
		const origin = new URL(snapshot.origin)
		return origin.origin === snapshot.origin && origin.protocol === 'https:' &&
			(origin.hostname === 'discord.com' || origin.hostname.endsWith('.discord.com'))
	} catch {
		return false
	}
}

function targetChangedError(): Error & { code: string } {
	const error = new Error('DISCORD_TARGET_CHANGED') as Error & { code: string }
	error.code = 'DISCORD_TARGET_CHANGED'
	return error
}

async function readDiscordTargetSnapshot(tabId: number): Promise<DiscordTargetSnapshot | null> {
	try {
		const response = await chrome.runtime.sendMessage({ type: 'DISCORD_TARGET_SNAPSHOT_V1', tabId })
		return response?.success === true ? response.snapshot : null
	} catch {
		return null
	}
}

/**
 * MultiPageAgent
 * - use with extension
 * - can be used from a side panel or a content script
 */
export class MultiPageAgent extends PageAgentCore {
	private readonly remotePageController: RemotePageController

	constructor(config: MultiPageAgentConfig) {
		// multi page controller
		const tabsController = new TabsController()
		const confirmationGate = new DiscordConfirmationGate()
		let activeTaskId = ''
		let deactivateConfirmationGate: (() => void) | null = null
		const targetBinding = Number.isInteger(config.targetTabId)
			? new DiscordTaskTargetBinding({
				discordConnectionId: typeof config.discordConnectionId === 'string'
					? config.discordConnectionId
					: null,
				targetTabId: Number(config.targetTabId),
			}, readDiscordTargetSnapshot)
			: null
		const pageController = new RemotePageController(tabsController, {
			getSelectedUploadFile: config.getSelectedUploadFile,
			discordConfirmation: {
				gate: confirmationGate,
				getTaskContext: () => activeTaskId
					? {
						taskId: activeTaskId,
						connectionId: typeof config.discordConnectionId === 'string'
							? config.discordConnectionId
							: null,
						tabId: Number.isInteger(config.targetTabId)
							? Number(config.targetTabId)
							: Number(tabsController.currentTabId),
					}
					: null,
				onConfirmationRequired: emitDiscordConfirmationRequired,
				assertTargetCurrent: targetBinding ? () => targetBinding.assertCurrent() : undefined,
			},
		})
		const customTools = createTabTools(tabsController, {
			sendDiscordDirectMessage: (input) => pageController.sendDiscordDirectMessage(input),
		})

		// system prompt - auto-detect language if not specified
		const language = config.language ?? detectLanguage()
		const targetLanguage = language === 'zh-CN' ? '中文' : 'English'
		const systemPrompt = SYSTEM_PROMPT.replace(
			/Default working language: \*\*.*?\*\*/,
			`Default working language: **${targetLanguage}**`
		)

		const includeInitialTab = config.includeInitialTab ?? true
		const experimentalIncludeAllTabs = config.experimentalIncludeAllTabs ?? false

		/**
		 * Project agent status into chrome.storage. The content script polls
		 * `isAgentRunning` + `agentHeartbeat` (eventually consistent by design).
		 *
		 * When the agent is in side-panel and user closed the side-panel.
		 * There is no chance for isAgentRunning to be set false.
		 * (unload event doesn't work well in side panel.)
		 * (I'm trying not to use long-lived connection because the lifecycle of a sw is hard to predict.)
		 * This heartbeat mechanism acts as a backup.
		 */
		let heartBeatInterval: number | null = null

		super({
			...withExtensionBackgroundFetch(config),
			experimentalScriptExecutionTool: Boolean(config.enableJavascriptExecution),
			pageController: pageController as any,
			customTools: customTools,
			customSystemPrompt: systemPrompt,

			onBeforeTask: async (agent) => {
				pageController.resetSensitiveDiscordMutation()
				activeTaskId = agent.taskId
				deactivateConfirmationGate = activateDiscordConfirmationGate(confirmationGate)
				await targetBinding?.freeze()
				await tabsController.init(agent.task, {
					includeInitialTab,
					experimentalIncludeAllTabs,
					targetTabId: targetBinding?.context.targetTabId,
					assertTargetCurrent: targetBinding ? () => targetBinding.assertCurrent() : undefined,
				})
				const selectedUploadFile = config.getSelectedUploadFile?.()
				if (selectedUploadFile) {
					agent.pushObservation(
						`User-selected upload file available: ${selectedUploadFile.name} (${selectedUploadFile.size ?? 'unknown'} bytes).`
					)
				}
			},

			onBeforeStep: async (agent) => {
				await targetBinding?.assertCurrent()
				if (targetBinding && tabsController.currentTabId !== targetBinding.context.targetTabId) {
					throw targetChangedError()
				}
				if (!tabsController.currentTabId) return
				// make sure the current tab is loaded before the step starts
				await tabsController.waitUntilTabLoaded(tabsController.currentTabId!)
			},

			onAfterTask: async (agent) => {
				confirmationGate?.revokeTask(agent.taskId)
				activeTaskId = ''
			},

			onDispose: () => {
				if (activeTaskId) confirmationGate?.revokeTask(activeTaskId)
				activeTaskId = ''
				deactivateConfirmationGate?.()
				deactivateConfirmationGate = null
				if (heartBeatInterval) {
					clearInterval(heartBeatInterval)
					heartBeatInterval = null
				}
				chrome.storage.local.set({ isAgentRunning: false }).catch(console.error)

				tabsController.dispose()
			},
		})
		this.remotePageController = pageController

		this.addEventListener('statuschange', () => {
			const running = this.status === 'running'

			if (running && !heartBeatInterval) {
				heartBeatInterval = window.setInterval(() => {
					void chrome.storage.local.set({ agentHeartbeat: Date.now() })
				}, 1_000)
			} else if (!running && heartBeatInterval) {
				clearInterval(heartBeatInterval)
				heartBeatInterval = null
			}

			chrome.storage.local.set({ isAgentRunning: running }).catch(console.error)
			if (!running && activeTaskId) {
				confirmationGate?.revokeTask(activeTaskId)
				activeTaskId = ''
			}
		})
	}

	get hasSensitiveDiscordMutation(): boolean {
		return this.remotePageController.hasSensitiveDiscordMutation
	}
}

export const DISCORD_CONFIRMATION_REQUIRED_EVENT = 'page-agent-discord-confirmation-required'

function emitDiscordConfirmationRequired(confirmation: DiscordRiskConfirmation): void {
	window.dispatchEvent(new CustomEvent(DISCORD_CONFIRMATION_REQUIRED_EVENT, { detail: confirmation }))
}
