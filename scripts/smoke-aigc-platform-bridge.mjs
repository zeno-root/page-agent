import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import {
	extensionIdFromManifest,
	extensionIdFromWorker,
	openExtensionControlPage,
	resolvePlaywrightChromium,
	waitForExtensionWorker,
} from './smoke-extension.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const EXPECTED_EXTENSION_VERSION = '1.8.1'
const EXPECTED_PROTOCOL_VERSION = 2
const REQUIRED_CAPABILITIES = ['execute', 'stop', 'taskStatus']
const EXPECTED_ZIP_NAME = 'indofun-aigc-assistant-1.8.1-chrome.zip'
const ARTIFACT_KIND = 'aigc-platform-bridge-smoke'
const DEFAULT_REPORT_PATH = 'artifacts/aigc-platform-bridge-smoke.json'
const CONTENT_HEARTBEAT_WAIT_MS = 12_000
const execFileAsync = promisify(execFile)
const REQUIRED_EXTERNAL_MATCHES = Object.freeze(
	[
		'http://localhost:4800/*',
		'http://127.0.0.1:4800/*',
		'https://dev.indofun.ai/*',
		'https://beta.indofun.ai/*',
		'https://indofun.ai/*',
		'https://www.indofun.ai/*',
	].sort()
)
const SUPPORTED_BASE_URLS = new Set(
	REQUIRED_EXTERNAL_MATCHES.map((match) => new URL(match.slice(0, -2)).origin)
)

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
	let parsedBaseUrl
	try {
		parsedBaseUrl = new URL(values.get('base-url'))
	} catch {
		throw new Error('--base-url must be an exact trusted platform origin')
	}
	if (
		!SUPPORTED_BASE_URLS.has(parsedBaseUrl.origin) ||
		parsedBaseUrl.pathname !== '/' ||
		parsedBaseUrl.search ||
		parsedBaseUrl.hash
	) {
		throw new Error('--base-url must be an exact trusted platform origin')
	}

	return {
		baseUrl: parsedBaseUrl.origin,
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
	const uniqueMatches = [...new Set(matches)].sort()
	if (
		uniqueMatches.length !== matches.length ||
		JSON.stringify(uniqueMatches) !== JSON.stringify(REQUIRED_EXTERNAL_MATCHES)
	) {
		throw new Error(
			`Extension manifest must contain exactly the six official origins: ${REQUIRED_EXTERNAL_MATCHES.join(', ')}`
		)
	}
}

export function assertAigcPlatformMarkers(markers) {
	if (
		typeof markers?.title !== 'string' ||
		!markers.title.includes('Indofun AIGC Studio') ||
		markers.hasLoginPage !== true ||
		markers.hasAppPage !== true
	) {
		throw new Error('Smoke target is not a real Indofun AIGC platform page')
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
		['completed', 'interrupted', 'unknown'].includes(evidence.taskStatusAfterReload),
		'taskStatusAfterReload'
	)
	assertEvidence(evidence.pingBeforeReload === true, 'pingBeforeReload')
	assertEvidence(evidence.pingAfterReload === true, 'pingAfterReload')
	assertEvidence(evidence.heartbeatObserved === true, 'heartbeatObserved')
	assertEvidence(evidence.bridgeSessionChanged === true, 'bridgeSessionChanged')
	assertEvidence(evidence.backgroundRoundTripAfterReload === true, 'backgroundRoundTripAfterReload')
	assertEvidence(evidence.pageReloaded === false, 'pageReloaded')
	assertEvidence(evidence.executeApiCallCount === 1, 'executeApiCallCount')
	assertEvidence(evidence.llmApiCallCount === 1, 'llmApiCallCount')
	assertEvidence(evidence.consoleErrorCount === 0, 'consoleErrorCount')
	assertEvidence(evidence.pageErrorCount === 0, 'pageErrorCount')
	assertEvidence(evidence.networkFailureCount === 0, 'networkFailureCount')
	assertEvidence(/^[a-f0-9]{64}$/.test(evidence.zipSha256 || ''), 'zipSha256')
	assertEvidence(/^[a-f0-9]{64}$/.test(evidence.loadedContentSha256 || ''), 'loadedContentSha256')
	assertEvidence(evidence.zipContentSha256 === evidence.loadedContentSha256, 'loadedContentSha256')
}

