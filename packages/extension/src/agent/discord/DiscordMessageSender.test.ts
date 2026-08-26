import { Window } from 'happy-dom'
import { describe, expect, it, vi } from 'vitest'

import { sendDiscordDirectMessage } from './DiscordMessageSender'
import type { DiscordTargetRegistry } from './types'

function fixture(onEnter: (composer: HTMLElement, document: Document) => void = () => {}) {
	const window = new Window({ url: 'https://discord.com/channels/@me/999' })
	window.document.body.innerHTML = `
		<div data-list-item-id="private-channels___999" aria-current="page" data-active="true"></div>
		<div data-channel-id="999"><div role="textbox" contenteditable="true" data-channel-id="999"></div></div>
		<ol data-list-id="chat-messages" data-channel-id="999"></ol>`
	const target = window.document.querySelector('[data-list-item-id]')! as unknown as Element
	const composer = window.document.querySelector('[role="textbox"]') as unknown as HTMLElement
	composer.addEventListener('keydown', (event) => {
		if ((event as KeyboardEvent).key === 'Enter') onEnter(composer, window.document as unknown as Document)
	})
	const registry: DiscordTargetRegistry = {
		generation: 3,
		resolve: (targetRef) => targetRef === 'dm_friend' ? target : null,
		resolveFriend: (targetRef) => targetRef === 'dm_friend' ? target : null,
		register: () => 'dm_other',
		registerFriend: () => 'dm_other',
		clear: () => {},
	}
	return {
		document: window.document as unknown as Document,
		registry,
		composer,
		accountNames: new Set(['Visible Account']),
		validateCurrentBinding: () => null,
	}
}

function valid(overrides: Partial<Parameters<typeof sendDiscordDirectMessage>[0]> = {}) {
	const harness = fixture((composer, document) => {
		composer.textContent = ''
		const outgoing = document.createElement('li')
		outgoing.setAttribute('data-message-direction', 'outgoing')
		outgoing.setAttribute('data-list-item-id', 'chat-messages___100')
		outgoing.innerHTML = '<div class="messageContent_v1">draft reply</div>'
		document.querySelector('[data-list-id="chat-messages"]')!.append(outgoing)
	})
	return {
		...harness,
		targetRef: 'dm_friend',
		conversationNonce: 'conversation_1',
		message: 'draft reply',
		authorizationToken: 'authorization_1',
		observationTimeoutMs: 10,
		...overrides,
	}
}

