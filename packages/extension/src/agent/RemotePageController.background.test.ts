import { afterEach, describe, expect, it, vi } from 'vitest'

import { handlePageControlMessage } from './RemotePageController.background'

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

	it('routes JavaScript through the final content document instead of a racy background check', async () => {
		const { scripting, tabs } = installChromeMock()

		await expect(
			dispatch('execute_javascript', {
				script: 'return document.title',
				timeoutMs: 8_000,
				maxLength: 4_000,
			})
		).resolves.toEqual({ success: true, message: 'content response' })

		expect(scripting.executeScript).not.toHaveBeenCalled()
		expect(tabs.sendMessage).toHaveBeenCalledWith(9, expect.objectContaining({
			action: 'execute_javascript',
		}))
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

	it('does not use a check-then-execute background path when the tab navigates', async () => {
		const { scripting, tabs } = installChromeMock()
		tabs.sendMessage.mockResolvedValueOnce({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_REQUIRED',
		})
		await expect(dispatch('execute_javascript', { script: 'document.body.remove()' })).resolves.toEqual({
			success: false, error: 'PAGE_AGENT_CONFIRMATION_REQUIRED',
		})
		expect(tabs.get).not.toHaveBeenCalled()
		expect(scripting.executeScript).not.toHaveBeenCalled()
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
})
