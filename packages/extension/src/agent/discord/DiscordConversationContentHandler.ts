import { isTrustedDiscordLocation, observeDiscordDocument } from './DiscordDomAdapter'
import {
	currentDiscordComposer,
	currentDiscordMessageContainer,
	isDiscordConversationReadMessage,
	readDiscordConversation,
} from './DiscordConversationReader'
import { sendDiscordDirectMessage } from './DiscordMessageSender'
import {
	discordDirectMessageChannelId,
	isDiscordSessionsScanMessage,
	observeDiscordSessionIndex,
} from './DiscordSessionIndex'
import type { DiscordTargetRegistry } from './types'

type PrivateAccountFingerprint = readonly [
	username: string | null,
	displayName: string | null,
	avatarUrl: string | null,
]

interface HistoryWrapperMeta {
	active: boolean
	previous: History['pushState']
}

const historyPushWrappers = new WeakMap<History['pushState'], HistoryWrapperMeta>()
const historyReplaceWrappers = new WeakMap<History['replaceState'], HistoryWrapperMeta>()

type ConversationBinding = {
	targetRef: string
	conversationNonce: string
	route: string
	target: Element
	messageContainer: HTMLElement
	composer: HTMLElement
	account: PrivateAccountFingerprint
	targetSummary: string
}

export type DiscordConversationContentHandler = ((message: unknown) => unknown | undefined) & {
	dispose(): void
}

