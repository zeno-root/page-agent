import type { LLMConfig } from '@page-agent/llms'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	createExtensionBackgroundFetch,
	handleLlmFetchMessage,
	withExtensionBackgroundFetch,
} from './backgroundFetch'

describe('extension background LLM fetch', () => {
	afterEach(() => {
		vi.restoreAllMocks()
		delete (globalThis as any).chrome
	})

	it('injects a runtime-message fetch when no custom fetch is configured', () => {
		const input: LLMConfig = {
			baseURL: 'http://127.0.0.1:4800/api/page-agent/llm-proxy',
			model: 'server-configured',
		}
		const config = withExtensionBackgroundFetch(input)

		expect(config.customFetch).toBeTypeOf('function')
	})

	it('preserves caller-provided custom fetch', () => {
		const customFetch = vi.fn<typeof fetch>()
		const input: LLMConfig = {
			baseURL: 'http://127.0.0.1:4800/api/page-agent/llm-proxy',
			model: 'server-configured',
			customFetch,
		}
		const config = withExtensionBackgroundFetch(input)

		expect(config.customFetch).toBe(customFetch)
	})

	it('sends LLM requests through chrome.runtime and rebuilds the response', async () => {
		const sendMessage = vi.fn().mockResolvedValue({
			ok: true,
			response: {
				status: 201,
				statusText: 'Created',
				headers: [['content-type', 'application/json']],
				body: '{"ok":true}',
			},
		})
		;(globalThis as any).chrome = { runtime: { sendMessage } }

		const response = await createExtensionBackgroundFetch()('http://127.0.0.1:4800/v1', {
			method: 'POST',
			headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
			body: '{"hello":"world"}',
		})

		expect(sendMessage).toHaveBeenCalledWith({
			type: 'LLM_FETCH',
			url: 'http://127.0.0.1:4800/v1',
			init: {
				method: 'POST',
				headers: [
					['Authorization', 'Bearer token'],
					['Content-Type', 'application/json'],
				],
				body: '{"hello":"world"}',
			},
		})
		expect(response.status).toBe(201)
		expect(response.headers.get('content-type')).toBe('application/json')
		await expect(response.json()).resolves.toEqual({ ok: true })
	})

	it('handles LLM fetch requests in the background service worker', async () => {
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
			new Response('{"ok":true}', {
				status: 200,
				statusText: 'OK',
				headers: { 'Content-Type': 'application/json' },
			})
		)

		const response = await new Promise<any>((resolve) => {
			const asyncResponse = handleLlmFetchMessage(
				{
					type: 'LLM_FETCH',
					url: 'http://127.0.0.1:4800/api/page-agent/llm-proxy/chat/completions',
					init: {
						method: 'POST',
						headers: [['Authorization', 'Bearer token']],
						body: '{}',
					},
				},
				resolve,
				fetchMock
			)
			expect(asyncResponse).toBe(true)
		})

		expect(fetchMock).toHaveBeenCalledWith(
			'http://127.0.0.1:4800/api/page-agent/llm-proxy/chat/completions',
			{
				method: 'POST',
				headers: { Authorization: 'Bearer token' },
				body: '{}',
			}
		)
		expect(response).toEqual({
			ok: true,
			response: {
				status: 200,
				statusText: 'OK',
				headers: [['content-type', 'application/json']],
				body: '{"ok":true}',
			},
		})
	})
})
