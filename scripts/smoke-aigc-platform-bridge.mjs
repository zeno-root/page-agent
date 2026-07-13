import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
	extensionIdFromManifest,
	extensionIdFromWorker,
	openExtensionControlPage,
	resolvePlaywrightChromium,
	waitForExtensionWorker,
} from './smoke-extension.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const EXPECTED_BASE_URL = 'http://localhost:4800'
const EXPECTED_EXTENSION_VERSION = '1.8.1'
const EXPECTED_PROTOCOL_VERSION = 2
const REQUIRED_CAPABILITIES = ['execute', 'stop', 'taskStatus']
const REQUIRED_EXTERNAL_MATCHES = [
	'http://localhost:4800/*',
	'http://127.0.0.1:4800/*',
	'https://dev.indofun.ai/*',
	'https://beta.indofun.ai/*',
	'https://indofun.ai/*',
	'https://www.indofun.ai/*',
]

const fixtureHtml = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>AIGC Bridge Smoke Fixture</title>
	</head>
	<body>
		<main>
			<h1>AIGC Bridge Smoke Fixture</h1>
			<p id="read-only-proof">This fixture is read-only.</p>
		</main>
		<script>
			(() => {
				const clientInstanceId = 'aigc-bridge-smoke-client'
				const requestId = 'aigc-bridge-smoke-request'
				const marker = crypto.randomUUID()
				let session = null
				let executeApiCallCount = 0
				const statuses = []
				const responses = []

				window.addEventListener('message', (event) => {
					if (event.source !== window) return
					if (event.data?.channel !== 'PAGE_AGENT_EXT_V2_RESPONSE') return
					responses.push({ action: event.data.action, requestId: event.data.requestId })
				})

				function externalHello(extensionId) {
					return new Promise((resolve, reject) => {
						if (!globalThis.chrome?.runtime?.sendMessage) {
							reject(new Error('Chrome external messaging API is unavailable'))
							return
						}
						chrome.runtime.sendMessage(
							extensionId,
							{
								type: 'PAGE_AGENT_PLATFORM_HELLO',
								protocolVersion: 2,
								clientInstanceId,
							},
							(response) => {
								const error = chrome.runtime.lastError
								if (error) reject(new Error(error.message))
								else resolve(response)
							}
						)
					})
				}

				window.__AIGC_BRIDGE_SMOKE__ = {
					marker,
					requestId,
					externalHello,
					bind(hello) {
						const factory = window.PAGE_AGENT_EXT_V2
						if (!factory) throw new Error('PAGE_AGENT_EXT_V2 was not injected')
						session?.dispose()
						session = factory.bindSession({
							bridgeSessionId: hello.bridgeSessionId,
							clientInstanceId,
						})
						return {
							protocolVersion: factory.protocolVersion,
							capabilities: [...factory.capabilities],
						}
					},
					ping() {
						return session.ping()
					},
					async executeReadOnly() {
						executeApiCallCount += 1
						const result = await session.execute({
							requestId,
							clientInstanceId,
							task: 'Read the current fixture title and finish without modifying the page.',
							config: {
								baseURL: location.origin + '/llm/v1',
								model: 'bridge-smoke-model',
								includeInitialTab: true,
								maxRetries: 0,
								maxSteps: 2,
								stepDelay: 0,
								onStatusChange(status) {
									statuses.push(status)
								},
							},
						})
						return { success: result?.success === true }
					},
					taskStatus() {
						return session.taskStatus(requestId)
					},
					evidence() {
						return {
							executeApiCallCount,
							statuses: [...statuses],
							ackObserved: responses.some(
								(response) => response.action === 'ack' && response.requestId === requestId
							),
							marker,
							navigationEntryCount: performance.getEntriesByType('navigation').length,
						}
					},
				}
			})()
		</script>
	</body>
