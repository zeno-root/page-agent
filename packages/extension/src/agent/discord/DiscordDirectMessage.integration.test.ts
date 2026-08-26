import { Window } from 'happy-dom'
import { describe, expect, it, vi } from 'vitest'

import { RemotePageController } from '../RemotePageController'
import { createTabTools } from '../tabTools'
import { createDiscordBridgeContentMessageHandler } from '../pageBridgeAuth'
import { handleDiscordConfirmationAuthorizationMessage } from '../RemotePageController.background'
import { DiscordConfirmationGate, activateDiscordConfirmationGate, resolveActiveDiscordConfirmation } from './DiscordConfirmationGate'
import { createDiscordConversationContentHandler } from './DiscordConversationContentHandler'
import { createDiscordTargetRegistry } from './DiscordSessionIndex'
import { handleDiscordTabsScanMessage } from './DiscordTabs.background'
import type { DiscordBrowserApi } from './types'

const AIGC_URL = 'https://indofun.ai/page-agent'

function createHarness() {
	const window = new Window({ url: 'https://discord.com/channels/@me/999' })
	window.document.body.innerHTML = `
		<section class="panels_v1"><span class="displayName_v1">Me</span><span class="username_v1">me</span></section>
		<header class="titleWrapper_v1"><h1 class="title_v1">Alpha</h1></header>
		<div data-list-item-id="private-channels___999" aria-current="page" data-active="true" aria-label="Direct Message with Alpha"><img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/alpha.png"><span class="name_v1">Alpha</span><a href="https://discord.com/channels/@me/999">Alpha</a></div>
		<div data-channel-id="999"><div role="textbox" contenteditable="true" data-channel-id="999"></div></div>
		<ol data-list-id="chat-messages" data-channel-id="999"></ol>`
	const registry = createDiscordTargetRegistry(() => 'friend')
	const content = createDiscordConversationContentHandler({
		document: window.document as unknown as Document, location: window.location as unknown as Location, registry,
	})
	const session = content({ type: 'DISCORD_SESSIONS_SCAN_V1', generation: 1 }) as any
	const snapshot = content({
		type: 'DISCORD_CONVERSATION_READ_V1', generation: 1, targetRef: session.directMessages[0].targetRef,
		limit: 20, maxChars: 8000, deadlineAt: Date.now() + 1_000,
	}) as any
	const composer = window.document.querySelector('[role="textbox"]') as unknown as HTMLElement
	composer.addEventListener('keydown', () => {
		composer.textContent = ''
		window.document.querySelector('[data-list-id="chat-messages"]')!.insertAdjacentHTML(
			'beforeend', '<li data-list-item-id="chat-messages___100" data-message-direction="outgoing"><div class="messageContent_v1">exact body</div></li>'
		)
	})
	const contentMessages: unknown[] = []
	const browserApi: DiscordBrowserApi = {
		tabs: {
			query: vi.fn(async () => [{ id: 42, windowId: 7, url: 'https://discord.com/channels/@me/999' }]),
			sendMessage: vi.fn(async (_tabId, message) => {
				contentMessages.push(message)
				return content(message)
			}),
		},
	}
	const route = (message: unknown) => new Promise<unknown>((resolve) => {
		handleDiscordTabsScanMessage(message, { tab: { url: AIGC_URL } }, resolve, browserApi)
	})
	const authorizationMessages: unknown[] = []
	const runtime = vi.fn(async (message: any) => {
		if (message?.type === 'DISCORD_CONFIRMATION_APPROVED_V1') {
			authorizationMessages.push(message)
			return new Promise((resolve) => handleDiscordConfirmationAuthorizationMessage(message, {
				url: AIGC_URL, frameId: 0, tab: { id: 7, url: AIGC_URL },
			} as chrome.runtime.MessageSender, resolve))
		}
		return route(message)
	})
	;(globalThis as any).chrome = { runtime: { sendMessage: runtime } }
	const gate = new DiscordConfirmationGate({ createId: () => 'confirmation-1' })
	const confirmations: unknown[] = []
	const controller = new RemotePageController({
		currentTabId: 42, getTabInfo: vi.fn(async () => ({ url: 'https://discord.com/channels/@me/999', title: 'Alpha' })),
	} as any, {
		discordConfirmation: {
			gate, getTaskContext: () => ({ taskId: 'task-1', connectionId: 'connection-1', tabId: 42 }),
			onConfirmationRequired: (confirmation) => confirmations.push(confirmation),
		},
	})
	const deactivate = activateDiscordConfirmationGate(gate)
	const bridge = createDiscordBridgeContentMessageHandler({
		href: AIGC_URL, origin: 'https://indofun.ai', windowRef: window,
		sendRuntimeMessage: runtime, postPageResponse: () => {}, resolveConfirmation: async (input) => {
			const authorization = resolveActiveDiscordConfirmation(input)
			if (authorization) await runtime({ type: 'DISCORD_CONFIRMATION_APPROVED_V1', ...authorization })
		},
	})
	const confirm = async () => bridge({ source: window, origin: 'https://indofun.ai', data: {
		channel: 'PAGE_AGENT_EXT_REQUEST', id: 1, action: 'DISCORD_CONFIRM_V1', payload: { confirmationId: 'confirmation-1' },
	} })
	const tools = createTabTools(controller.tabsController, { sendDiscordDirectMessage: (input) => controller.sendDiscordDirectMessage(input) })
	return { controller, tools, snapshot, session, confirm, confirmations, browserApi, contentMessages, authorizationMessages, deactivate }
}

