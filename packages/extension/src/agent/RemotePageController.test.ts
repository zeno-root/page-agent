import { afterEach, describe, expect, it, vi } from 'vitest'

import { RemotePageController } from './RemotePageController'
import { DiscordConfirmationGate } from './discord/DiscordConfirmationGate'

function installChromeMock() {
	const sendMessage = vi.fn(async (_message?: any): Promise<any> => ({
		success: true,
		message: '✅ Executed JavaScript. Result: Example',
	}))
	;(globalThis as any).chrome = {
		runtime: { sendMessage },
	}
	return { sendMessage }
}

function createTabsController(url = 'https://example.test/') {
	return {
		currentTabId: 9,
		getTabInfo: vi.fn(async () => ({ url, title: 'Example' })),
	} as any
}

const selectedUploadFile = {
	name: 'report.txt',
	type: 'text/plain',
	contentBase64: 'SGVsbG8=',
	size: 5,
}

async function sendDiscordDirectMessageWithRemoteResult(remoteResult: unknown) {
	const { sendMessage } = installChromeMock()
	sendMessage.mockImplementation(async (message: any) => {
		if (message?.type === 'DISCORD_DIRECT_MESSAGE_PREPARE_V1') {
			return { success: true, targetSummary: 'Direct message with Alpha' }
		}
		if (message?.type === 'DISCORD_DIRECT_MESSAGE_SEND_V1') return remoteResult
		return null
	})
	const gate = new DiscordConfirmationGate({ createId: () => 'confirmation-direct-message' })
	const controller = new RemotePageController(
		createTabsController('https://discord.com/channels/@me/999'),
		{
			discordConfirmation: {
				gate,
				getTaskContext: () => ({ taskId: 'task-1', connectionId: 'connection-1', tabId: 9 }),
				onConfirmationRequired: () => {},
			},
		}
	)
	const pending = controller.sendDiscordDirectMessage({
		targetRef: 'dm_friend', conversationNonce: 'conversation_1', message: 'exact body',
	})
	await vi.waitFor(() => expect(gate.current()?.confirmationId).toBe('confirmation-direct-message'))
	gate.resolve({ confirmationId: 'confirmation-direct-message', decision: 'approve' })
	return pending
}