</html>`

export function parseSmokeArgs(argv, cwd = process.cwd()) {
	const values = new Map()
	const supported = new Set(['base-url', 'extension-path', 'report-path'])

	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index]
		if (!argument.startsWith('--')) throw new Error(`Unknown argument: ${argument}`)
		const separator = argument.indexOf('=')
		const key = argument.slice(2, separator === -1 ? undefined : separator)
		if (!supported.has(key)) throw new Error(`Unknown argument: --${key}`)
		const value = separator === -1 ? argv[++index] : argument.slice(separator + 1)
		if (!value || value.startsWith('--')) throw new Error(`--${key} is required`)
		values.set(key, value)
	}

	for (const key of supported) {
		if (!values.get(key)) throw new Error(`--${key} is required`)
	}
	if (values.get('base-url') !== EXPECTED_BASE_URL) {
		throw new Error(`--base-url must be exactly ${EXPECTED_BASE_URL}`)
	}

	return {
		baseUrl: EXPECTED_BASE_URL,
		extensionPath: path.resolve(cwd, values.get('extension-path')),
		reportPath: path.resolve(cwd, values.get('report-path')),
	}
}

export function validateExtensionManifest(manifest) {
	if (manifest?.version !== EXPECTED_EXTENSION_VERSION) {
		throw new Error(`Extension manifest version must be ${EXPECTED_EXTENSION_VERSION}`)
	}
	if (typeof manifest?.key !== 'string' || manifest.key.length === 0) {
		throw new Error('Extension manifest must contain a deterministic key')
	}
	const matches = manifest?.externally_connectable?.matches
	if (!Array.isArray(matches)) throw new Error('Extension manifest is missing official origins')
	for (const requiredMatch of REQUIRED_EXTERNAL_MATCHES) {
		if (!matches.includes(requiredMatch)) {
			throw new Error(`Extension manifest is missing official origin ${requiredMatch}`)
		}
	}
}

export function assertSmokeEvidence(evidence) {
	assertEvidence(evidence.extensionId?.length === 32, 'extensionId')
	assertEvidence(evidence.manifestVersion === EXPECTED_EXTENSION_VERSION, 'manifestVersion')
	assertEvidence(evidence.protocolVersion === EXPECTED_PROTOCOL_VERSION, 'protocolVersion')
	assertEvidence(
		REQUIRED_CAPABILITIES.every((capability) => evidence.capabilities?.includes(capability)),
		'capabilities'
	)
	assertEvidence(
		Number.isFinite(evidence.helloLatencyMs) && evidence.helloLatencyMs >= 0,
		'helloLatencyMs'
	)
	assertEvidence(evidence.ackObserved === true, 'ackObserved')
	assertEvidence(evidence.terminalState === 'completed', 'terminalState')
	assertEvidence(evidence.taskStatusBeforeReload === 'completed', 'taskStatusBeforeReload')
	assertEvidence(
		['unknown', 'interrupted', 'completed'].includes(evidence.taskStatusAfterReload),
		'taskStatusAfterReload'
	)
	assertEvidence(evidence.pingBeforeReload === true, 'pingBeforeReload')
	assertEvidence(evidence.pingAfterReload === true, 'pingAfterReload')
	assertEvidence(evidence.bridgeSessionChanged === true, 'bridgeSessionChanged')
	assertEvidence(evidence.pageReloaded === false, 'pageReloaded')
	assertEvidence(evidence.executeApiCallCount === 1, 'executeApiCallCount')
	assertEvidence(evidence.llmApiCallCount === 1, 'llmApiCallCount')
	assertEvidence(evidence.consoleErrorCount === 0, 'consoleErrorCount')
	assertEvidence(evidence.pageErrorCount === 0, 'pageErrorCount')
	assertEvidence(/^[a-f0-9]{64}$/.test(evidence.zipSha256 || ''), 'zipSha256')
}

export function buildArtifactReport(evidence, reportPath) {
	return {
		generatedAt: new Date().toISOString(),
		extensionId: evidence.extensionId,
		manifestVersion: evidence.manifestVersion,
		protocolVersion: evidence.protocolVersion,
		capabilities: [...evidence.capabilities],
		helloLatencyMs: evidence.helloLatencyMs,
		ackObserved: evidence.ackObserved,
		terminalState: evidence.terminalState,
		taskStatusBeforeReload: evidence.taskStatusBeforeReload,
		taskStatusAfterReload: evidence.taskStatusAfterReload,
		pingBeforeReload: evidence.pingBeforeReload,
		pingAfterReload: evidence.pingAfterReload,
		bridgeSessionChanged: evidence.bridgeSessionChanged,
		pageReloaded: evidence.pageReloaded,
		executeApiCallCount: evidence.executeApiCallCount,
		llmApiCallCount: evidence.llmApiCallCount,
		consoleErrorCount: evidence.consoleErrorCount,
		pageErrorCount: evidence.pageErrorCount,
		zipPath: evidence.zipPath,
		zipSha256: evidence.zipSha256,
		artifactReportPath: reportPath,
	}
}

export async function runSmokeCli(argv, dependencies = {}) {
	const runSmoke = dependencies.runSmoke || runRealSmoke
	const writeReport = dependencies.writeReport || writeArtifactReport
	try {
		const options = parseSmokeArgs(argv, dependencies.cwd)
		const evidence = await runSmoke(options)
		assertSmokeEvidence(evidence)
		const report = buildArtifactReport(evidence, options.reportPath)
		await writeReport(options.reportPath, report)
		dependencies.log?.(JSON.stringify(report, null, 2))
		return { exitCode: 0, report }
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		dependencies.error?.(message)
		return { exitCode: 1, error: message }
	}
}

async function runRealSmoke(options) {
	const manifestPath = path.join(options.extensionPath, 'manifest.json')
	const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
	validateExtensionManifest(manifest)
	const chromium = resolvePlaywrightChromium()
	const fixture = createFixtureServer()
	const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'page-agent-aigc-bridge-smoke-'))
	let context
	let extensionRuntime

	try {
		await listenOnExactFixtureOrigin(fixture.server)
		const channel = process.env.PLAYWRIGHT_CHANNEL || undefined
		context = await chromium.launchPersistentContext(userDataDir, {
			...(channel ? { channel } : {}),
			headless: false,
			ignoreDefaultArgs: ['--disable-extensions'],
			args: [
				'--no-first-run',
				'--no-default-browser-check',
				'--hide-crash-restore-bubble',
				'--enable-unsafe-extension-debugging',
			],
		})

		const extensionId = await loadUnpackedExtension(context, options.extensionPath)
		let worker = await waitForExtensionWorker(context).catch(() => null)
		const expectedExtensionId = extensionIdFromManifest(options.extensionPath)
		if (extensionId !== expectedExtensionId) {
			throw new Error('Loaded extension ID does not match the deterministic manifest ID')
		}
		extensionRuntime = await openExtensionControlPage(context, extensionId)
		worker = await waitForExtensionWorker(context)

		const consoleErrors = []
		const pageErrors = []
		const page = await context.newPage()
		page.on('console', (message) => {
			if (message.type() === 'error') consoleErrors.push(true)
		})
		page.on('pageerror', () => pageErrors.push(true))
		await page.goto(`${options.baseUrl}/`, { waitUntil: 'domcontentloaded' })
		if (new URL(page.url()).origin !== EXPECTED_BASE_URL) {
			throw new Error(`Platform page did not load from ${EXPECTED_BASE_URL}`)
		}

		const initialPageState = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.evidence())
		const helloStartedAt = Date.now()
		const hello = await retry(
			() => sendExternalHello(page, extensionId),
			5_000,
			'Initial external hello failed'
		)
		const helloLatencyMs = Date.now() - helloStartedAt
		assertHello(hello)
		const factoryMetadata = await page.evaluate((helloResponse) => {
			return window.__AIGC_BRIDGE_SMOKE__.bind(helloResponse)
		}, hello)
		const pingBefore = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.ping())
		const execution = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.executeReadOnly())
		const statusBefore = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.taskStatus())
		const preReloadEvidence = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.evidence())

		await reloadUnpackedExtension(context, extensionId, options.extensionPath)
		await delay(500)
		await extensionRuntime.close().catch(() => {})
		extensionRuntime = await retry(
			() => openExtensionControlPage(context, extensionId),
			10_000,
			'Extension runtime did not restart after reload'
		)
		worker = await waitForExtensionWorker(context)
		const recoveredHello = await retry(
			() => sendExternalHello(page, extensionId),
			15_000,
			'Recovery external hello failed'
		)
		assertHello(recoveredHello)
		await page.evaluate((helloResponse) => {
			window.__AIGC_BRIDGE_SMOKE__.bind(helloResponse)
		}, recoveredHello)
		const pingAfter = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.ping())
		const statusAfter = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.taskStatus())
		const postReloadEvidence = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.evidence())
		if (extensionIdFromWorker(worker) !== extensionId) {
			throw new Error('Extension ID changed after reload')
		}

		const zip = await findVersionedZip(options.extensionPath)
		return {
			extensionId,
			manifestVersion: manifest.version,
			protocolVersion: factoryMetadata.protocolVersion,
			capabilities: factoryMetadata.capabilities,
			helloLatencyMs,
			ackObserved: preReloadEvidence.ackObserved,
			terminalState:
				execution.success && preReloadEvidence.statuses.at(-1) === 'completed'
					? 'completed'
					: preReloadEvidence.statuses.at(-1),
			taskStatusBeforeReload: statusBefore.state,
			taskStatusAfterReload: statusAfter.state,
			pingBeforeReload: pingBefore.bridgeSessionId === hello.bridgeSessionId,
			pingAfterReload: pingAfter.bridgeSessionId === recoveredHello.bridgeSessionId,
			bridgeSessionChanged: hello.bridgeSessionId !== recoveredHello.bridgeSessionId,
			pageReloaded:
				postReloadEvidence.marker !== initialPageState.marker ||
				postReloadEvidence.navigationEntryCount !== initialPageState.navigationEntryCount,
			executeApiCallCount: postReloadEvidence.executeApiCallCount,
			llmApiCallCount: fixture.getLlmApiCallCount(),
			consoleErrorCount: consoleErrors.length,
			pageErrorCount: pageErrors.length,
			zipPath: path.relative(repoRoot, zip.path),
			zipSha256: zip.sha256,
		}
	} finally {
		await extensionRuntime?.close().catch(() => {})
		await context?.close().catch(() => {})
		await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
		await closeServer(fixture.server)
	}
}

function createFixtureServer() {
	let llmApiCallCount = 0
	const server = http.createServer((request, response) => {
		const url = new URL(request.url || '/', EXPECTED_BASE_URL)
		if (request.method === 'GET' && url.pathname === '/') {
			response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
			response.end(fixtureHtml)
			return
		}
		if (request.method === 'GET' && url.pathname === '/favicon.ico') {
			response.writeHead(204)
			response.end()
			return
		}
		if (request.method === 'POST' && url.pathname === '/llm/v1/chat/completions') {
			llmApiCallCount += 1
			request.resume()
			request.on('end', () => {
				response.writeHead(200, { 'content-type': 'application/json' })
				response.end(
					JSON.stringify({
						choices: [
							{
								finish_reason: 'tool_calls',
								message: {
									tool_calls: [
										{
											id: 'bridge_smoke_done',
											type: 'function',
											function: {
												name: 'AgentOutput',
												arguments: JSON.stringify({
													evaluation_previous_goal: 'The fixture was observed.',
													next_goal: 'Finish without changing page state.',
													action: {
														done: { text: 'Read-only smoke completed.', success: true },
													},
												}),
											},
										},
									],
								},
							},
						],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					})
				)
			})
			return
		}
		response.writeHead(404)
		response.end('Not found')
	})
	return { server, getLlmApiCallCount: () => llmApiCallCount }
}

function listenOnExactFixtureOrigin(server) {
	return new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(4800, 'localhost', () => {
			server.off('error', reject)
			resolve()
		})
	})
}

function closeServer(server) {
	if (!server.listening) return Promise.resolve()
	return new Promise((resolve) => server.close(resolve))
}

async function sendExternalHello(page, extensionId) {
	return page.evaluate(
		(extensionRuntimeId) => window.__AIGC_BRIDGE_SMOKE__.externalHello(extensionRuntimeId),
		extensionId
	)
}

function assertHello(hello) {
	if (hello?.ok !== true) throw new Error('External handshake or bridge injection failed')
	if (hello.protocolVersion !== EXPECTED_PROTOCOL_VERSION) {
		throw new Error('External handshake returned an incompatible protocol')
	}
	if (hello.extensionVersion !== EXPECTED_EXTENSION_VERSION) {
		throw new Error('External handshake returned an unexpected extension version')
	}
	for (const capability of REQUIRED_CAPABILITIES) {
		if (!hello.capabilities?.includes(capability)) {
			throw new Error(`External handshake is missing capability ${capability}`)
		}
	}
}

async function findVersionedZip(extensionPath) {
	const outputDirectory = path.dirname(extensionPath)
	const candidates = (await readdir(outputDirectory))
		.filter((name) => name.endsWith('.zip') && name.includes(EXPECTED_EXTENSION_VERSION))
		.sort()
	if (candidates.length === 0) {
		throw new Error(`No ${EXPECTED_EXTENSION_VERSION} extension zip found in ${outputDirectory}`)
	}
	const zipPath = path.join(outputDirectory, candidates[0])
	const sha256 = crypto.createHash('sha256').update(readFileSync(zipPath)).digest('hex')
	return { path: zipPath, sha256 }
}

async function writeArtifactReport(reportPath, report) {
	await mkdir(path.dirname(reportPath), { recursive: true })
	await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

function assertEvidence(condition, field) {
	if (!condition) throw new Error(`Smoke evidence failed: ${field}`)
}

function delay(milliseconds) {
	return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function reloadUnpackedExtension(context, extensionId, extensionPath) {
	await withBrowserCdpSession(context, async (cdp) => {
		await cdp.send('Extensions.uninstall', { id: extensionId })
		const loaded = await cdp.send('Extensions.loadUnpacked', { path: extensionPath })
		if (loaded?.id !== extensionId) {
			throw new Error(`Reloaded extension ID changed from ${extensionId} to ${loaded?.id}`)
		}
	})
}

async function loadUnpackedExtension(context, extensionPath) {
	return withBrowserCdpSession(context, async (cdp) => {
		const loaded = await cdp.send('Extensions.loadUnpacked', { path: extensionPath })
		if (typeof loaded?.id !== 'string' || loaded.id.length === 0) {
			throw new Error('Chromium did not return an unpacked extension ID')
		}
		return loaded.id
	})
}

async function withBrowserCdpSession(context, action) {
	const browser = context.browser()
	if (!browser) throw new Error('Persistent Chromium context has no browser handle')
	const cdp = await browser.newBrowserCDPSession()
	try {
		return await action(cdp)
	} finally {
		await cdp.detach().catch(() => {})
	}
}

async function retry(action, timeoutMs, label = 'Operation failed') {
	const deadline = Date.now() + timeoutMs
	let lastError
	while (Date.now() < deadline) {
		try {
			return await action()
		} catch (error) {
			lastError = error
			await delay(200)
		}
	}
	const detail = lastError instanceof Error ? lastError.message : String(lastError || 'timeout')
	throw new Error(`${label}: ${detail}`)
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
if (import.meta.url === invokedPath) {
	const result = await runSmokeCli(process.argv.slice(2), {
		log: console.log,
		error: console.error,
	})
	process.exitCode = result.exitCode
}
