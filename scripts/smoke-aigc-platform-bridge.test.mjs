import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
	assertSmokeEvidence,
	buildArtifactReport,
	parseSmokeArgs,
	runSmokeCli,
	validateExtensionManifest,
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
		bridgeSessionChanged: true,
		pageReloaded: false,
		executeApiCallCount: 1,
		llmApiCallCount: 1,
		consoleErrorCount: 0,
		pageErrorCount: 0,
		zipPath: 'packages/extension/.output/indofun-aigc-assistant-1.8.1-chrome.zip',
		zipSha256: 'a'.repeat(64),
	}
}

test('requires base URL, extension path, and report path', () => {
	for (let index = 0; index < validArgs.length; index += 1) {
		const args = validArgs.filter((_, candidate) => candidate !== index)
		assert.throws(() => parseSmokeArgs(args), /required/)
	}
})

test('accepts only the exact trusted localhost smoke origin', () => {
	for (const baseUrl of [
		'http://127.0.0.1:4800',
		'http://localhost:4800/studio',
		'https://localhost:4800',
		'http://localhost:4801',
		'https://indofun.ai',
	]) {
		assert.throws(
			() =>
				parseSmokeArgs(
					validArgs.map((arg) => (arg.startsWith('--base-url=') ? `--base-url=${baseUrl}` : arg))
				),
			/exactly http:\/\/localhost:4800/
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
		['pingBeforeReload', false],
		['pingAfterReload', false],
		['bridgeSessionChanged', false],
		['pageReloaded', true],
		['executeApiCallCount', 2],
		['llmApiCallCount', 2],
		['consoleErrorCount', 1],
		['pageErrorCount', 1],
	]

	for (const [key, value] of failures) {
		assert.throws(() => assertSmokeEvidence({ ...validEvidence(), [key]: value }), String(key))
	}
	for (const acceptedState of ['unknown', 'interrupted', 'completed']) {
		assert.doesNotThrow(() =>
			assertSmokeEvidence({ ...validEvidence(), taskStatusAfterReload: acceptedState })
		)
	}
})

test('returns a non-zero CLI result for every critical smoke failure', async () => {
	const criticalFailures = [
		['handshake', new Error('handshake failed')],
		['injection', new Error('injection failed')],
		['ACK', { ...validEvidence(), ackObserved: false }],
		['heartbeat', { ...validEvidence(), pingBeforeReload: false }],
		['task-status', { ...validEvidence(), taskStatusBeforeReload: 'unknown' }],
	]

	for (const [label, failure] of criticalFailures) {
		const result = await runSmokeCli(validArgs, {
			runSmoke: async () => {
				if (failure instanceof Error) throw failure
				return failure
			},
			writeReport: async () => assert.fail(`${label} must not write a passing report`),
		})
		assert.equal(result.exitCode, 1, label)
	}
})

test('builds an allowlisted artifact report without tokens, prompts, tasks, or page content', async () => {
	const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'bridge-report-test-'))
	try {
		const reportPath = path.join(temporaryDirectory, 'report.json')
		const report = buildArtifactReport(validEvidence(), reportPath)
		const serialized = JSON.stringify(report)

		assert.equal(report.artifactReportPath, reportPath)
		assert.equal(report.protocolVersion, 2)
		assert.equal(report.executeApiCallCount, 1)
		assert.equal(report.zipSha256, 'a'.repeat(64))
		assert.doesNotMatch(serialized, /apiKey|authorization|token|prompt|pageContent|safe read-only/i)
		assert.equal(Object.hasOwn(report, 'task'), false)
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true })
	}
})