export function createDiscordConversationContentHandler({
	document,
	location,
	registry,
}: {
	document: Document
	location: Location
	registry: DiscordTargetRegistry
}): DiscordConversationContentHandler {
	let indexedAccountFingerprint: PrivateAccountFingerprint | null = null
	let currentConversation: ConversationBinding | null = null
	let bindingObserver: MutationObserver | null = null
	let lifecycleEpoch = 0
	const clearBinding = () => {
		currentConversation = null
		bindingObserver?.disconnect()
		bindingObserver = null
	}
	const invalidate = () => {
		lifecycleEpoch += 1
		clearBinding()
	}
	const validateBinding = (): boolean => {
		const binding = currentConversation
		if (!binding) return false
		if (bindingError(binding)) {
			invalidate()
			return false
		}
		return true
	}
	const bindingError = (binding: ConversationBinding):
		'DISCORD_SEND_ACCOUNT_CHANGED' | 'DISCORD_SEND_CONVERSATION_STALE' | null => {
		if (!sameDiscordAccount(binding.account, observeDiscordDocument(document, location))) {
			return 'DISCORD_SEND_ACCOUNT_CHANGED'
		}
		if (currentRoute(document) !== binding.route || !binding.target.isConnected ||
			!binding.messageContainer.isConnected || !binding.composer.isConnected ||
			registry.resolveFriend(binding.targetRef) !== binding.target) {
			return 'DISCORD_SEND_CONVERSATION_STALE'
		}
		const channelId = discordDirectMessageChannelId(binding.target)
		if (!channelId || currentDiscordMessageContainer(document, channelId) !== binding.messageContainer ||
			currentDiscordComposer(document, channelId, binding.messageContainer) !== binding.composer) {
			return 'DISCORD_SEND_CONVERSATION_STALE'
		}
		return null
	}
	const lifecycleInvalidate = () => invalidate()
	const window = document.defaultView
	window?.addEventListener('popstate', lifecycleInvalidate)
	window?.addEventListener('hashchange', lifecycleInvalidate)
	window?.addEventListener('pagehide', lifecycleInvalidate)
	const history = window?.history
	const originalPushState = history?.pushState
	const originalReplaceState = history?.replaceState
	let pushWrapper: History['pushState'] | null = null
	let replaceWrapper: History['replaceState'] | null = null
	if (history && originalPushState && originalReplaceState) {
		pushWrapper = function (this: History, ...args) {
			lifecycleInvalidate()
			return originalPushState.apply(this, args)
		}
		replaceWrapper = function (this: History, ...args) {
			lifecycleInvalidate()
			return originalReplaceState.apply(this, args)
		}
		historyPushWrappers.set(pushWrapper, { active: true, previous: originalPushState })
		historyReplaceWrappers.set(replaceWrapper, { active: true, previous: originalReplaceState })
		history.pushState = pushWrapper
		history.replaceState = replaceWrapper
	}
	const handler = ((message: unknown): unknown | undefined => {
		if (!isTrustedDiscordLocation(location)) return
		if (isDiscordSessionsScanMessage(message)) {
			indexedAccountFingerprint = null
			invalidate()
			const snapshot = observeDiscordSessionIndex(document, { generation: message.generation, registry })
			indexedAccountFingerprint = accountFingerprint(observeDiscordDocument(document, location))
			return snapshot
		}
		if (isDiscordConversationReadMessage(message)) {
			try {
				if (!sameDiscordAccount(indexedAccountFingerprint, observeDiscordDocument(document, location))) {
					return { errorCode: 'DISCORD_CONVERSATION_ACCOUNT_CHANGED' }
				}
				const snapshot = readDiscordConversation(document, { ...message, registry })
				installBinding(snapshot.targetRef, snapshot.conversationNonce)
				return snapshot
			} catch (error) {
				const errorCode = typeof (error as { code?: unknown })?.code === 'string'
					? (error as { code: string }).code
					: 'DISCORD_CONVERSATION_UNSUPPORTED'
				return { errorCode: normalizeConversationError(errorCode) }
			}
		}
		if (isDiscordDirectMessagePrepareMessage(message)) {
			if (!currentConversation || currentConversation.targetRef !== message.targetRef ||
				currentConversation.conversationNonce !== message.conversationNonce || !validateBinding()) {
				return failed('DISCORD_SEND_CONVERSATION_STALE')
			}
			return { targetSummary: currentConversation.targetSummary }
		}
		if (!isDiscordDirectMessageSendMessage(message)) return
		if (!sameDiscordAccount(indexedAccountFingerprint, observeDiscordDocument(document, location))) {
			invalidate()
			return failed('DISCORD_SEND_ACCOUNT_CHANGED')
		}
		if (!currentConversation || currentConversation.targetRef !== message.targetRef ||
			currentConversation.conversationNonce !== message.conversationNonce || !validateBinding()) {
			return failed('DISCORD_SEND_CONVERSATION_STALE')
		}
		const frozenBinding = currentConversation
		const frozenLifecycleEpoch = lifecycleEpoch
		clearBinding()
		return sendDiscordDirectMessage({
			...message,
			document,
			registry,
			accountNames: new Set(frozenBinding.account.filter((value): value is string => Boolean(value))),
			validateCurrentBinding: () => lifecycleEpoch === frozenLifecycleEpoch
				? bindingError(frozenBinding)
				: 'DISCORD_SEND_CONVERSATION_STALE',
		})
	}) as DiscordConversationContentHandler
	handler.dispose = () => {
		invalidate()
		window?.removeEventListener('popstate', lifecycleInvalidate)
		window?.removeEventListener('hashchange', lifecycleInvalidate)
		window?.removeEventListener('pagehide', lifecycleInvalidate)
		if (pushWrapper) historyPushWrappers.get(pushWrapper)!.active = false
		if (replaceWrapper) historyReplaceWrappers.get(replaceWrapper)!.active = false
		if (history && pushWrapper && history.pushState === pushWrapper) history.pushState = activeHistoryMethod(originalPushState!, historyPushWrappers)
		if (history && replaceWrapper && history.replaceState === replaceWrapper) history.replaceState = activeHistoryMethod(originalReplaceState!, historyReplaceWrappers)
	}
	return handler

	function installBinding(targetRef: string, conversationNonce: string): void {
		invalidate()
		const target = registry.resolveFriend(targetRef)
		const channelId = target ? discordDirectMessageChannelId(target) : null
		const messageContainer = channelId ? currentDiscordMessageContainer(document, channelId) : null
		const composer = channelId && messageContainer
			? currentDiscordComposer(document, channelId, messageContainer)
			: null
		const account = indexedAccountFingerprint
		const route = currentRoute(document)
		if (!target || !channelId || !messageContainer || !composer || !account || !route) return
		const targetSummary = friendSummary(target)
		if (!targetSummary) return
		currentConversation = { targetRef, conversationNonce, route, target, messageContainer, composer, account, targetSummary }
		const Observer = document.defaultView?.MutationObserver
		if (!Observer) {
			invalidate()
			return
		}
		bindingObserver = new Observer(() => { validateBinding() })
		bindingObserver.observe(document.body, {
			childList: true, subtree: true, characterData: true, attributes: true,
			attributeFilter: ['aria-current', 'data-active', 'data-channel-id', 'contenteditable'],
		})
	}
}