export function buildArtifactReport(evidence, reportPath, run) {
	return {
		artifactKind: ARTIFACT_KIND,
		runId: run.runId,
		completedAt: run.completedAt,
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
		heartbeatObserved: evidence.heartbeatObserved,
		bridgeSessionChanged: evidence.bridgeSessionChanged,
		backgroundRoundTripAfterReload: evidence.backgroundRoundTripAfterReload,
		pageReloaded: evidence.pageReloaded,
		executeApiCallCount: evidence.executeApiCallCount,
		llmApiCallCount: evidence.llmApiCallCount,
		consoleErrorCount: evidence.consoleErrorCount,
		pageErrorCount: evidence.pageErrorCount,
		networkFailureCount: evidence.networkFailureCount,
		zipPath: evidence.zipPath,
		zipSha256: evidence.zipSha256,
		zipContentSha256: evidence.zipContentSha256,
		loadedContentSha256: evidence.loadedContentSha256,
		artifactReportPath: reportPath,
	}
}

export async function runSmokeCli(argv, dependencies = {}) {
	const runSmoke = dependencies.runSmoke || runRealSmoke
	const writeReport = dependencies.writeReport || writeArtifactReport
	try {
		const cwd = dependencies.cwd || process.cwd()
		const preScannedReportPath = preScanReportPath(argv, cwd)
		if (preScannedReportPath) {
			await invalidateOwnedReport(preScannedReportPath, cwd)
		}
		const options = parseSmokeArgs(argv, cwd)
		await invalidateOwnedReport(options.reportPath, cwd)
		await assertReportTargetAvailable(options.reportPath)
		const runId = (dependencies.randomUUID || crypto.randomUUID)()
		const evidence = await runSmoke(options)
		assertSmokeEvidence(evidence)
		const completedAt = (dependencies.now || (() => new Date()))().toISOString()
		const report = buildArtifactReport(evidence, options.reportPath, { runId, completedAt })
		await writeReport(options.reportPath, report, runId)
		dependencies.log?.(JSON.stringify(report, null, 2))
		return { exitCode: 0, report }
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		dependencies.error?.(message)
		return { exitCode: 1, error: message }
	}
}

function preScanReportPath(argv, cwd) {
	let reportPath
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index]
		if (argument === '--report-path') {
			const value = argv[index + 1]
			if (!value || value.startsWith('--')) return null
			reportPath = value
			index += 1
			continue
		}
		if (argument.startsWith('--report-path=')) {
			const value = argument.slice('--report-path='.length)
			if (!value) return null
			reportPath = value
		}
	}
	return reportPath ? path.resolve(cwd, reportPath) : null
}

async function invalidateOwnedReport(reportPath, cwd) {
	const state = await inspectReportTarget(reportPath, cwd)
	if (state === 'canonical' || state === 'owned') {
		await rm(reportPath, { force: true })
	}
}

async function assertReportTargetAvailable(reportPath) {
	try {
		await readFile(reportPath)
	} catch (error) {
		if (error?.code === 'ENOENT') return
		throw error
	}
	throw new Error('Refusing to overwrite a non-smoke report target')
}

async function inspectReportTarget(reportPath, cwd) {
	const canonicalPath = path.resolve(cwd, DEFAULT_REPORT_PATH)
	if (reportPath === canonicalPath) {
		try {
			await readFile(reportPath)
			return 'canonical'
		} catch (error) {
			if (error?.code === 'ENOENT') return 'missing'
			throw error
		}
	}

	let value
	try {
		value = JSON.parse(await readFile(reportPath, 'utf8'))
	} catch (error) {
		if (error?.code === 'ENOENT') return 'missing'
		return 'foreign'
	}
	if (
		value?.artifactKind === ARTIFACT_KIND &&
		typeof value.runId === 'string' &&
		typeof value.completedAt === 'string' &&
		path.resolve(value.artifactReportPath || '') === reportPath
	) {
		return 'owned'
	}
	return 'foreign'
}

