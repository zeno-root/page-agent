import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
	assertAigcPlatformMarkers,
	assertSmokeEvidence,
	buildArtifactReport,
	parseSmokeArgs,
	runSmokeCli,
	validateExtensionManifest,
	verifyVersionedZip,
} from './smoke-aigc-platform-bridge.mjs'

const validArgs = [
	'--base-url=http://localhost:4800',
	'--extension-path=packages/extension/.output/chrome-mv3',
	'--report-path=artifacts/aigc-platform-bridge-smoke.json',
]

function validEvidence() {
	return {
		extensionId: 'abcdefghijklmnopabcdefghijklmnop',
		manifestVersion: '1.8.1',
		protocolVersion: 2,
		capabilities: ['execute', 'stop', 'taskStatus', 'appearance'],
		helloLatencyMs: 12,
		ackObserved: true,
		terminalState: 'completed',
		taskStatusBeforeReload: 'completed',
		taskStatusAfterReload: 'unknown',
		pingBeforeReload: true,
		pingAfterReload: true,
		heartbeatObserved: true,
		bridgeSessionChanged: true,
		backgroundRoundTripAfterReload: true,
		pageReloaded: false,
		executeApiCallCount: 1,
		llmApiCallCount: 1,
		consoleErrorCount: 0,
		pageErrorCount: 0,
		networkFailureCount: 0,
		zipPath: 'packages/extension/.output/indofun-aigc-assistant-1.8.1-chrome.zip',
		zipSha256: 'a'.repeat(64),
		zipContentSha256: 'b'.repeat(64),
		loadedContentSha256: 'b'.repeat(64),
	}
}

test('requires base URL, extension path, and report path', () => {
	for (let index = 0; index < validArgs.length; index += 1) {
		const args = validArgs.filter((_, candidate) => candidate !== index)
		assert.throws(() => parseSmokeArgs(args), /required/)
	}
})

test('accepts exactly the six trusted platform origins', () => {
	for (const baseUrl of [
		'http://localhost:4800',
		'http://127.0.0.1:4800/',
		'https://dev.indofun.ai/',
		'https://beta.indofun.ai',
		'https://indofun.ai/',
		'https://www.indofun.ai',
	]) {
		const parsed = parseSmokeArgs(
			validArgs.map((arg) => (arg.startsWith('--base-url=') ? `--base-url=${baseUrl}` : arg))
		)
		assert.equal(parsed.baseUrl, new URL(baseUrl).origin)
	}

	for (const baseUrl of [
		'http://localhost:4800/studio',
		'https://localhost:4800',
		'http://localhost:4801',
		'https://evil.example',
	]) {
		assert.throws(
			() =>
				parseSmokeArgs(
					validArgs.map((arg) => (arg.startsWith('--base-url=') ? `--base-url=${baseUrl}` : arg))
				),
			/exact trusted platform origin/
		)
	}

	const parsed = parseSmokeArgs(validArgs)
	assert.equal(parsed.baseUrl, 'http://localhost:4800')
	assert.equal(path.isAbsolute(parsed.extensionPath), true)
	assert.equal(path.isAbsolute(parsed.reportPath), true)
})

test('rejects unknown and empty CLI arguments', () => {
	assert.throws(() => parseSmokeArgs([...validArgs, '--unexpected=true']), /Unknown argument/)
	assert.throws(
		() =>
			parseSmokeArgs(
				validArgs.map((arg) => (arg.startsWith('--report-path=') ? '--report-path=' : arg))
			),
		/required/
	)
})

test('requires extension version 1.8.1, protocol 2 origins, and capabilities', () => {
	const manifest = {
		version: '1.8.1',
		key: 'deterministic-key',
		externally_connectable: {
			matches: [
				'http://localhost:4800/*',
				'http://127.0.0.1:4800/*',
				'https://dev.indofun.ai/*',
				'https://beta.indofun.ai/*',
				'https://indofun.ai/*',
				'https://www.indofun.ai/*',
			],
		},
	}
	assert.doesNotThrow(() => validateExtensionManifest(manifest))
	assert.throws(() => validateExtensionManifest({ ...manifest, version: '1.8.0' }), /1\.8\.1/)
	assert.throws(
		() =>
			validateExtensionManifest({
				...manifest,
				externally_connectable: {
					matches: manifest.externally_connectable.matches.filter(
						(match) => match !== 'http://127.0.0.1:4800/*'
					),
				},
			}),
		/127\.0\.0\.1/
	)
	assert.throws(
		() =>
			validateExtensionManifest({
				...manifest,
				externally_connectable: { matches: ['http://localhost:4800/*'] },
			}),
		/official origin/
	)
	assert.throws(
		() =>
			validateExtensionManifest({
				...manifest,
				externally_connectable: {
					matches: [...manifest.externally_connectable.matches, 'https://evil.example/*'],
				},
			}),
		/exactly the six official origins/
	)
})