function activeHistoryMethod<T extends History['pushState'] | History['replaceState']>(
	method: T,
	wrappers: WeakMap<T, HistoryWrapperMeta>
): T {
	const meta = wrappers.get(method)
	return meta && !meta.active ? activeHistoryMethod(meta.previous as T, wrappers) : method
}

function friendSummary(target: Element): string | null {
	const name = target.querySelector('[class*="name_"], [class*="title_"]')?.textContent?.replace(/\s+/g, ' ').trim()
	if (!name || name.length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) return null
	return `Direct message with ${name}`
}

function isDiscordDirectMessagePrepareMessage(value: unknown): value is {
	type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1'; targetRef: string; conversationNonce: string
} {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
	const request = value as Record<string, unknown>
	return Object.keys(request).sort().join('\n') === ['conversationNonce', 'targetRef', 'type'].join('\n') &&
		request.type === 'DISCORD_DIRECT_MESSAGE_PREPARE_V1' &&
		typeof request.targetRef === 'string' && /^dm_[A-Za-z0-9_-]{1,124}$/.test(request.targetRef) &&
		typeof request.conversationNonce === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(request.conversationNonce)
}

function currentRoute(document: Document): string | null {
	try {
		const path = document.defaultView?.location.pathname ?? ''
		return /^\/channels\/@me\/\d+\/?$/.test(path) ? path : null
	} catch {
		return null
	}
}

function failed(errorCode: string) {
	return { status: 'failed' as const, errorCode }
}

function isDiscordDirectMessageSendMessage(value: unknown): value is {
	type: 'DISCORD_DIRECT_MESSAGE_SEND_V1'
	targetRef: string
	conversationNonce: string
	message: string
	authorizationToken: string
} {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
	const request = value as Record<string, unknown>
	return (
		Object.keys(request).sort().join('\n') ===
			['authorizationToken', 'conversationNonce', 'message', 'targetRef', 'type'].join('\n') &&
		request.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1' &&
		typeof request.targetRef === 'string' && /^dm_[A-Za-z0-9_-]{1,124}$/.test(request.targetRef) &&
		typeof request.conversationNonce === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(request.conversationNonce) &&
		typeof request.message === 'string' && request.message.length > 0 && request.message.length <= 2_000 &&
		!/[\u0000-\u001f\u007f-\u009f]/.test(request.message) &&
		typeof request.authorizationToken === 'string' && request.authorizationToken.length > 0 &&
		request.authorizationToken.length <= 256 && !/\s|[\u0000-\u001f\u007f-\u009f]/.test(request.authorizationToken)
	)
}

function sameDiscordAccount(
	indexedAccountFingerprint: PrivateAccountFingerprint | null,
	observation: ReturnType<typeof observeDiscordDocument>
): boolean {
	return Boolean(
		indexedAccountFingerprint &&
		observation.pageType === 'dm' &&
		observation.loginState === 'logged-in' &&
		indexedAccountFingerprint[0] === observation.username &&
		indexedAccountFingerprint[1] === observation.displayName &&
		indexedAccountFingerprint[2] === observation.avatarUrl
	)
}

function accountFingerprint(
	observation: ReturnType<typeof observeDiscordDocument>
): PrivateAccountFingerprint {
	return [observation.username, observation.displayName, observation.avatarUrl]
}

function normalizeConversationError(errorCode: string):
	| 'DISCORD_CONVERSATION_TARGET_STALE'
	| 'DISCORD_CONVERSATION_ACCOUNT_CHANGED'
	| 'DISCORD_CONVERSATION_NOT_DM'
	| 'DISCORD_CONVERSATION_UNSUPPORTED'
	| 'DISCORD_CONVERSATION_TIMEOUT' {
	if (errorCode === 'DISCORD_CHANNEL_READ_FORBIDDEN') return 'DISCORD_CONVERSATION_NOT_DM'
	if (errorCode === 'DISCORD_CONVERSATION_TARGET_STALE') return errorCode
	if (errorCode === 'DISCORD_CONVERSATION_ACCOUNT_CHANGED') return errorCode
	if (errorCode === 'DISCORD_CONVERSATION_NOT_DM') return errorCode
	if (errorCode === 'DISCORD_CONVERSATION_TIMEOUT') return errorCode
	return 'DISCORD_CONVERSATION_UNSUPPORTED'
}
