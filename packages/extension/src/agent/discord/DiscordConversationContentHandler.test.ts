import { Window } from 'happy-dom'
import { describe, expect, it } from 'vitest'

import { createDiscordTargetRegistry } from './DiscordSessionIndex'
import { createDiscordConversationContentHandler } from './DiscordConversationContentHandler'
import { containsUrlLikeText } from './DiscordUrlPolicy'

function fixture() {
	const window = new Window({ url: 'https://discord.com/channels/@me/999' })
	window.document.body.innerHTML = `
		<section class="panels_v1"><span class="displayName_v1">Visible.Account</span><span class="username_v1">visible.account</span></section>
		<header class="titleWrapper_v1"><h1 class="title_v1">Alpha</h1></header>
		<div data-list-item-id="private-channels___999" aria-current="page" aria-label="Direct Message with Alpha"><img class="avatar_v1" src="https://cdn.discordapp.com/avatars/2/alpha.png"><span class="name_v1">Alpha</span><a href="https://discord.com/channels/@me/999">Alpha direct DM</a></div>
		<div data-channel-id="999"><div role="textbox" contenteditable="true" data-channel-id="999"></div></div>
		<ol data-list-id="chat-messages" data-channel-id="999"><li data-list-item-id="chat-messages___1" data-message-direction="outgoing"><span class="username_v1">Me</span><time datetime="2026-08-17T08:01:00.000Z">08:01</time><div class="messageContent_v1">https://private.example/x</div></li></ol>`
	let next = 0
	return {
		window,
		handler: createDiscordConversationContentHandler({
			document: window.document as unknown as Document,
			location: window.location as unknown as Location,
			registry: createDiscordTargetRegistry(() => `opaque_${++next}`),
		}),
	}
}

function index(handler: ReturnType<typeof createDiscordConversationContentHandler>, generation = 3) {
	const snapshot = handler({ type: 'DISCORD_SESSIONS_SCAN_V1', generation }) as any
	return snapshot.directMessages[0].targetRef as string
}

function read(
	handler: ReturnType<typeof createDiscordConversationContentHandler>,
	targetRef: string,
	deadlineAt = Date.now() + 1_000,
	generation = 3
) {
	return handler({
		type: 'DISCORD_CONVERSATION_READ_V1', generation, targetRef, limit: 20, maxChars: 8000, deadlineAt,
	})
}

