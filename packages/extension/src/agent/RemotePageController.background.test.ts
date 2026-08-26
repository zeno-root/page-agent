import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	handleDiscordConfirmationAuthorizationMessage,
	handlePageControlMessage,
} from './RemotePageController.background'

function installChromeMock() {
	const scripting = {
		executeScript: vi.fn().mockResolvedValue([{ result: 'Example title' }]),
	}
	const tabs = {
		get: vi.fn().mockResolvedValue({ url: 'https://example.test/' }),
		sendMessage: vi.fn().mockResolvedValue({ success: true, message: 'content response' }),
	}
	;(globalThis as any).chrome = { scripting, tabs }
	return { scripting, tabs }
}

function dispatch(action: string, payload: any = {}) {
	return new Promise<any>((resolve) => {
		const asyncResponse = handlePageControlMessage(
			{ type: 'PAGE_CONTROL', action, payload, targetTabId: 9 },
			{} as chrome.runtime.MessageSender,
			resolve
		)
		expect(asyncResponse).toBe(true)
	})
}

describe('handlePageControlMessage execute_javascript', () => {
	afterEach(() => {
		vi.restoreAllMocks()
		delete (globalThis as any).chrome
	})

	it('executes JavaScript in MAIN world with an in-document origin guard', async () => {
		const { scripting, tabs } = installChromeMock()

		await expect(
			dispatch('execute_javascript', {
				script: 'return document.title',
				timeoutMs: 8_000,
				maxLength: 4_000,
			})
		).resolves.toEqual({
			success: true,
			message: '✅ Executed JavaScript. Result: Example title',
		})

		expect(scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({
			target: { tabId: 9 }, world: 'MAIN', args: ['return document.title'],
		}))
		expect(tabs.sendMessage).not.toHaveBeenCalled()
	})

	it('continues to proxy ordinary page control actions to the content script', async () => {
		const { tabs } = installChromeMock()

		await expect(dispatch('get_browser_state')).resolves.toEqual({
			success: true,
			message: 'content response',
		})

		expect(tabs.sendMessage).toHaveBeenCalledWith(9, {
			type: 'PAGE_CONTROL',
			action: 'get_browser_state',
			payload: {},
		})
	})

	it('checks the final injected document instead of a preflight tab URL', async () => {
		const { scripting, tabs } = installChromeMock()
		await dispatch('execute_javascript', { script: 'document.body.remove()' })
		expect(tabs.get).not.toHaveBeenCalled()
		const injected = scripting.executeScript.mock.calls[0][0].func
		const previousLocation = (globalThis as any).location
		;(globalThis as any).location = { protocol: 'https:', hostname: 'discord.com' }
		await expect(injected('return true')).rejects.toThrow('PAGE_AGENT_CONFIRMATION_REQUIRED')
		;(globalThis as any).location = previousLocation
	})

	it('does not log missing content-script receivers as extension errors', async () => {
		const { tabs } = installChromeMock()
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		tabs.sendMessage.mockRejectedValueOnce(
			new Error('Could not establish connection. Receiving end does not exist.')
		)

		await expect(dispatch('get_browser_state')).resolves.toEqual({
			success: false,
			error: 'NO_CONTENT_SCRIPT_RECEIVER: Target tab is not ready for Page Agent controls.',
		})

		expect(errorSpy).not.toHaveBeenCalled()
	})

	it('rejects random confirmation ids and consumes a trusted approval exactly once', async () => {
		const { tabs } = installChromeMock()
		let handshake: any
		handlePageControlMessage(
			{ type: 'PAGE_CONTROL', action: 'get_my_tab_id', payload: {}, targetTabId: 9 },
			{ tab: { id: 9 } } as chrome.runtime.MessageSender,
			(response) => { handshake = response }
		)
		const payload = {
			action: 'click_element', payload: [4], confirmationId: 'approved-1',
			targetProof: 'proof-1', authorizationToken: 'approval-token-1',
		}
		await expect(dispatch('execute_discord_confirmed_action', payload)).resolves.toMatchObject({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_REQUIRED',
		})

		const approvalResponse = vi.fn()
		const subframeResponse = vi.fn()
		handleDiscordConfirmationAuthorizationMessage({
			type: 'DISCORD_CONFIRMATION_APPROVED_V1', confirmationId: 'approved-1',
			authorizationToken: 'approval-token-1', tabId: 9,
		}, {
			url: 'https://indofun.ai/embedded', frameId: 1,
			tab: { id: 12, url: 'https://indofun.ai/aigc' },
		} as chrome.runtime.MessageSender, subframeResponse)
		expect(subframeResponse).toHaveBeenCalledWith({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_EXPIRED',
		})
		const invalidTabResponse = vi.fn()
		handleDiscordConfirmationAuthorizationMessage({
			type: 'DISCORD_CONFIRMATION_APPROVED_V1', confirmationId: 'approved-1',
			authorizationToken: 'approval-token-1', tabId: 9,
		}, {
			url: 'https://indofun.ai/aigc', frameId: 0,
			tab: { id: -1, url: 'https://indofun.ai/aigc' },
		} as chrome.runtime.MessageSender, invalidTabResponse)
		expect(invalidTabResponse).toHaveBeenCalledWith({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_EXPIRED',
		})
		handleDiscordConfirmationAuthorizationMessage({
			type: 'DISCORD_CONFIRMATION_APPROVED_V1', confirmationId: 'approved-1',
			authorizationToken: 'approval-token-1', tabId: 9,
		}, {
			url: 'https://indofun.ai/aigc', frameId: 0,
			tab: { id: 12, url: 'https://indofun.ai/aigc' },
		} as chrome.runtime.MessageSender, approvalResponse)
		expect(approvalResponse).toHaveBeenCalledWith({ success: true })

		await expect(dispatch('execute_discord_confirmed_action', payload)).resolves.toEqual({
			success: true, message: 'content response',
		})
		expect(tabs.sendMessage).toHaveBeenLastCalledWith(9, {
			type: 'PAGE_CONTROL', action: 'execute_discord_confirmed_action',
			payload: {
				action: 'click_element', payload: [4], confirmationId: 'approved-1',
				targetProof: 'proof-1', pageControlSecret: handshake.pageControlSecret,
			},
		})
		await expect(dispatch('execute_discord_confirmed_action', payload)).resolves.toMatchObject({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_REQUIRED',
		})
	})

	it('never forwards the dedicated direct-message action into the generic PageController dispatch', async () => {
		const { tabs } = installChromeMock()
		await expect(dispatch('execute_discord_confirmed_action', {
			action: 'send_discord_direct_message', payload: {}, confirmationId: 'untrusted-1',
			targetProof: 'proof-1', authorizationToken: 'approval-token-1',
		})).resolves.toEqual({ success: false, error: 'PAGE_AGENT_CONFIRMATION_REQUIRED' })
		expect(tabs.sendMessage).not.toHaveBeenCalled()
	})
})
