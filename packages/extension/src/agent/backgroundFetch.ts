import type { LLMConfig } from '@page-agent/llms'

type SerializedHeaders = [string, string][]

interface SerializedFetchInit {
	method?: string
	headers?: SerializedHeaders
	body?: BodyInit | null
}

interface LlmFetchMessage {
	type: 'LLM_FETCH'
	url: string
	init?: SerializedFetchInit
}

interface SerializedFetchResponse {
	status: number
	statusText: string
	headers: SerializedHeaders
	body: string
}

interface LlmFetchSuccess {
	ok: true
	response: SerializedFetchResponse
}

interface LlmFetchFailure {
	ok: false
	error: { name?: string; message: string }
}

export function withExtensionBackgroundFetch<TConfig extends LLMConfig>(config: TConfig): TConfig {
	if (config.customFetch) return config
	return {
		...config,
		customFetch: createExtensionBackgroundFetch(),
	}
}

export function createExtensionBackgroundFetch(): typeof fetch {
	return async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const runtime = globalThis.chrome?.runtime
		if (!runtime?.sendMessage) return fetch(input, init)

		if (init.signal?.aborted) throw abortError()

		const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url
		const response = (await runtime.sendMessage({
			type: 'LLM_FETCH',
			url,
			init: serializeFetchInit(init),
		} satisfies LlmFetchMessage)) as LlmFetchSuccess | LlmFetchFailure | undefined

		if (!response) throw new Error('LLM fetch background proxy returned no response')
		if (!response.ok) {
			const error = new Error(response.error?.message || 'LLM fetch failed')
			error.name = response.error?.name || 'Error'
			throw error
		}

		return new Response(response.response.body, {
			status: response.response.status,
			statusText: response.response.statusText,
			headers: response.response.headers,
		})
	}
}

export function handleLlmFetchMessage(
	message: LlmFetchMessage,
	sendResponse: (response: LlmFetchSuccess | LlmFetchFailure) => void,
	fetchFn: typeof fetch = fetch
): true | undefined {
	if (message.type !== 'LLM_FETCH') return

	const url = message.url || ''
	if (!/^https?:\/\//i.test(url)) {
		sendResponse({
			ok: false,
			error: { name: 'TypeError', message: 'Only http(s) LLM fetch URLs are allowed' },
		})
		return
	}

	fetchFn(url, deserializeFetchInit(message.init))
		.then(async (response) => {
			sendResponse({
				ok: true,
				response: {
					status: response.status,
					statusText: response.statusText,
					headers: Array.from(response.headers.entries()),
					body: await response.text(),
				},
			})
		})
		.catch((error) => {
			sendResponse({
				ok: false,
				error: {
					name: error instanceof Error ? error.name : 'Error',
					message: error instanceof Error ? error.message : String(error),
				},
			})
		})

	return true
}

function serializeFetchInit(init: RequestInit): SerializedFetchInit {
	return {
		method: init.method,
		headers: serializeHeaders(init.headers),
		body: init.body ?? null,
	}
}

function serializeHeaders(headers: HeadersInit | undefined): SerializedHeaders {
	if (!headers) return []
	if (headers instanceof Headers) return Array.from(headers.entries())
	if (Array.isArray(headers)) return headers.map(([key, value]) => [key, value])
	return Object.entries(headers)
}

function deserializeFetchInit(init: SerializedFetchInit | undefined): RequestInit {
	return {
		method: init?.method,
		headers: Object.fromEntries(init?.headers || []),
		body: init?.body ?? undefined,
	}
}

function abortError(): DOMException {
	return new DOMException('The operation was aborted.', 'AbortError')
}