describe('authorized Discord direct-message integration', () => {
	it('uses the real agent action, gate, page handoff, tabs router, content handler, and sender exactly once', async () => {
		const harness = createHarness()
		try {
			const pending = harness.tools.send_discord_direct_message!.execute({
				target_ref: harness.session.directMessages[0].targetRef,
				conversation_nonce: harness.snapshot.conversationNonce, message: 'exact body',
			})
			await vi.waitFor(() => expect(harness.confirmations).toHaveLength(1))
			await harness.confirm()
			await expect(pending).resolves.toMatch(/"status":"sent"/)
			expect(harness.authorizationMessages).toHaveLength(1)
			expect(harness.contentMessages.filter((message: any) => message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1')).toHaveLength(1)
		} finally {
			harness.deactivate()
			delete (globalThis as any).chrome
		}
	})

	it.each([
		['targetRef', { targetRef: 'dm_other' }],
		['conversationNonce', { conversationNonce: 'conversation_other' }],
		['message', { message: 'changed body' }],
	])('consumes a real authorization on %s mismatch before it can reach the content sender', async (_field, changed) => {
		const harness = createHarness()
		try {
			const pending = harness.tools.send_discord_direct_message!.execute({
				target_ref: harness.session.directMessages[0].targetRef,
				conversation_nonce: harness.snapshot.conversationNonce, message: 'exact body',
			})
			await vi.waitFor(() => expect(harness.confirmations).toHaveLength(1))
			await harness.confirm()
			const authorization = harness.authorizationMessages[0] as any
			const response = await new Promise<unknown>((resolve) => handleDiscordTabsScanMessage({
				type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', tabId: 42, targetRef: harness.session.directMessages[0].targetRef,
				conversationNonce: harness.snapshot.conversationNonce, message: 'exact body',
				...changed,
				authorizationToken: authorization.authorizationToken,
			}, { tab: { url: AIGC_URL } }, resolve, harness.browserApi))
			expect(response).toEqual({ success: true, result: { status: 'failed', errorCode: 'PAGE_AGENT_CONFIRMATION_REQUIRED' } })
			expect(harness.contentMessages.filter((message: any) => message.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1')).toHaveLength(0)
			await expect(pending).resolves.toBe('{"status":"failed","errorCode":"PAGE_AGENT_CONFIRMATION_REQUIRED"}')
		} finally {
			harness.deactivate()
			delete (globalThis as any).chrome
		}
	})
})
