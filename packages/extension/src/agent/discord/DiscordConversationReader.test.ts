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
				<time datetime="2026-08-17T08:${String(ordinal).padStart(2, '0')}:00.000Z">${ordinal}:00</time>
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
			<div data-list-item-id="private-channels___999999999" aria-current="page" class="channel_v1" aria-label="Direct Message with Alpha">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/alpha.png">
				<span class="name_v1">Alpha</span>
				<a href="https://discord.com/channels/@me/999999999">Alpha direct DM</a>
			</div>
		</aside>
		<ol data-list-id="chat-messages" data-channel-id="999999999">${messages}</ol>`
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

function guardedConversationFixture() {
	const window = new Window({ url: 'https://discord.com/channels/@me/999999999' })
	window.document.body.innerHTML = `
		<section class="panels_v1">
			<span class="displayName_v1">Visible Account</span>
			<span class="username_v1">visible.account</span>
		</section>
		<header class="titleWrapper_v1"><h1 class="title_v1">Alpha</h1></header>
		<aside class="sidebar_v1">
			<div data-list-item-id="private-channels___999999999" aria-current="page" class="channel_v1" aria-label="Direct Message with Alpha">
				<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/alpha.png">
				<span class="name_v1">Alpha</span>
				<a href="https://discord.com/channels/@me/999999999">Alpha direct DM</a>
			</div>
		</aside>
		<ol data-list-id="chat-messages" data-channel-id="999999999">
			<li data-list-item-id="chat-messages___1" data-message-direction="incoming">
				<span class="username_v1">Alpha</span><time datetime="2026-08-17T08:01:00.000Z">08:01</time>
				<div class="messageContent_v1">open https://private.example/x, www.private.example, mailto:private@example.test and [label](https://markdown.example/x)</div>
			</li>
		</ol>
		<section role="dialog" data-list-id="chat-messages" data-channel-id="999999999">
			<li data-list-item-id="chat-messages___overlay" data-message-direction="incoming">
				<span class="username_v1">Overlay</span><time datetime="2026-08-17T08:02:00.000Z">08:02</time>
				<div class="messageContent_v1">overlay conversation sentinel</div>
			</li>
		</section>`
	const registry = createDiscordTargetRegistry(createRefFactory())
	const sessions = observeDiscordSessionIndex(window.document as unknown as Document, {
		generation: 6,
		registry,
	})
	return { window, registry, targetRef: sessions.directMessages[0]!.targetRef }
}

describe('readDiscordConversation', () => {
	it('binds a current uid-scoped DM row by the exact route when Discord omits selected attributes', () => {
		const { window, registry } = indexedConversation()
		const target = window.document.querySelector('[data-list-item-id="private-channels___999999999"]')!
		target.setAttribute('data-list-item-id', 'private-channels-uid_22___999999999')
		target.removeAttribute('aria-current')
		registry.clear(4)
		const sessions = observeDiscordSessionIndex(window.document as unknown as Document, {
			generation: 4,
			registry,
		})

		const read = readDiscordConversation(window.document as unknown as Document, {
			generation: 4,
			targetRef: sessions.directMessages[0]!.targetRef,
			limit: 20,
			maxChars: 8000,
			registry,
		})

		expect(read.messages).toHaveLength(20)
	})

	it('reads the current route-bound main message list when Discord omits the container channel id', () => {
		const { window, registry, targetRef } = indexedConversation()
		const container = window.document.querySelector('[data-list-id="chat-messages"]')!
		container.removeAttribute('data-channel-id')
		container.setAttribute('role', 'list')
		const main = window.document.createElement('main')
		container.replaceWith(main)
		main.append(container)
		for (const row of container.querySelectorAll('[data-list-item-id^="chat-messages___"]')) {
			const messageId = row.getAttribute('data-list-item-id')!.split('___').at(-1)!
			row.removeAttribute('data-list-item-id')
			row.id = `chat-messages-999999999-${messageId}`
		}

		const read = readDiscordConversation(window.document as unknown as Document, {
			generation: 4, targetRef, limit: 20, maxChars: 8000, registry,
		})

		expect(read.messages).toHaveLength(20)
		container.firstElementChild!.id = 'chat-messages-998-1'
		expect(() => readDiscordConversation(window.document as unknown as Document, {
			generation: 4, targetRef, limit: 20, maxChars: 8000, registry,
		})).toThrowError('DISCORD_CONVERSATION_UNSUPPORTED')
	})

	it('keeps the indexed friend avatar when Discord marks the rendered image decorative', () => {
		const window = conversationFixture()
		const avatar = window.document.querySelector('img.avatar_v1')!
		avatar.setAttribute('aria-hidden', 'true')
		const registry = createDiscordTargetRegistry(createRefFactory())
		const sessions = observeDiscordSessionIndex(window.document as unknown as Document, {
			generation: 4,
			registry,
		})

		const read = readDiscordConversation(window.document as unknown as Document, {
			generation: 4,
			targetRef: sessions.directMessages[0]!.targetRef,
			limit: 20,
			maxChars: 8000,
			registry,
		})

		expect(sessions.directMessages[0]!.avatarUrl).toBe('https://cdn.discordapp.com/avatars/2/alpha.png')
		expect(read.friend.avatarUrl).toBe(sessions.directMessages[0]!.avatarUrl)
	})

	it('rejects a selected target when its channel id differs from the current DM route', () => {
		const { window, registry, targetRef } = indexedConversation()
		;(window as any).happyDOM.setURL('https://discord.com/channels/@me/998')

		expect(() => readDiscordConversation(window.document as unknown as Document, {
			generation: 4,
			targetRef,
			limit: 20,
			maxChars: 8000,
			registry,
		})).toThrowError('DISCORD_CONVERSATION_TARGET_STALE')
	})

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
			'[data-list-item-id="private-channels___999999999"]'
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

	it('fails closed for raw textual URLs and ignores a second visible message container', () => {
		const { window, registry, targetRef } = guardedConversationFixture()

		const read = readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
		})

		expect(read.messages).toHaveLength(1)
		expect(read.messages.map((message) => message.text).join('\n')).not.toMatch(/https?:\/\/|\bwww\.|mailto:/i)
		expect(JSON.stringify(read)).not.toContain('overlay conversation sentinel')
	})

	it('fails closed when a friend or sender display field is URL-like', () => {
		const friend = guardedConversationFixture()
		friend.window.document.querySelector('[data-list-item-id^="private-channels___"] [class*="name_"]')!.textContent = 'ftp://private.example/x'
		expect(() => readDiscordConversation(friend.window.document as unknown as Document, {
			generation: 6, targetRef: friend.targetRef, limit: 20, maxChars: 8000, registry: friend.registry,
		})).toThrowError('DISCORD_CONVERSATION_UNSUPPORTED')

		const sender = guardedConversationFixture()
		sender.window.document.querySelector('[data-list-item-id^="chat-messages___"] [class*="username_"]')!.textContent = 'custom:private'
		expect(() => readDiscordConversation(sender.window.document as unknown as Document, {
			generation: 6, targetRef: sender.targetRef, limit: 20, maxChars: 8000, registry: sender.registry,
		})).toThrowError('DISCORD_CONVERSATION_UNSUPPORTED')
	})

	it('rejects insufficient friend evidence, lazy/multiple avatars, and same-generation stale DOM targets', () => {
		const { window, registry, targetRef } = guardedConversationFixture()
		const target = window.document.querySelector('[data-list-item-id^="private-channels___"]')!
		const unknownRef = registry.register(target as unknown as Element)
		expect(() => readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef: unknownRef, limit: 20, maxChars: 8000, registry,
		})).toThrowError('DISCORD_CONVERSATION_NOT_DM')

		target.querySelector('img')!.removeAttribute('src')
		target.querySelector('img')!.setAttribute('data-src', 'https://cdn.discordapp.com/avatars/2/lazy.png')
		expect(() => readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
		})).toThrowError('DISCORD_CONVERSATION_NOT_DM')

		const multiple = guardedConversationFixture()
		multiple.window.document.querySelector('[data-list-item-id^="private-channels___"]')!.insertAdjacentHTML(
			'beforeend',
			'<img class="avatar_v1" src="https://cdn.discordapp.com/avatars/3/other.png">'
		)
		expect(() => readDiscordConversation(multiple.window.document as unknown as Document, {
			generation: 6, targetRef: multiple.targetRef, limit: 20, maxChars: 8000, registry: multiple.registry,
		})).toThrowError('DISCORD_CONVERSATION_NOT_DM')

		target.remove()
		expect(() => readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
		})).toThrowError('DISCORD_CONVERSATION_TARGET_STALE')
	})

	it('revalidates the indexed friend evidence before reading a DM', () => {
		for (const mutate of [
			(target: Element) => target.setAttribute('data-list-item-id', 'private-channels___100'),
			(target: Element) => target.querySelector('a')!.setAttribute('href', 'https://discord.com/channels/@me/100'),
			(target: Element) => target.removeAttribute('aria-label'),
		]) {
			const { window, registry, targetRef } = guardedConversationFixture()
			mutate(window.document.querySelector('[data-list-item-id^="private-channels___"]')! as unknown as Element)
			expect(() => readDiscordConversation(window.document as unknown as Document, {
				generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
			})).toThrowError('DISCORD_CONVERSATION_NOT_DM')
		}
	})

	it('does not inspect row 21 and rejects message lists whose visible chronology cannot be proven', () => {
		const { window, registry, targetRef } = guardedConversationFixture()
		const container = window.document.querySelector('[data-list-id="chat-messages"]')!
		container.innerHTML = Array.from({ length: 21 }, (_value, index) => `
			<li data-list-item-id="chat-messages___${index + 1}" data-message-direction="incoming">
				<span class="username_v1">Alpha</span><time datetime="2026-08-17T08:${String(index).padStart(2, '0')}:00.000Z">08:${index}</time>
				<div class="messageContent_v1">message ${index + 1}</div>
			</li>`).join('')
		const row21 = container.firstElementChild!
		const querySelectorAll = row21.querySelectorAll.bind(row21)
		Object.defineProperty(row21, 'querySelectorAll', {
			value: (selector: string) => {
				if (selector === 'time[datetime]') return querySelectorAll(selector)
				throw new Error('row 21 body must not be read')
			},
		})

		const read = readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
		})
		expect(read.messages).toHaveLength(20)
		expect(read.truncatedBy).toBe('count')

		const firstTime = container.querySelector('time')!
		firstTime.setAttribute('datetime', 'not-a-timestamp')
		expect(readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
		}).truncatedBy).toBe('count')
		const firstReturnedTime = container.children[1]!.querySelector('time')!
		firstReturnedTime.setAttribute('datetime', 'not-a-timestamp')
		expect(() => readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
		})).toThrowError('DISCORD_CONVERSATION_UNSUPPORTED')
		firstReturnedTime.setAttribute('datetime', '2026-08-17T08:20:00.000Z')
		expect(() => readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
		})).toThrowError('DISCORD_CONVERSATION_UNSUPPORTED')
	})

	it('terminates before a synchronous late row can be read', () => {
		const { window, registry, targetRef } = guardedConversationFixture()
		const container = window.document.querySelector('[data-list-id="chat-messages"]')!
		container.insertAdjacentHTML('beforeend', `
			<li data-list-item-id="chat-messages___2" data-message-direction="incoming">
				<span class="username_v1">Alpha</span><time datetime="2026-08-17T08:02:00.000Z">08:02</time>
				<div class="messageContent_v1">late body sentinel</div>
			</li>`)
		let now = 100

		expect(() => readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
			deadlineAt: 101, now: () => now++,
		} as any)).toThrowError('DISCORD_CONVERSATION_TIMEOUT')
	})

	it('checks the deadline inside multi-node text traversal and stops oversized text before output construction', () => {
		const { window, registry, targetRef } = guardedConversationFixture()
		const body = window.document.querySelector('.messageContent_v1')!
		body.innerHTML = '<span>x</span>'.repeat(64)
		let ticks = 0
		expect(() => readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
			deadlineAt: 10, now: () => ticks++,
		})).toThrowError('DISCORD_CONVERSATION_TIMEOUT')
		expect(ticks).toBeGreaterThan(6)

		body.innerHTML = '<span>x</span>'.repeat(10_000)
		const read = readDiscordConversation(window.document as unknown as Document, {
			generation: 6, targetRef, limit: 20, maxChars: 8000, registry,
		})
		expect(read.messages).toEqual([])
		expect(read.truncatedBy).toBe('chars')
	})
})
