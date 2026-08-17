import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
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
	const parsed = new URL(baseUrl)
	if (!['http://localhost:4800', 'http://127.0.0.1:4800'].includes(parsed.origin)) {
		throw new Error('Bridge fixture must use an approved loopback AIGC origin')
	}
	return { baseUrl: parsed.href, extensionPath }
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
	const server = http.createServer((_request, response) => {
		response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
		response.end('<!doctype html><title>AIGC bridge smoke</title><main>bridge smoke</main>')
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
		const page = await context.newPage()
		const consoleErrors = []
		page.on('console', (message) => {
			if (message.type() === 'error') consoleErrors.push(message.text())
		})
		await page.goto(options.baseUrl)
		const result = await page.evaluate(async ({ extensionId }) => {
			const hello = await new Promise((resolve, reject) => {
				chrome.runtime.sendMessage(extensionId, {
					type: 'PAGE_AGENT_PLATFORM_HELLO',
					protocolVersion: 2,
					clientInstanceId: 'bridge-smoke-client',
				}, (response) => {
					if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
					else resolve(response)
				})
			})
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
			const status = await session.taskStatus('bridge-smoke-request')
			session.dispose()
			return {
				hello,
				pong,
				status,
				factoryProtocolVersion: window.PAGE_AGENT_EXT_V2.protocolVersion,
				factoryCapabilities: window.PAGE_AGENT_EXT_V2.capabilities,
			}
		}, { extensionId })
		if (result.hello?.ok !== true || result.hello.protocolVersion !== 2 ||
			result.pong?.bridgeSessionId !== result.hello.bridgeSessionId ||
			result.status?.state !== 'unknown' || result.factoryProtocolVersion !== 2) {
			throw new Error(`Invalid bridge result: ${JSON.stringify(result)}`)
		}
		if (consoleErrors.length > 0) throw new Error(`Console errors: ${consoleErrors.join(' | ')}`)
		console.log(JSON.stringify({
			ok: true,
			extensionId,
			extensionVersion: result.hello.extensionVersion,
			protocolVersion: result.hello.protocolVersion,
			capabilities: result.factoryCapabilities,
			taskStatus: result.status.state,
			consoleErrors,
		}, null, 2))
	} finally {
		await context?.close().catch(() => {})
		await new Promise((resolve) => server.close(resolve))
		await rm(userDataDir, { recursive: true, force: true })
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main()
}