test('requires real AIGC platform markers and rejects the old smoke fixture', () => {
	assert.doesNotThrow(() =>
		assertAigcPlatformMarkers({
			title: 'Indofun AIGC Studio · 一站式 AI 创作平台',
			hasLoginPage: true,
			hasAppPage: true,
		})
	)
	assert.throws(
		() =>
			assertAigcPlatformMarkers({
				title: 'AIGC Bridge Smoke Fixture',
				hasLoginPage: false,
				hasAppPage: false,
			}),
		/real Indofun AIGC platform page/
	)
})

test('fails evidence validation for handshake, ACK, heartbeat, task status, or recovery failures', () => {
	const failures = [
		['protocolVersion', 1],
		['manifestVersion', '1.8.0'],
		['capabilities', ['execute']],
		['helloLatencyMs', -1],
		['ackObserved', false],
		['terminalState', 'interrupted'],
		['taskStatusBeforeReload', 'unknown'],
		['taskStatusAfterReload', 'running'],
		['pingBeforeReload', false],
		['pingAfterReload', false],
		['heartbeatObserved', false],
		['bridgeSessionChanged', false],
		['backgroundRoundTripAfterReload', false],
		['pageReloaded', true],
		['executeApiCallCount', 2],
		['llmApiCallCount', 2],
		['consoleErrorCount', 1],
		['pageErrorCount', 1],
		['networkFailureCount', 1],
		['loadedContentSha256', 'c'.repeat(64)],
	]

	for (const [key, value] of failures) {
		assert.throws(() => assertSmokeEvidence({ ...validEvidence(), [key]: value }), String(key))
	}
})

test('requires an independently observed content heartbeat', () => {
	assert.throws(
		() => assertSmokeEvidence({ ...validEvidence(), heartbeatObserved: false }),
		/heartbeatObserved/
	)
})

test('requires a fresh unknown task status round-trip after reload', () => {
	assert.throws(
		() => assertSmokeEvidence({ ...validEvidence(), backgroundRoundTripAfterReload: false }),
		/backgroundRoundTripAfterReload/
	)
})

test('accepts real terminal or unknown original-task state after full reload without replay', () => {
	for (const state of ['completed', 'interrupted', 'unknown']) {
		assert.doesNotThrow(() =>
			assertSmokeEvidence({ ...validEvidence(), taskStatusAfterReload: state })
		)
	}
})

test('returns a non-zero CLI result for every critical smoke failure', async () => {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'bridge-cli-failure-test-'))
	const criticalFailures = [
		['handshake', new Error('handshake failed')],
		['injection', new Error('injection failed')],
		['ACK', { ...validEvidence(), ackObserved: false }],
		['heartbeat', { ...validEvidence(), pingBeforeReload: false }],
		['task-status', { ...validEvidence(), taskStatusBeforeReload: 'unknown' }],
	]

	try {
		const args = validArgs.map((arg) =>
			arg.startsWith('--report-path=')
				? `--report-path=${path.join(temporaryDirectory, 'report.json')}`
				: arg
		)
		for (const [label, failure] of criticalFailures) {
			const result = await runSmokeCli(args, {
				runSmoke: async () => {
					if (failure instanceof Error) throw failure
					return failure
				},
				writeReport: async () => assert.fail(`${label} must not write a passing report`),
			})
			assert.equal(result.exitCode, 1, label)
		}
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})

test('builds an allowlisted artifact report without tokens, prompts, tasks, or page content', async () => {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'bridge-report-test-'))
	try {
		const reportPath = path.join(temporaryDirectory, 'report.json')
		const report = buildArtifactReport(validEvidence(), reportPath, {
			runId: 'run-123',
			completedAt: '2026-07-13T15:00:00.000Z',
		})
		const serialized = JSON.stringify(report)

		assert.equal(report.artifactReportPath, reportPath)
		assert.equal(report.protocolVersion, 2)
		assert.equal(report.executeApiCallCount, 1)
		assert.equal(report.zipSha256, 'a'.repeat(64))
		assert.equal(report.loadedContentSha256, 'b'.repeat(64))
		assert.equal(report.artifactKind, 'aigc-platform-bridge-smoke')
		assert.equal(report.runId, 'run-123')
		assert.equal(report.completedAt, '2026-07-13T15:00:00.000Z')
		assert.doesNotMatch(serialized, /apiKey|authorization|token|prompt|pageContent|safe read-only/i)
		assert.equal(Object.hasOwn(report, 'task'), false)
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})

test('removes a stale canonical PASS report before base URL validation fails', async () => {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'bridge-stale-report-test-'))
	try {
		const reportPath = path.join(temporaryDirectory, 'artifacts/aigc-platform-bridge-smoke.json')
		await mkdir(path.dirname(reportPath), { recursive: true })
		await writeFile(reportPath, '{"status":"PASS"}\n')
		const args = validArgs.map((arg) =>
			arg.startsWith('--base-url=') ? '--base-url=https://evil.example' : arg
		)
		const result = await runSmokeCli(args, {
			cwd: temporaryDirectory,
			runSmoke: async () => assert.fail('parse failure must not launch smoke'),
		})
		assert.equal(result.exitCode, 1)
		await assert.rejects(readFile(reportPath, 'utf8'), /ENOENT/)
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})

