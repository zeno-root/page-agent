import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)

export function parseBridgeSmokeOptions(argv, cwd = process.cwd()) {
	const values = new Map()
	for (const argument of argv) {
		const match = /^--([^=]+)=(.*)$/.exec(argument)
		if (match) values.set(match[1], match[2])
	}
	const baseUrl = values.get('base-url') || 'http://127.0.0.1:4800/'
	const extensionPath = path.resolve(
		cwd,
		values.get('extension-path') || 'packages/extension/.output/chrome-mv3'
	)
	const reportPathValue = values.get('report-path')
	if (!reportPathValue) throw new Error('Bridge smoke requires --report-path')
	const reportPath = path.resolve(cwd, reportPathValue)
	const parsed = new URL(baseUrl)
	if (!['http://localhost:4800', 'http://127.0.0.1:4800'].includes(parsed.origin)) {
		throw new Error('Bridge fixture must use an approved loopback AIGC origin')
	}
	return { baseUrl: parsed.href, extensionPath, reportPath }
}

export function extensionIdFromManifest(manifest) {
	if (!manifest?.key) throw new Error('Extension manifest requires a deterministic key')
	const hash = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest()
	return [...hash.subarray(0, 16)]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('')
		.replace(/[0-9a-f]/g, (character) =>
			String.fromCharCode('a'.charCodeAt(0) + Number.parseInt(character, 16)))
}