describe('RemotePageController executeJavascript', () => {
	afterEach(() => {
		delete (globalThis as any).chrome
	})

	it('forwards execute_javascript to the current tab with timeout and result bounds', async () => {
		const { sendMessage } = installChromeMock()
		const controller = new RemotePageController(createTabsController())

		const result = await controller.executeJavascript('return document.title')

		expect(result).toEqual({ success: true, message: '✅ Executed JavaScript. Result: Example' })
		expect(sendMessage).toHaveBeenCalledWith({
			type: 'PAGE_CONTROL',
			action: 'execute_javascript',
			targetTabId: 9,
			payload: {
				script: 'return document.title',
				timeoutMs: 8_000,
				maxLength: 4_000,
			},
		})
	})

	it('rejects execute_javascript on browser-internal pages before sending a message', async () => {
		const { sendMessage } = installChromeMock()
		const controller = new RemotePageController(createTabsController('chrome://settings'))

		const result = await controller.executeJavascript('return document.title')

		expect(result.success).toBe(false)
		expect(result.message).toContain('Operation not allowed')
		expect(sendMessage).not.toHaveBeenCalled()
	})

	it('forwards keyboard and hover actions to the current tab', async () => {
		const { sendMessage } = installChromeMock()
		const controller = new RemotePageController(createTabsController())

		await controller.pressKey('Enter')
		await controller.hoverElement(3)

		expect(sendMessage).toHaveBeenCalledWith({
			type: 'PAGE_CONTROL',
			action: 'press_key',
			targetTabId: 9,
			payload: ['Enter'],
		})
		expect(sendMessage).toHaveBeenCalledWith({
			type: 'PAGE_CONTROL',
			action: 'hover_element',
			targetTabId: 9,
			payload: [3],
		})
	})

	it('forwards page text and table extraction actions to the current tab', async () => {
		const { sendMessage } = installChromeMock()
		const controller = new RemotePageController(createTabsController())

		await controller.extractPageText({ maxLength: 1200 })
		await controller.extractStructuredTable({ index: 3, maxLength: 1200 })

		expect(sendMessage).toHaveBeenCalledWith({
			type: 'PAGE_CONTROL',
			action: 'extract_page_text',
			targetTabId: 9,
			payload: [{ maxLength: 1200 }],
		})
		expect(sendMessage).toHaveBeenCalledWith({
			type: 'PAGE_CONTROL',
			action: 'extract_structured_table',
			targetTabId: 9,
			payload: [{ index: 3, maxLength: 1200 }],
		})
	})

	it('forwards the user-selected upload file to the current tab', async () => {
		const { sendMessage } = installChromeMock()
		const controller = new RemotePageController(createTabsController(), {
			getSelectedUploadFile: () => selectedUploadFile,
		})

		await controller.uploadFile(7)

		expect(sendMessage).toHaveBeenCalledWith({
			type: 'PAGE_CONTROL',
			action: 'upload_file',
			targetTabId: 9,
			payload: [7, selectedUploadFile],
		})
	})

	it('rejects upload_file when the user has not selected a file', async () => {
		const { sendMessage } = installChromeMock()
		const controller = new RemotePageController(createTabsController(), {
			getSelectedUploadFile: () => null,
		})

		const result = await controller.uploadFile(7)

		expect(result.success).toBe(false)
		expect(result.message).toContain('No upload file selected')
		expect(sendMessage).not.toHaveBeenCalled()
	})

	it('blocks a Discord mutation, emits a transient confirmation, then executes exactly once', async () => {
		const { sendMessage } = installChromeMock()
		sendMessage.mockImplementation(async (message: any) =>
			message.action === 'describe_discord_action'
				? { success: true, targetSummary: 'Message #general', targetProof: 'element-proof-1', adapterIntent: null }
				: { success: true, message: 'typed' }
		)
		const gate = new DiscordConfirmationGate({ createId: () => 'confirmation-1' })
		const confirmations: unknown[] = []
		const controller = new RemotePageController(createTabsController('https://discord.com/channels/1/2'), {
			discordConfirmation: {
				gate,
				getTaskContext: () => ({ taskId: 'task-1', connectionId: 'connection-1', tabId: 9 }),
				onConfirmationRequired: (confirmation) => confirmations.push(confirmation),
			},
		})

		const pending = controller.inputText(4, 'hello')
		await vi.waitFor(() => expect(confirmations).toHaveLength(1))
		expect(controller.hasSensitiveDiscordMutation).toBe(true)
		expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'input_text' }))

		gate.resolve({ confirmationId: 'confirmation-1', decision: 'approve' })
		await expect(pending).resolves.toEqual({
			success: true,
			message: '✅ Entered confirmed text into the selected Discord target.',
		})
		expect(sendMessage).toHaveBeenCalledTimes(3)
		expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
			action: 'execute_discord_confirmed_action',
			payload: expect.objectContaining({ confirmationId: 'confirmation-1', targetProof: 'element-proof-1' }),
		}))
		controller.resetSensitiveDiscordMutation()
		expect(controller.hasSensitiveDiscordMutation).toBe(false)
	})

	it('keeps safe Discord reads unblocked and fails closed for script execution', async () => {
		const { sendMessage } = installChromeMock()
		const gate = new DiscordConfirmationGate({ createId: () => 'confirmation-1' })
		const controller = new RemotePageController(createTabsController('https://discord.com/channels/1/2'), {
			discordConfirmation: {
				gate,
				getTaskContext: () => ({ taskId: 'task-1', connectionId: null, tabId: 9 }),
				onConfirmationRequired: vi.fn(),
			},
		})

		await controller.scroll({ down: true, numPages: 1 })
		expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'scroll' }))
		const pending = controller.executeJavascript('document.body.remove()')
		await vi.waitFor(() => expect(gate.current()).not.toBeNull())
		expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'execute_javascript' }))
		gate.resolve({ confirmationId: 'confirmation-1', decision: 'reject' })
		await expect(pending).resolves.toMatchObject({ success: false, code: 'PAGE_AGENT_CONFIRMATION_REJECTED' })
	})

	it('fails closed when a legacy controller reaches Discord without a confirmation context', async () => {
		const { sendMessage } = installChromeMock()
		const controller = new RemotePageController(
			createTabsController('https://discord.com/channels/1/2')
		)
		await expect(controller.clickElement(4)).resolves.toMatchObject({
			success: false,
			code: 'PAGE_AGENT_CONFIRMATION_REQUIRED',
		})
		expect(sendMessage).not.toHaveBeenCalled()
	})

	it('redacts Discord mutation bodies before core telemetry can observe them', async () => {
		installChromeMock()
		const controller = new RemotePageController(createTabsController('https://discord.com/channels/1/2'))
		await controller.scroll({ down: true, numPages: 1 })
		const secret = 'private message body'
		const telemetry = await controller.sanitizeToolTelemetry('input_text', { index: 4, text: secret })
		expect(telemetry.redacted).toBe(true)
		expect(JSON.stringify(telemetry)).not.toContain(secret)
		expect(telemetry.input).toEqual({ index: 4, text: '[redacted Discord content: 20 characters]' })
	})

	it('redacts every potential mutation without relying on a cached Discord URL', async () => {
		installChromeMock()
		const controller = new RemotePageController(createTabsController('https://example.test/'))
		const secret = 'private body after navigation'

		for (const [tool, input] of [
			['click_element_by_index', { index: 4 }],
			['input_text', { index: 4, text: secret }],
			['press_key', { key: 'Enter' }],
			['select_dropdown_option', { index: 4, text: secret }],
			['upload_file', { index: 4, file: secret }],
			['execute_javascript', { script: secret }],
		] as const) {
			const telemetry = await controller.sanitizeToolTelemetry(tool, input)
			expect(telemetry.redacted, tool).toBe(true)
			expect(JSON.stringify(telemetry), tool).not.toContain(secret)
		}

		await expect(controller.sanitizeToolTelemetry('scroll', { down: true })).resolves.toEqual({
			input: { down: true }, redacted: false,
		})
	})
})