test('removes an owned custom stale PASS report before unknown-argument validation fails', async () => {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'bridge-owned-report-test-'))
	try {
		const reportPath = path.join(temporaryDirectory, 'custom-report.json')
		await writeFile(
			reportPath,
			JSON.stringify({
				artifactKind: 'aigc-platform-bridge-smoke',
				runId: 'stale-run',
				completedAt: '2026-07-13T15:00:00.000Z',
				artifactReportPath: reportPath,
			})
		)
		const args = [
			...validArgs.map((arg) =>
				arg.startsWith('--report-path=') ? `--report-path=${reportPath}` : arg
			),
			'--unknown=true',
		]
		const result = await runSmokeCli(args, {
			runSmoke: async () => assert.fail('parse failure must not launch smoke'),
		})
		assert.equal(result.exitCode, 1)
		await assert.rejects(readFile(reportPath, 'utf8'), /ENOENT/)
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})

test('removes a stale canonical PASS report before missing extension-path validation fails', async () => {
	const temporaryDirectory = await mkdtemp(
		path.join(os.tmpdir(), 'bridge-missing-arg-report-test-')
	)
	try {
		const reportPath = path.join(temporaryDirectory, 'artifacts/aigc-platform-bridge-smoke.json')
		await mkdir(path.dirname(reportPath), { recursive: true })
		await writeFile(reportPath, '{"status":"PASS"}\n')
		const args = validArgs.filter((arg) => !arg.startsWith('--extension-path='))
		const result = await runSmokeCli(args, {
			cwd: temporaryDirectory,
			runSmoke: async () => assert.fail('parse failure must not launch smoke'),
		})
		assert.equal(result.exitCode, 1)
		await assert.rejects(readFile(reportPath, 'utf8'), /ENOENT/)
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})

test('never deletes a non-smoke file selected through a malicious duplicate report path', async () => {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'bridge-report-safety-test-'))
	try {
		const nonTargetPath = path.join(temporaryDirectory, 'important.json')
		await writeFile(nonTargetPath, '{"important":true}\n')
		const args = [...validArgs, `--report-path=${nonTargetPath}`, '--base-url=https://evil.example']
		const result = await runSmokeCli(args, {
			cwd: temporaryDirectory,
			runSmoke: async () => assert.fail('parse failure must not launch smoke'),
		})
		assert.equal(result.exitCode, 1)
		assert.equal(await readFile(nonTargetPath, 'utf8'), '{"important":true}\n')
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})

test('writes a successful report atomically with run identity', async () => {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'bridge-atomic-report-test-'))
	try {
		const reportPath = path.join(temporaryDirectory, 'report.json')
		const args = validArgs.map((arg) =>
			arg.startsWith('--report-path=') ? `--report-path=${reportPath}` : arg
		)
		const result = await runSmokeCli(args, {
			runSmoke: async () => validEvidence(),
			randomUUID: () => 'run-atomic',
			now: () => new Date('2026-07-13T15:01:00.000Z'),
		})
		assert.equal(result.exitCode, 0)
		const report = JSON.parse(await readFile(reportPath, 'utf8'))
		assert.equal(report.runId, 'run-atomic')
		assert.equal(report.completedAt, '2026-07-13T15:01:00.000Z')
		assert.deepEqual(await readdir(temporaryDirectory), ['report.json'])
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})

test('requires the exact versioned zip filename', async () => {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'bridge-exact-zip-test-'))
	try {
		const extensionPath = path.join(temporaryDirectory, 'chrome-mv3')
		await mkdir(extensionPath)
		await writeFile(path.join(temporaryDirectory, 'decoy-1.8.1.zip'), 'decoy')
		await assert.rejects(verifyVersionedZip(extensionPath), /exact extension zip/)
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})

test('rejects a zip whose extracted directory content differs from the loaded build', async () => {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'bridge-zip-hash-test-'))
	try {
		const extensionPath = path.join(temporaryDirectory, 'chrome-mv3')
		await mkdir(extensionPath)
		await writeFile(path.join(extensionPath, 'manifest.json'), 'loaded')
		await writeFile(
			path.join(temporaryDirectory, 'indofun-aigc-assistant-1.8.1-chrome.zip'),
			'archive'
		)
		await assert.rejects(
			verifyVersionedZip(extensionPath, {
				extractZip: async (_zipPath, destination) => {
					await cp(extensionPath, destination, { recursive: true })
					await writeFile(path.join(destination, 'manifest.json'), 'different')
				},
			}),
			/content hash does not match/
		)
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})