describe('sendDiscordDirectMessage', () => {
	it('uses the current main list and Slate composer only when new row channel evidence matches', async () => {
		for (const [rowChannel, expectedStatus] of [['999', 'sent'], ['998', 'unknown']] as const) {
			const harness = fixture((composer, document) => {
				composer.textContent = ''
				const outgoing = document.createElement('li')
				outgoing.id = `chat-messages-${rowChannel}-100`
				outgoing.setAttribute('data-message-direction', 'outgoing')
				outgoing.innerHTML = '<div class="messageContent_v1">draft reply</div>'
				document.querySelector('[data-list-id="chat-messages"]')!.append(outgoing)
			})
			const container = harness.document.querySelector('[data-list-id="chat-messages"]')!
			container.removeAttribute('data-channel-id')
			container.setAttribute('role', 'list')
			harness.composer.removeAttribute('data-channel-id')
			harness.composer.setAttribute('data-slate-editor', 'true')
			harness.composer.parentElement!.removeAttribute('data-channel-id')
			const main = harness.document.createElement('main')
			harness.document.body.append(main)
			main.append(harness.composer.parentElement!, container)

			const result = await sendDiscordDirectMessage({
				...harness, targetRef: 'dm_friend', conversationNonce: 'conversation_1',
				message: 'draft reply', authorizationToken: 'authorization_1', observationTimeoutMs: 10,
			})
			expect(result.status).toBe(expectedStatus)
		}
	})

	it('accepts the current uid-scoped target only when its route id matches', async () => {
		const input = valid()
		input.registry.resolveFriend('dm_friend')!.setAttribute(
			'data-list-item-id', 'private-channels-uid_22___999'
		)
		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
	})

	it('reports sent only after the bound composer clears and a new exact outgoing message appears', async () => {
		await expect(sendDiscordDirectMessage(valid())).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
	})

	it('uses cancellable Slate input events and never presses Enter when beforeinput rejects insertion', async () => {
		const input = valid()
		let enterCount = 0
		input.composer.addEventListener('beforeinput', (event) => event.preventDefault())
		input.composer.addEventListener('keydown', () => { enterCount += 1 })
		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_INPUT_FAILED',
		})
		expect(enterCount).toBe(0)
	})

	it('treats a cancelled beforeinput as failed even when a listener writes the body itself', async () => {
		const input = valid()
		let enterCount = 0
		input.composer.addEventListener('beforeinput', (event) => {
			event.preventDefault()
			input.composer.textContent = 'draft reply'
		})
		input.composer.addEventListener('keydown', () => { enterCount += 1 })
		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_INPUT_FAILED',
		})
		expect(enterCount).toBe(0)
		expect(input.composer.textContent).toBe('')
	})

	it('continues only when a synchronous write is cleared and framework state recommits the exact body', async () => {
		const input = valid()
		let enterCount = 0
		input.composer.addEventListener('beforeinput', (event) => {
			event.preventDefault()
			input.composer.textContent = input.message
			setTimeout(() => { input.composer.textContent = input.message }, 0)
		})
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
		expect(enterCount).toBe(1)
	})

	it('waits for cancelled beforeinput to commit the exact body in the bounded settle window', async () => {
		const input = valid()
		input.composer.textContent = '\uFEFF'
		let enterCount = 0
		input.composer.addEventListener('beforeinput', (event) => {
			event.preventDefault()
			setTimeout(() => { input.composer.textContent = input.message }, 0)
		})
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
		expect(enterCount).toBe(1)
	})

	it('does not fallback or press Enter when async beforeinput commits a different body', async () => {
		const input = valid()
		let enterCount = 0
		let execCount = 0
		Object.defineProperty(input.document, 'execCommand', { value: () => { execCount += 1; return true } })
		input.composer.addEventListener('beforeinput', (event) => {
			event.preventDefault()
			setTimeout(() => { input.composer.textContent = 'different body' }, 0)
		})
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_INPUT_FAILED',
		})
		expect(enterCount).toBe(0)
		expect(execCount).toBe(0)
	})

	it('never presses Enter when trusted user input occurs during the settle window', async () => {
		const input = valid()
		let enterCount = 0
		input.composer.addEventListener('beforeinput', (event) => {
			event.preventDefault()
			setTimeout(() => {
				const userInput = new input.document.defaultView!.Event('input', { bubbles: true })
				Object.defineProperty(userInput, 'isTrusted', { value: true })
				input.composer.dispatchEvent(userInput)
				input.composer.textContent = input.message
			}, 0)
		})
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_INPUT_FAILED',
		})
		expect(enterCount).toBe(0)
	})

	it('never presses Enter when the Discord route changes during async Slate commit', async () => {
		const input = valid()
		let enterCount = 0
		input.composer.addEventListener('beforeinput', (event) => {
			event.preventDefault()
			queueMicrotask(() => {
				input.document.defaultView!.history.pushState({}, '', '/channels/@me/998')
				input.composer.textContent = 'draft reply'
			})
		})
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_TARGET_STALE',
		})
		expect(enterCount).toBe(0)
	})

	it('never presses Enter when the composer is remounted during async input commit', async () => {
		const input = valid()
		let enterCount = 0
		input.composer.addEventListener('beforeinput', (event) => {
			event.preventDefault()
			queueMicrotask(() => {
				const replacement = input.composer.cloneNode(false)
				input.composer.replaceWith(replacement)
				input.composer.textContent = input.message
			})
		})
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_TARGET_STALE',
		})
		expect(enterCount).toBe(0)
	})

	it('falls back to execCommand only when synthetic insertion did not write the exact body', async () => {
		const input = valid()
		const calls: unknown[][] = []
		Object.defineProperty(input.document, 'execCommand', { value: (command: string, _ui: boolean, value?: string) => {
			calls.push([command, value])
			if (command === 'insertText') input.composer.textContent = value ?? ''
			return true
		} })
		Object.defineProperty(input.composer, 'innerText', { get: () => '', set: () => {}, configurable: true })
		input.composer.addEventListener('beforeinput', (event: any) => {
			expect(event.inputType).toBe('insertText')
			expect(event.data).toBe('draft reply')
		})
		await expect(sendDiscordDirectMessage(input)).resolves.toMatchObject({ status: 'sent' })
		expect(calls).toEqual([['delete', undefined], ['insertText', 'draft reply']])
	})

	it('does not mistake a historical identical outgoing row for this send attempt', async () => {
		const harness = fixture((composer) => { composer.textContent = '' })
		const input = {
			...harness,
			targetRef: 'dm_friend',
			conversationNonce: 'conversation_1',
			message: 'draft reply',
			authorizationToken: 'authorization_1',
			observationTimeoutMs: 10,
		}
		const history = input.document.createElement('li')
		history.setAttribute('data-message-direction', 'outgoing')
		history.setAttribute('data-list-item-id', 'chat-messages___99')
		history.innerHTML = '<div class="messageContent_v1">draft reply</div>'
		input.document.querySelector('[data-list-id="chat-messages"]')!.append(history)
		input.composer.addEventListener('keydown', () => {
			input.composer.textContent = ''
		})

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
	})

	it('cannot prove a new send when any baseline outgoing row lacks a stable Discord id', async () => {
		const input = valid()
		const baseline = input.document.createElement('li')
		baseline.setAttribute('data-message-direction', 'outgoing')
		baseline.setAttribute('data-list-item-id', 'chat-messages___missing')
		baseline.innerHTML = '<div class="messageContent_v1">old body</div>'
		input.document.querySelector('[data-list-id="chat-messages"]')!.append(baseline)
		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
	})

	it('uses incoming message ids when proving the new outgoing row is globally later', async () => {
		const input = valid()
		const incoming = input.document.createElement('li')
		incoming.setAttribute('data-message-direction', 'incoming')
		incoming.setAttribute('data-list-item-id', 'chat-messages___200')
		incoming.innerHTML = '<div class="messageContent_v1">incoming history</div>'
		input.document.querySelector('[data-list-id="chat-messages"]')!.append(incoming)

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
	})

	it('accepts a new outgoing row strictly later than the incoming global maximum', async () => {
		const input = valid()
		const incoming = input.document.createElement('li')
		incoming.setAttribute('data-message-direction', 'incoming')
		incoming.setAttribute('data-list-item-id', 'chat-messages___200')
		incoming.innerHTML = '<div class="messageContent_v1">incoming history</div>'
		input.document.querySelector('[data-list-id="chat-messages"]')!.append(incoming)
		input.composer.addEventListener('keydown', () => {
			input.document.querySelector('[data-list-item-id="chat-messages___100"]')
				?.setAttribute('data-list-item-id', 'chat-messages___201')
		})

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
	})

	it('includes hidden real message-row descendants in the global baseline maximum', async () => {
		const input = valid()
		const incoming = input.document.createElement('li')
		incoming.setAttribute('data-list-item-id', 'chat-messages___200')
		incoming.setAttribute('data-message-direction', 'incoming')
		incoming.setAttribute('aria-hidden', 'true')
		input.document.querySelector('[data-list-id="chat-messages"]')!.append(incoming)

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
	})

	it('accepts a visible outgoing 201 after hidden incoming baseline row 200', async () => {
		const input = valid()
		const incoming = input.document.createElement('li')
		incoming.setAttribute('data-list-item-id', 'chat-messages___200')
		incoming.setAttribute('data-message-direction', 'incoming')
		incoming.hidden = true
		input.document.querySelector('[data-list-id="chat-messages"]')!.append(incoming)
		input.composer.addEventListener('keydown', () => {
			input.document.querySelector('[data-list-item-id="chat-messages___100"]')
				?.setAttribute('data-list-item-id', 'chat-messages___201')
		})

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
	})

	it('does not press Enter when a wrapped real historical row has no stable Discord id', async () => {
		const input = valid()
		let enterCount = 0
		const wrapper = input.document.createElement('div')
		wrapper.innerHTML = '<li data-list-item-id="chat-messages___missing" data-message-direction="incoming"></li>'
		input.document.querySelector('[data-list-id="chat-messages"]')!.append(wrapper)
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
		expect(enterCount).toBe(0)
	})

	it('does not press Enter when a historical incoming row has no stable Discord id', async () => {
		const input = valid()
		let enterCount = 0
		const incoming = input.document.createElement('li')
		incoming.setAttribute('data-message-direction', 'incoming')
		incoming.setAttribute('data-list-item-id', 'chat-messages___missing')
		incoming.innerHTML = '<div class="messageContent_v1">incoming history</div>'
		input.document.querySelector('[data-list-id="chat-messages"]')!.append(incoming)
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
		expect(enterCount).toBe(0)
	})

	it('does not press Enter when the current conversation container is not unique', async () => {
		const input = valid()
		let enterCount = 0
		const duplicate = input.document.createElement('ol')
		duplicate.setAttribute('data-list-id', 'chat-messages')
		duplicate.setAttribute('data-channel-id', '999')
		input.document.body.append(duplicate)
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
		expect(enterCount).toBe(0)
	})

	it('accepts the first stable outgoing row only when the unique conversation is truly empty', async () => {
		await expect(sendDiscordDirectMessage(valid())).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
	})

	it('does not count a non-message utility child as conversation history', async () => {
		const input = valid()
		const divider = input.document.createElement('div')
		divider.setAttribute('role', 'separator')
		input.document.querySelector('[data-list-id="chat-messages"]')!.append(divider)

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
	})

	it('waits for a delayed stable id on a new exact outgoing row before reporting sent', async () => {
		const input = valid()
		input.composer.addEventListener('keydown', () => {
			input.composer.textContent = ''
			const row = input.document.createElement('li')
			row.setAttribute('data-message-direction', 'outgoing')
			row.setAttribute('data-list-item-id', 'chat-messages___pending')
			row.innerHTML = '<div class="messageContent_v1">draft reply</div>'
			input.document.querySelector('[data-list-id="chat-messages"]')!.append(row)
			queueMicrotask(() => row.setAttribute('data-list-item-id', 'chat-messages___101'))
		})
		await expect(sendDiscordDirectMessage(input)).resolves.toMatchObject({ status: 'sent' })
	})

	it('classifies immediately when a new exact row is later marked as self-authored', async () => {
		vi.useFakeTimers()
		try {
			const harness = fixture((composer) => { composer.textContent = '' })
			const input = {
				...harness,
				targetRef: 'dm_friend',
				conversationNonce: 'conversation_1',
				message: 'draft reply',
				authorizationToken: 'authorization_1',
				observationTimeoutMs: 100,
			}
			input.composer.addEventListener('beforeinput', () => {
				const row = input.document.createElement('li')
				row.setAttribute('data-list-item-id', 'chat-messages___100')
				row.innerHTML = '<div class="messageContent_v1">draft reply</div>'
				input.document.querySelector('[data-list-id="chat-messages"]')!.append(row)
				setTimeout(() => row.setAttribute('data-is-self', 'true'), 1)
			})

			let settled: Awaited<ReturnType<typeof sendDiscordDirectMessage>> | undefined
			void sendDiscordDirectMessage(input).then((result) => { settled = result })
			await vi.advanceTimersByTimeAsync(1)
			await Promise.resolve()
			expect(settled).toEqual({ status: 'sent', observedAt: expect.any(String) })
		} finally {
			await vi.runAllTimersAsync()
			vi.useRealTimers()
		}
	})

	it('uses the frozen account identity to classify a real Discord outgoing row without synthetic direction attributes', async () => {
		const harness = fixture((composer, document) => {
			composer.textContent = ''
			const row = document.createElement('li')
			row.id = 'chat-messages-999-100'
			row.innerHTML = '<span class="username_v1">Visible Account</span><div class="messageContent_v1">draft reply</div>'
			document.querySelector('[data-list-id="chat-messages"]')!.append(row)
		})
		const input = {
			...harness,
			targetRef: 'dm_friend',
			conversationNonce: 'conversation_1',
			message: 'draft reply',
			authorizationToken: 'authorization_1',
			observationTimeoutMs: 10,
			accountNames: new Set(['Visible Account']),
		}

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
	})

	it('refuses to overwrite a visible pre-existing composer draft', async () => {
		const input = valid()
		input.composer.textContent = 'my unsent draft'
		let enterCount = 0
		input.composer.addEventListener('keydown', () => { enterCount += 1 })

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_COMPOSER_NOT_EMPTY',
		})
		expect(enterCount).toBe(0)
		expect(input.composer.textContent).toBe('my unsent draft')
	})

	it('treats Discord\'s sole U+FEFF Slate placeholder as an empty composer', async () => {
		const harness = fixture((composer, document) => {
			composer.textContent = '\uFEFF'
			const outgoing = document.createElement('li')
			outgoing.setAttribute('data-message-direction', 'outgoing')
			outgoing.setAttribute('data-list-item-id', 'chat-messages___100')
			outgoing.innerHTML = '<div class="messageContent_v1">draft reply</div>'
			document.querySelector('[data-list-id="chat-messages"]')!.append(outgoing)
		})
		const input = {
			...harness,
			targetRef: 'dm_friend',
			conversationNonce: 'conversation_1',
			message: 'draft reply',
			authorizationToken: 'authorization_1',
			observationTimeoutMs: 10,
		}
		input.composer.textContent = '\uFEFF'

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'sent', observedAt: expect.any(String),
		})
	})

	it('does not ignore U+FEFF when it accompanies a real composer draft', async () => {
		const input = valid()
		input.composer.textContent = `\uFEFFmy unsent draft`

		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_COMPOSER_NOT_EMPTY',
		})
		expect(input.composer.textContent).toBe(`\uFEFFmy unsent draft`)
	})

	it('fails closed before input for stale, non-friend, malformed, or unsafe targets', async () => {
		const stale = valid()
		await expect(sendDiscordDirectMessage({ ...stale, targetRef: 'dm_missing' })).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_TARGET_STALE',
		})
		await expect(sendDiscordDirectMessage({ ...valid(), message: 'line\u0000break' })).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_MESSAGE_INVALID',
		})
		await expect(sendDiscordDirectMessage({ ...valid(), authorizationToken: '' })).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_AUTHORIZATION_INVALID',
		})
	})

	it('reports a deterministic composer rejection as failed', async () => {
		const input = valid()
		input.composer.addEventListener('keydown', () => input.composer.setAttribute('data-send-state', 'failed'))
		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'failed', errorCode: 'DISCORD_SEND_REJECTED',
		})
	})

	it('returns unknown when the DOM disconnects after Enter and never retries the send event', async () => {
		let enterCount = 0
		const input = valid()
		input.composer.addEventListener('keydown', () => {
			enterCount += 1
			input.composer.remove()
		})
		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
		expect(enterCount).toBe(1)
	})

	it('returns unknown when more than one current composer matches', async () => {
		const input = valid()
		const duplicate = input.document.createElement('div')
		duplicate.setAttribute('role', 'textbox')
		duplicate.setAttribute('contenteditable', 'true')
		duplicate.setAttribute('data-channel-id', '999')
		input.document.body.append(duplicate)
		await expect(sendDiscordDirectMessage(input)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
	})
})