async function runRealSmoke(options) {
	const manifestPath = path.join(options.extensionPath, 'manifest.json')
	const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
	validateExtensionManifest(manifest)
	const chromium = resolvePlaywrightChromium()
	const llmStub = createLlmStubServer()
	const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'page-agent-aigc-bridge-smoke-'))
	let context
	let extensionRuntime

	try {
		const llmBaseUrl = await listenOnRandomLocalPort(llmStub.server)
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
		const networkFailures = []
		const page = await context.newPage()
		page.on('console', (message) => {
			if (message.type() === 'error') consoleErrors.push(true)
		})
		page.on('pageerror', () => pageErrors.push(true))
		page.on('requestfailed', () => networkFailures.push(true))
		await page.goto(`${options.baseUrl}/`, { waitUntil: 'domcontentloaded' })
		if (new URL(page.url()).origin !== options.baseUrl) {
			throw new Error(`Platform page did not remain on ${options.baseUrl}`)
		}
		const markers = await page.evaluate(() => ({
			title: document.title,
			hasLoginPage: Boolean(document.querySelector('#page-login')),
			hasAppPage: Boolean(document.querySelector('#page-app')),
		}))
		assertAigcPlatformMarkers(markers)
		await installSmokeObserver(page, llmBaseUrl)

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

		let recoveredHello
		let pingAfter
		let statusAfter
		let freshStatusAfter
		let postReloadEvidence
		try {
			const previousWorker = worker
			await reloadUnpackedExtension(context, extensionId, options.extensionPath)
			await delay(1_000)
			await extensionRuntime.close().catch(() => {})
			extensionRuntime = await retry(
				() => openExtensionControlPage(context, extensionId),
				10_000,
				'Extension runtime did not restart after reload'
			)
			worker = await retry(
				async () => {
					const replacement = context
						.serviceWorkers()
						.find(
							(candidate) =>
								candidate !== previousWorker &&
								candidate.url().startsWith(`chrome-extension://${extensionId}/`)
						)
					if (!replacement) throw new Error('Replacement extension service worker not ready')
					return replacement
				},
				10_000,
				'Extension background did not restart'
			)
			recoveredHello = await retry(
				() => sendExternalHello(page, extensionId),
				15_000,
				'Recovery external hello failed'
			)
			assertHello(recoveredHello)
			await page.evaluate((helloResponse) => {
				window.__AIGC_BRIDGE_SMOKE__.bind(helloResponse)
			}, recoveredHello)
			pingAfter = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.ping())
			statusAfter = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.taskStatus())
			freshStatusAfter = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.freshTaskStatus())
			postReloadEvidence = await page.evaluate(() => window.__AIGC_BRIDGE_SMOKE__.evidence())
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			throw new Error(
				`Reload recovery failed after execute responses [${preReloadEvidence.responseActions.join(',')}]: ${message}`
			)
		}
		if (extensionIdFromWorker(worker) !== extensionId) {
			throw new Error('Extension ID changed after reload')
		}

		const zip = await verifyVersionedZip(options.extensionPath)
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
			heartbeatObserved: preReloadEvidence.heartbeatObserved,
			bridgeSessionChanged: hello.bridgeSessionId !== recoveredHello.bridgeSessionId,
			backgroundRoundTripAfterReload: freshStatusAfter.state === 'unknown',
			pageReloaded:
				postReloadEvidence.marker !== initialPageState.marker ||
				postReloadEvidence.navigationEntryCount !== initialPageState.navigationEntryCount,
			executeApiCallCount: postReloadEvidence.executeApiCallCount,
			llmApiCallCount: llmStub.getLlmApiCallCount(),
			consoleErrorCount: consoleErrors.length,
			pageErrorCount: pageErrors.length,
			networkFailureCount: networkFailures.length,
			zipPath: path.relative(repoRoot, zip.path),
			zipSha256: zip.zipSha256,
			zipContentSha256: zip.zipContentSha256,
			loadedContentSha256: zip.loadedContentSha256,
		}
	} finally {
		await extensionRuntime?.close().catch(() => {})
		await context?.close().catch(() => {})
		await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
		await closeServer(llmStub.server)
	}
}

function createLlmStubServer() {
	let llmApiCallCount = 0
	const server = http.createServer((request, response) => {
		const url = new URL(request.url || '/', 'http://127.0.0.1')
		if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
			llmApiCallCount += 1
			request.resume()
			request.on('end', () => {
				setTimeout(() => {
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
														evaluation_previous_goal: 'The AIGC page was observed.',
														next_goal: 'Finish without changing page state.',
														action: {
															done: { text: 'Read-only verification completed.', success: true },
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
				}, CONTENT_HEARTBEAT_WAIT_MS)
			})
			return
		}
		response.writeHead(404)
		response.end('Not found')
	})
	return { server, getLlmApiCallCount: () => llmApiCallCount }
}