describe('RemotePageController Discord send result validation', () => {
	afterEach(() => {
		delete (globalThis as any).chrome
	})

	it.each([
		['missing response', undefined],
		['malformed response', { success: true, result: null }],
		['outer response with an extra own key', {
			success: true,
			result: { status: 'sent', observedAt: '2026-08-17T00:00:00.000Z' },
			extra: true,
		}],
		['outer response with inherited success', Object.assign(Object.create({ success: true }), {
			result: { status: 'sent', observedAt: '2026-08-17T00:00:00.000Z' },
		})],
		['outer response with a key-join collision and inherited envelope', Object.assign(Object.create({
			success: true,
			result: { status: 'sent', observedAt: '2026-08-17T00:00:00.000Z' },
		}), {
			['result\nsuccess']: true,
		})],
		['outer response with success false', {
			success: false,
			result: { status: 'sent', observedAt: '2026-08-17T00:00:00.000Z' },
		}],
		['outer response with string success', {
			success: 'true',
			result: { status: 'sent', observedAt: '2026-08-17T00:00:00.000Z' },
		}],
		['non-canonical sent timestamp', { success: true, result: { status: 'sent', observedAt: 'not-an-iso-timestamp' } }],
		['non-canonical unknown code', { success: true, result: { status: 'unknown', errorCode: 'WRONG' } }],
		['non-whitelisted failed code', { success: true, result: { status: 'failed', errorCode: 'EVIL' } }],
		['nested result with a key-join collision and inherited sent fields', {
			success: true,
			result: Object.assign(Object.create({
				status: 'sent', observedAt: '2026-08-17T00:00:00.000Z',
			}), {
				['observedAt\nstatus']: true,
			}),
		}],
	])('normalizes a %s directly to the canonical unknown result', async (_case, remoteResult) => {
		await expect(sendDiscordDirectMessageWithRemoteResult(remoteResult)).resolves.toEqual({
			status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN',
		})
	})

	it.each([
		{ status: 'sent', observedAt: '2026-08-17T00:00:00.000Z' },
		{ status: 'unknown', errorCode: 'DISCORD_SEND_RESULT_UNKNOWN' },
		{ status: 'failed', errorCode: 'DISCORD_SEND_REJECTED' },
	])('preserves a strictly valid remote result %#', async (result) => {
		await expect(sendDiscordDirectMessageWithRemoteResult({ success: true, result })).resolves.toEqual(result)
	})
})