describe('Discord conversation content responder', () => {
	it('keeps prepare bound on the current main message list and Slate composer without channel attributes', () => {
		const { handler, window } = fixture()
		const container = window.document.querySelector('[data-list-id="chat-messages"]')!
		const composer = window.document.querySelector('[role="textbox"]')!
		container.removeAttribute('data-channel-id')
		container.setAttribute('role', 'list')
		container.querySelector('li')!.removeAttribute('data-list-item-id')
		container.querySelector('li')!.id = 'chat-messages-999-1'
		composer.removeAttribute('data-channel-id')
		composer.setAttribute('data-slate-editor', 'true')
		composer.parentElement!.removeAttribute('data-channel-id')
		const main = window.document.createElement('main')
		window.document.body.append(main)
		main.append(composer.parentElement!, container)

		const targetRef = index(handler)
		const snapshot = read(handler, targetRef) as any
		expect(handler({
			type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1', targetRef,
			conversationNonce: snapshot.conversationNonce,
		})).toEqual({ targetSummary: 'Direct message with Alpha' })
	})

	it('keeps prepare bound after reading a current uid-scoped Discord DM row', () => {
		const { handler, window } = fixture()
		window.document.querySelector('[data-list-item-id="private-channels___999"]')!
			.setAttribute('data-list-item-id', 'private-channels-uid_22___999')
		const targetRef = index(handler)
		const snapshot = read(handler, targetRef) as any

		expect(handler({
			type: 'DISCORD_DIRECT_MESSAGE_PREPARE_V1',
			targetRef,
			conversationNonce: snapshot.conversationNonce,
		})).toEqual({ targetSummary: 'Direct message with Alpha' })
	})

	it('invalidates the read nonce when its target, route binding, or composer is remounted', async () => {
		const { handler, window } = fixture()
		const targetRef = index(handler)
		const snapshot = read(handler, targetRef) as any
		window.document.querySelector('[role="textbox"]')!.remove()
		await flushDomObserver()

		expect(await handler({
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', targetRef, conversationNonce: snapshot.conversationNonce,
			message: 'exact draft', authorizationToken: 'authorization_1',
		})).toEqual({ status: 'failed', errorCode: 'DISCORD_SEND_CONVERSATION_STALE' })

		window.document.body.insertAdjacentHTML('beforeend', '<div data-channel-id="999"><div role="textbox" contenteditable="true" data-channel-id="999"></div></div>')
		const reread = read(handler, targetRef) as any
		window.document.querySelector('[data-list-item-id^="private-channels___"]')!.remove()
		await flushDomObserver()
		expect(await handler({
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', targetRef, conversationNonce: reread.conversationNonce,
			message: 'exact draft', authorizationToken: 'authorization_1',
		})).toEqual({ status: 'failed', errorCode: 'DISCORD_SEND_CONVERSATION_STALE' })


		const route = fixture()
		const routeRef = index(route.handler)
		const routeRead = read(route.handler, routeRef) as any
		route.window.history.pushState({}, '', '/channels/@me/998')
		expect(await route.handler({
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', targetRef: routeRef, conversationNonce: routeRead.conversationNonce,
			message: 'exact draft', authorizationToken: 'authorization_1',
		})).toEqual({ status: 'failed', errorCode: 'DISCORD_SEND_CONVERSATION_STALE' })
	})

	it('does not let an older handler dispose remove or revive a newer history wrapper', async () => {
		const first = fixture()
		const second = createDiscordConversationContentHandler({
			document: first.window.document as unknown as Document,
			location: first.window.location as unknown as Location,
			registry: createDiscordTargetRegistry(() => 'second'),
		})
		const secondRef = index(second)
		const secondRead = read(second, secondRef) as any
		first.handler.dispose()
		first.window.history.pushState({}, '', '/channels/@me/998')
		expect(await second({
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', targetRef: secondRef,
			conversationNonce: secondRead.conversationNonce, message: 'exact draft', authorizationToken: 'authorization_1',
		})).toEqual({ status: 'failed', errorCode: 'DISCORD_SEND_CONVERSATION_STALE' })
		second.dispose()
	})
	it('sends only to the current indexed friend using the latest conversation nonce', async () => {
		const { handler, window } = fixture()
		const targetRef = index(handler)
		const snapshot = read(handler, targetRef) as any
		const composer = window.document.querySelector('[role="textbox"]') as unknown as HTMLElement
		composer.addEventListener('keydown', () => {
			composer.textContent = ''
			window.document.querySelector('[data-list-id="chat-messages"]')!.insertAdjacentHTML(
				'beforeend',
				'<li data-list-item-id="chat-messages___100" data-message-direction="outgoing"><div class="messageContent_v1">exact draft</div></li>'
			)
		})

		expect(await handler({
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', targetRef, conversationNonce: 'conversation_other',
			message: 'exact draft', authorizationToken: 'authorization_1',
		})).toEqual({ status: 'failed', errorCode: 'DISCORD_SEND_CONVERSATION_STALE' })
		expect(composer.textContent).toBe('')

		expect(await handler({
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', targetRef, conversationNonce: snapshot.conversationNonce,
			message: 'exact draft', authorizationToken: 'authorization_1',
		})).toEqual({ status: 'sent', observedAt: expect.any(String) })
	})

	it('never presses Enter when the visible account changes during async input commit', async () => {
		const { handler, window } = fixture()
		const targetRef = index(handler)
		const snapshot = read(handler, targetRef) as any
		const composer = window.document.querySelector('[role="textbox"]') as unknown as HTMLElement
		let enterCount = 0
		composer.addEventListener('beforeinput', (event) => {
			event.preventDefault()
			queueMicrotask(() => {
				window.document.querySelector('.panels_v1 .username_v1')!.textContent = 'other.account'
				composer.textContent = 'exact draft'
			})
		})
		composer.addEventListener('keydown', () => { enterCount += 1 })

		expect(await handler({
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', targetRef, conversationNonce: snapshot.conversationNonce,
			message: 'exact draft', authorizationToken: 'authorization_1',
		})).toEqual({ status: 'failed', errorCode: 'DISCORD_SEND_ACCOUNT_CHANGED' })
		expect(enterCount).toBe(0)
	})

	it('never presses Enter after pagehide invalidates an in-flight send binding', async () => {
		const { handler, window } = fixture()
		const targetRef = index(handler)
		const snapshot = read(handler, targetRef) as any
		const composer = window.document.querySelector('[role="textbox"]') as unknown as HTMLElement
		let enterCount = 0
		composer.addEventListener('beforeinput', (event) => {
			event.preventDefault()
			queueMicrotask(() => {
				window.dispatchEvent(new window.Event('pagehide'))
				composer.textContent = 'exact draft'
			})
		})
		composer.addEventListener('keydown', () => { enterCount += 1 })

		expect(await handler({
			type: 'DISCORD_DIRECT_MESSAGE_SEND_V1', targetRef, conversationNonce: snapshot.conversationNonce,
			message: 'exact draft', authorizationToken: 'authorization_1',
		})).toEqual({ status: 'failed', errorCode: 'DISCORD_SEND_CONVERSATION_STALE' })
		expect(enterCount).toBe(0)
	})

	it('links a real indexed DOM target to redacted text only', () => {
		const { handler } = fixture()
		const snapshot = handler({ type: 'DISCORD_SESSIONS_SCAN_V1', generation: 3 }) as any
		expect(snapshot.accountSummary).toEqual({
			username: '[URL omitted]',
			displayName: '[URL omitted]',
			avatarUrl: null,
		})
		expect(JSON.stringify(snapshot)).not.toContain('visible.account')
		const result = read(handler, snapshot.directMessages[0].targetRef) as any
		expect(result.messages).toEqual([
			expect.objectContaining({ direction: 'outgoing', text: '[URL omitted]' }),
		])
		const snapshotTextFields = [
			result.friend.displayName,
			...result.messages.flatMap((message: any) => [message.senderDisplayName, message.visibleTime, message.text]),
		]
		for (const value of snapshotTextFields) {
			if (value !== null) expect(containsUrlLikeText(value)).toBe(false)
		}
	})

	it('replaces the private account baseline on refresh and generation change', () => {
		const account = fixture()
		const firstRef = index(account.handler)
		account.window.document.querySelector('.displayName_v1')!.textContent = 'Other.Account'
		account.window.document.querySelector('.panels_v1 .username_v1')!.textContent = 'other.account'
		expect(read(account.handler, firstRef)).toEqual({ errorCode: 'DISCORD_CONVERSATION_ACCOUNT_CHANGED' })

		const refreshedRef = index(account.handler)
		expect((read(account.handler, refreshedRef) as any).messages[0].direction).toBe('outgoing')

		const nextGenerationRef = index(account.handler, 4)
		expect(read(account.handler, refreshedRef)).toEqual({ errorCode: 'DISCORD_CONVERSATION_TARGET_STALE' })
		expect((read(account.handler, nextGenerationRef, Date.now() + 1_000, 4) as any).messages[0].direction).toBe('outgoing')
	})

	it('fails closed for unindexed, changed-account, changed-page, detached, implicit-group, and expired reads', () => {
		const unindexed = fixture()
		expect(read(unindexed.handler, 'dm_opaque_1')).toEqual({ errorCode: 'DISCORD_CONVERSATION_ACCOUNT_CHANGED' })

		const account = fixture()
		const accountRef = index(account.handler)
		account.window.document.querySelector('.displayName_v1')!.textContent = 'Other Account'
		expect(read(account.handler, accountRef)).toEqual({ errorCode: 'DISCORD_CONVERSATION_ACCOUNT_CHANGED' })

		const page = fixture()
		const pageRef = index(page.handler)
		;(page.window as any).happyDOM.setURL('https://discord.com/channels/1/2')
		expect(read(page.handler, pageRef)).toEqual({ errorCode: 'DISCORD_CONVERSATION_ACCOUNT_CHANGED' })

		const detached = fixture()
		const detachedRef = index(detached.handler)
		detached.window.document.querySelector('[data-list-item-id^="private-channels___"]')!.remove()
		expect(read(detached.handler, detachedRef)).toEqual({ errorCode: 'DISCORD_CONVERSATION_TARGET_STALE' })

		const group = fixture()
		const groupRef = index(group.handler)
		group.window.document.querySelector('[data-list-item-id^="private-channels___"]')!.setAttribute('aria-label', 'Group DM')
		expect(read(group.handler, groupRef)).toEqual({ errorCode: 'DISCORD_CONVERSATION_NOT_DM' })

		const expired = fixture()
		expect(read(expired.handler, index(expired.handler), Date.now() - 1)).toEqual({ errorCode: 'DISCORD_CONVERSATION_TIMEOUT' })
	})
})

async function flushDomObserver() {
	await Promise.resolve()
	await new Promise((resolve) => setTimeout(resolve, 0))
}
