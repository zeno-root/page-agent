import { Window } from 'happy-dom'
import { describe, expect, it, vi } from 'vitest'

import { readDiscordConversation } from './DiscordConversationReader'
import { createDiscordTargetRegistry, observeDiscordSessionIndex } from './DiscordSessionIndex'

function createRefFactory() {
	let next = 0
	return () => `opaque_${++next}`
}

function conversationFixture() {
	const messages = Array.from({ length: 21 }, (_value, index) => {
		const ordinal = index + 1
		const outgoing = ordinal === 21
		return `
			<li data-list-item-id="chat-messages___${ordinal}" data-message-direction="${outgoing ? 'outgoing' : 'incoming'}">
				<span class="username_v1">${outgoing ? 'Visible Account' : 'Alpha'}</span>
				<time datetime="2026-08-17T0${String(ordinal % 9)}:00:00.000Z">${ordinal}:00</time>
				<div class="messageContent_v1">message ${ordinal}${ordinal === 21 ? '<img src="https://cdn.discordapp.com/attachments/1/2/attachment-url-sentinel.png" alt="attachment-url-sentinel">' : ''}<span hidden>hidden message sentinel</span></div>
			</li>`
	}).join('')
	const window = new Window({ url: 'https://discord.com/channels/@me/999999999' })
	window.document.body.innerHTML = `
		<section class="panels_v1">
			<span class="displayName_v1">Visible Account</span>
			<span class="username_v1">visible.account</span>
		</section>
		<header class="titleWrapper_v1"><h1 class="title_v1">Alpha</h1></header>
		<aside class="sidebar_v1">
			<div data-list-item-id="private-channels___alpha" aria-current="page" class="channel_v1">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/alpha.png">
				<span class="name_v1">Alpha</span>
			</div>
		</aside>
		<ol>${messages}</ol>`
	return window
}

function indexedConversation() {
	const window = conversationFixture()
	const registry = createDiscordTargetRegistry(createRefFactory())
	const sessions = observeDiscordSessionIndex(window.document as unknown as Document, {
		generation: 4,
		registry,
	})
	return { window, registry, targetRef: sessions.directMessages[0]!.targetRef }
}

describe('readDiscordConversation', () => {
	it('returns the selected visible friend DM newest-first within hard limits and emits chronological text only', () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-08-17T08:09:10.000Z'))
		const { window, registry, targetRef } = indexedConversation()

		const read = readDiscordConversation(window.document as unknown as Document, {
			generation: 4,
			targetRef,
			limit: 20,
			maxChars: 8000,
			registry,
		})

		expect(read.messages).toHaveLength(20)
		expect(read.totalChars).toBeLessThanOrEqual(8000)
		expect(read.messages[0]).toMatchObject({
			direction: 'incoming',
			senderDisplayName: 'Alpha',
			text: 'message 2',
			visibleTime: '2:00',
		})
		expect(read.messages.at(-1)).toMatchObject({
			direction: 'outgoing',
			senderDisplayName: 'Visible Account',
			text: 'message 21',
			visibleTime: '21:00',
		})
		expect(read.observedAt).toBe('2026-08-17T08:09:10.000Z')
		const serialized = JSON.stringify(read)
		expect(serialized).not.toContain('attachment-url-sentinel')
		expect(serialized).not.toContain('hidden message sentinel')
		vi.useRealTimers()
	})

	it('stops before a visible text message would exceed the 8,000-character limit', () => {
		const { window, registry, targetRef } = indexedConversation()
		const message = window.document.querySelector(
			'[data-list-item-id="chat-messages___21"] .messageContent_v1'
		)!
		message.textContent = 'x'.repeat(8_001)

		const read = readDiscordConversation(window.document as unknown as Document, {
			generation: 4,
			targetRef,
			limit: 20,
			maxChars: 8000,
			registry,
		})

		expect(read.messages).toEqual([])
		expect(read.totalChars).toBe(0)
		expect(read.truncatedBy).toBe('chars')
	})

	it('rejects a stale target, a channel route, and an explicit group DM without reading message text', () => {
		const { window, registry, targetRef } = indexedConversation()
		expect(() =>
			readDiscordConversation(window.document as unknown as Document, {
				generation: 5,
				targetRef,
				limit: 20,
				maxChars: 8000,
				registry,
			})
		).toThrowError('DISCORD_CONVERSATION_TARGET_STALE')

		const channelWindow = conversationFixture()
		;(channelWindow as any).happyDOM.setURL('https://discord.com/channels/123/456')
		const channelRegistry = createDiscordTargetRegistry(createRefFactory())
		const channelTarget = observeDiscordSessionIndex(
			channelWindow.document as unknown as Document,
			{
				generation: 4,
				registry: channelRegistry,
			}
		).directMessages[0]!.targetRef
		expect(() =>
			readDiscordConversation(channelWindow.document as unknown as Document, {
				generation: 4,
				targetRef: channelTarget,
				limit: 20,
				maxChars: 8000,
				registry: channelRegistry,
			})
		).toThrowError('DISCORD_CHANNEL_READ_FORBIDDEN')

		const groupRow = window.document.querySelector(
			'[data-list-item-id="private-channels___alpha"]'
		)!
		groupRow.setAttribute('data-dm-kind', 'group')
		expect(() =>
			readDiscordConversation(window.document as unknown as Document, {
				generation: 4,
				targetRef,
				limit: 20,
				maxChars: 8000,
				registry,
			})
		).toThrowError('DISCORD_CONVERSATION_NOT_DM')
	})
})