function listenOnRandomLocalPort(server) {
	return new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject)
			resolve(`http://127.0.0.1:${server.address().port}/v1`)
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

async function installSmokeObserver(page, llmBaseUrl) {
	await page.evaluate((stubBaseUrl) => {
		const clientInstanceId = `aigc-smoke-${crypto.randomUUID()}`
		const requestId = `task-${crypto.randomUUID()}`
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

		window.__AIGC_BRIDGE_SMOKE__ = {
			externalHello(extensionId) {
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
			},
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
					task: 'Read the current AIGC page title and finish without changing page state.',
					config: {
						baseURL: stubBaseUrl,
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
			freshTaskStatus() {
				return session.taskStatus(`fresh-${crypto.randomUUID()}`)
			},
			evidence() {
				return {
					executeApiCallCount,
					statuses: [...statuses],
					ackObserved: responses.some(
						(response) => response.action === 'ack' && response.requestId === requestId
					),
					heartbeatObserved: responses.some(
						(response) => response.action === 'heartbeat' && response.requestId === requestId
					),
					marker,
					navigationEntryCount: performance.getEntriesByType('navigation').length,
					responseActions: responses
						.filter((response) => response.requestId === requestId)
						.map((response) => response.action),
				}
			},
		}
	}, llmBaseUrl)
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

export async function verifyVersionedZip(extensionPath, dependencies = {}) {
	const outputDirectory = path.dirname(extensionPath)
	const zipPath = path.join(outputDirectory, EXPECTED_ZIP_NAME)
	let zipBytes
	try {
		zipBytes = await readFile(zipPath)
	} catch (error) {
		if (error?.code === 'ENOENT') {
			throw new Error(`Missing exact extension zip ${EXPECTED_ZIP_NAME}`)
		}
		throw error
	}
	const extractedDirectory = await mkdtemp(path.join(os.tmpdir(), 'page-agent-zip-content-'))
	try {
		await (dependencies.extractZip || extractZip)(zipPath, extractedDirectory)
		const [zipContentSha256, loadedContentSha256] = await Promise.all([
			hashDirectoryContents(extractedDirectory),
			hashDirectoryContents(extensionPath),
		])
		if (zipContentSha256 !== loadedContentSha256) {
			throw new Error('Extension zip content hash does not match loaded unpacked build')
		}
		return {
			path: zipPath,
			zipSha256: crypto.createHash('sha256').update(zipBytes).digest('hex'),
			zipContentSha256,
			loadedContentSha256,
		}
	} finally {
		await rm(extractedDirectory, { recursive: true, force: true })
	}
}

async function extractZip(zipPath, destination) {
	await execFileAsync('unzip', ['-q', zipPath, '-d', destination])
}

async function hashDirectoryContents(root) {
	const files = await collectFiles(root)
	const hash = crypto.createHash('sha256')
	for (const relativePath of files) {
		hash.update(relativePath)
		hash.update('\0')
		hash.update(await readFile(path.join(root, relativePath)))
		hash.update('\0')
	}
	return hash.digest('hex')
}

async function collectFiles(root, relativeDirectory = '') {
	const directory = path.join(root, relativeDirectory)
	const entries = await readdir(directory, { withFileTypes: true })
	const files = []
	for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
		const relativePath = path.posix.join(relativeDirectory, entry.name)
		if (entry.isDirectory()) files.push(...(await collectFiles(root, relativePath)))
		else if (entry.isFile()) files.push(relativePath)
		else throw new Error(`Unsupported archive entry type: ${relativePath}`)
	}
	return files
}

async function writeArtifactReport(reportPath, report, runId) {
	await mkdir(path.dirname(reportPath), { recursive: true })
	const temporaryPath = `${reportPath}.${runId}.tmp`
	try {
		await writeFile(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, {
			encoding: 'utf8',
			flag: 'wx',
		})
		await rename(temporaryPath, reportPath)
	} catch (error) {
		await rm(temporaryPath, { force: true }).catch(() => {})
		throw error
	}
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
		await delay(1_000)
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