async function main() {
	const options = parseBridgeSmokeOptions(process.argv.slice(2))
	const manifest = JSON.parse(readFileSync(path.join(options.extensionPath, 'manifest.json'), 'utf8'))
	if (manifest.version !== '1.8.5') throw new Error(`Expected extension 1.8.5, received ${manifest.version}`)
	const extensionId = extensionIdFromManifest(manifest)
	let llmRequestCount = 0
	const server = http.createServer((request, response) => {
		if (request.method === 'POST' && request.url === '/v1/chat/completions') {
			llmRequestCount += 1
			request.resume()
			const args = llmRequestCount === 1
				? {
					evaluation_previous_goal: 'Initial observation completed',
					memory: 'Read-only smoke task',
					next_goal: 'Extract visible page text',
					action: { extract_page_text: { max_length: 500 } },
				}
				: {
					evaluation_previous_goal: 'Visible page text extracted',
					memory: 'Read-only extraction succeeded',
					next_goal: 'Finish without mutation',
					action: { done: { text: 'bridge smoke complete', success: true } },
				}
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify({
				choices: [{
					finish_reason: 'tool_calls',
					message: { tool_calls: [{ function: {
						name: 'AgentOutput', arguments: JSON.stringify(args),
					} }] },
				}],
				usage: {},
			}))
			return
		}
		response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
		response.end('<!doctype html><title>AIGC bridge smoke</title><main>bridge smoke visible text</main>')
	})
	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(4800, new URL(options.baseUrl).hostname, resolve)
	})
	const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'aigc-bridge-smoke-'))
	let context
	try {
		const { chromium } = require('playwright')
		const channel = process.env.PLAYWRIGHT_CHANNEL || undefined
		context = await chromium.launchPersistentContext(userDataDir, {
			...(channel ? { channel } : {}),
			headless: false,
			args: [
				`--disable-extensions-except=${options.extensionPath}`,
				`--load-extension=${options.extensionPath}`,
				'--no-first-run',
				'--no-default-browser-check',
			],
		})
		let worker = context.serviceWorkers()[0]
		if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 10_000 })
		const page = await context.newPage()
		const consoleErrors = []
		page.on('console', (message) => {
			if (message.type() === 'error') consoleErrors.push(message.text())
		})
		await page.goto(options.baseUrl)
		const result = await page.evaluate(async ({ extensionId, baseUrl }) => {
			window.__pageAgentBridgeExecuteCount = 0
			window.addEventListener('message', (event) => {
				if (event.source === window && event.data?.channel === 'PAGE_AGENT_EXT_V2_REQUEST' &&
					event.data?.action === 'execute') {
					window.__pageAgentBridgeExecuteCount += 1
				}
			})
			async function helloWithRetry() {
				let lastError
				for (let attempt = 0; attempt < 40; attempt += 1) {
					try {
						return await new Promise((resolve, reject) => {
							chrome.runtime.sendMessage(extensionId, {
					type: 'PAGE_AGENT_PLATFORM_HELLO',
					protocolVersion: 2,
					clientInstanceId: 'bridge-smoke-client',
							}, (response) => {
								if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
								else resolve(response)
							})
						})
					} catch (error) {
						lastError = error
						await new Promise((resolve) => setTimeout(resolve, 50))
					}
				}
				throw lastError || new Error('hello failed')
			}
			const hello = await helloWithRetry()
			const started = Date.now()
			while (!window.PAGE_AGENT_EXT_V2) {
				if (Date.now() - started > 5_000) throw new Error('PAGE_AGENT_EXT_V2 was not installed')
				await new Promise((resolve) => setTimeout(resolve, 25))
			}
			const session = window.PAGE_AGENT_EXT_V2.bindSession({
				bridgeSessionId: hello.bridgeSessionId,
				clientInstanceId: 'bridge-smoke-client',
			})
			const pong = await session.ping()
			const statuses = []
			const execution = await session.execute({
				requestId: 'bridge-smoke-request',
				clientInstanceId: 'bridge-smoke-client',
				task: 'Read the visible page text and finish without changing the page.',
				config: {
					baseURL: `${new URL(baseUrl).origin}/v1`,
					model: 'bridge-smoke-model',
					includeInitialTab: true,
					onStatusChange: (status) => statuses.push(status),
				},
			})
			const statusBeforeReload = await session.taskStatus('bridge-smoke-request')
			session.dispose()
			return {
				hello,
				pong,
				execution,
				statuses,
				statusBeforeReload,
				executeCount: window.__pageAgentBridgeExecuteCount,
				factoryProtocolVersion: window.PAGE_AGENT_EXT_V2.protocolVersion,
				factoryCapabilities: window.PAGE_AGENT_EXT_V2.capabilities,
			}
		}, { extensionId, baseUrl: options.baseUrl })
		if (result.hello?.ok !== true || result.hello.protocolVersion !== 2 ||
			result.pong?.bridgeSessionId !== result.hello.bridgeSessionId ||
			result.execution?.success !== true || !result.statuses.includes('running') ||
			result.statusBeforeReload?.state !== 'completed' || result.executeCount !== 1 ||
			result.factoryProtocolVersion !== 2 || llmRequestCount !== 2) {
			throw new Error(`Invalid bridge result: ${JSON.stringify(result)}`)
		}

		const oldWorker = worker
		await oldWorker.evaluate(() => chrome.runtime.reload())
		worker = await context.waitForEvent('serviceworker', {
			timeout: 10_000,
			predicate: (candidate) => candidate !== oldWorker,
		})
		const recovered = await page.evaluate(async ({ extensionId }) => {
			let hello
			for (let attempt = 0; attempt < 40; attempt += 1) {
				try {
					hello = await new Promise((resolve, reject) => {
						chrome.runtime.sendMessage(extensionId, {
							type: 'PAGE_AGENT_PLATFORM_HELLO', protocolVersion: 2,
							clientInstanceId: 'bridge-smoke-client',
						}, (response) => chrome.runtime.lastError
							? reject(new Error(chrome.runtime.lastError.message))
							: resolve(response))
					})
					break
				} catch {
					await new Promise((resolve) => setTimeout(resolve, 50))
				}
			}
			if (!hello?.ok) throw new Error('recovery hello failed')
			const session = window.PAGE_AGENT_EXT_V2.bindSession({
				bridgeSessionId: hello.bridgeSessionId,
				clientInstanceId: 'bridge-smoke-client',
			})
			const pong = await session.ping()
			const status = await session.taskStatus('bridge-smoke-request')
			session.dispose()
			return { hello, pong, status }
		}, { extensionId })
		if (recovered.pong?.bridgeSessionId !== recovered.hello.bridgeSessionId ||
			!['completed', 'interrupted', 'unknown'].includes(recovered.status?.state)) {
			throw new Error(`Invalid recovery result: ${JSON.stringify(recovered)}`)
		}
		await page.waitForTimeout(500)
		const executeCountAfterReload = await page.evaluate(() => window.__pageAgentBridgeExecuteCount)
		if (executeCountAfterReload !== 1 || llmRequestCount !== 2) {
			throw new Error(`Task replay detected after reload: ${JSON.stringify({
				executeCountAfterReload,
				llmRequestCount,
			})}`)
		}
		if (consoleErrors.length > 0) throw new Error(`Console errors: ${consoleErrors.join(' | ')}`)
		const report = {
			ok: true,
			extensionId,
			extensionVersion: result.hello.extensionVersion,
			protocolVersion: result.hello.protocolVersion,
			capabilities: result.factoryCapabilities,
			ackObserved: result.statuses.includes('running'),
			readOnlyExecutionSuccess: result.execution.success,
			executeCount: executeCountAfterReload,
			llmRequestCount,
			taskStatusBeforeReload: result.statusBeforeReload.state,
			taskStatusAfterReload: recovered.status.state,
			recoveredWithoutPageRefresh: true,
			consoleErrors,
		}
		await writeFile(options.reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
		console.log(JSON.stringify(report, null, 2))
	} finally {
		await context?.close().catch(() => {})
		await new Promise((resolve) => server.close(resolve))
		await rm(userDataDir, { recursive: true, force: true })
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main()
}
