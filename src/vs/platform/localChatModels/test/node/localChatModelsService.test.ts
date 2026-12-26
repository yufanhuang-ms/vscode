/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { fork } from 'child_process';
import { createHash } from 'crypto';
import { once } from 'events';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { bufferToStream, VSBuffer } from '../../../../base/common/buffer.js';
import { FileAccess } from '../../../../base/common/network.js';
import { join } from '../../../../base/common/path.js';
import { URI } from '../../../../base/common/uri.js';
import { mock } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { isAllowedDownloadUrl, ModelDownloader } from '../../../agentHost/node/copilot/localModelBridge/shim/downloader.js';
import { TestConfigurationService } from '../../../configuration/test/common/testConfigurationService.js';
import { INativeEnvironmentService } from '../../../environment/common/environment.js';
import { NullLogService } from '../../../log/common/log.js';
import { IRequestService } from '../../../request/common/request.js';
import { localChatModels, variantDownloadBytes } from '../../common/localChatModels.js';
import { createLocalChatPreset, estimateLocalChatMemory, isLocalChatModelUrl, LocalChatModelsService, LocalChatPrefillProgress, readLocalChatInferenceStatus, unloadLocalChatModel } from '../../node/localChatModelsService.js';

suite('Local chat models', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('losing the shared process connection stops the router and its worker and removes the preset', async function () {
		this.timeout(20000);
		const directory = await fs.mkdtemp(join(tmpdir(), 'vscode-local-models-'));
		await fs.writeFile(join(directory, 'models.ini'), 'version = 1\n');
		const supervisor = fork(FileAccess.asFileUri('vs/platform/localChatModels/node/localChatModelProcessMain.js').fsPath, [
			directory, process.env.npm_node_execpath ?? 'node', '-e', `
				const worker = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
				worker.once('spawn', () => console.log(JSON.stringify([process.pid, worker.pid])));
			`, '--'
		], {
			env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
			execArgv: [], stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
		});
		try {
			const exited = once(supervisor, 'exit');
			const [data] = await once(supervisor.stdout!, 'data', { signal: AbortSignal.timeout(5000) });
			const pids: number[] = JSON.parse(data.toString());
			for (const pid of pids) {
				process.kill(pid, 0);
			}
			supervisor.disconnect();
			assert.deepStrictEqual(await exited, [0, null]);
			for (const pid of pids) {
				assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
			}
			await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
		} finally {
			if (supervisor.connected) {
				supervisor.disconnect();
			}
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	test('monitoring a cold model does not query slots or load another model', async () => {
		const paths: string[] = [];
		const read = (value: string, failed = false) => readLocalChatInferenceStatus('selected', async path => {
			paths.push(path);
			return { data: [{ id: 'other', status: { value: 'loaded' } }, { id: 'selected', status: { value, failed } }] };
		});
		const phases = [await read('unloaded'), await read('loading'), await read('sleeping'), await read('unloaded', true)];
		assert.deepStrictEqual({ phases: phases.map(state => state.phase), paths }, {
			phases: ['unloaded', 'loading', 'sleeping', 'failed'],
			paths: ['/models', '/models', '/models', '/models'],
		});
	});

	test('unload rechecks live slots and waits for only the selected idle or sleeping worker', async () => {
		const posts: { path: string; model: string }[] = [];
		const unload = (value: string, busy = false) => unloadLocalChatModel('selected', async (path, body) => {
			if (path === '/models') {
				return { data: [{ id: 'other', status: { value: 'loaded' } }, { id: 'selected', status: { value } }] };
			}
			if (path === '/slots?model=selected&autoload=false') {
				return [{ is_processing: busy }];
			}
			assert.ok(body);
			posts.push({ path, model: body.model });
			return { success: true };
		});
		await unload('unloaded');
		await assert.rejects(unload('loading'), /idle or sleeping/);
		await assert.rejects(unload('loaded', true), /idle or sleeping/);
		await unload('loaded');
		await unload('sleeping');
		assert.deepStrictEqual(posts, [
			{ path: '/models/unload?wait=1', model: 'selected' },
			{ path: '/models/unload?wait=1', model: 'selected' }
		]);
	});

	test('unload rejects an unconfirmed stop', async () => {
		await assert.rejects(unloadLocalChatModel('selected', async path => path === '/models'
			? { data: [{ id: 'selected', status: { value: 'sleeping' } }] }
			: { success: false }), /did not confirm/);
	});

	test('slot activity distinguishes prompt processing from generation and ignores stale counts', async () => {
		const read = (slots: unknown[]) => readLocalChatInferenceStatus('test/model', async path => {
			if (path === '/models') {
				return { data: [{ id: 'test/model', status: { value: 'loaded' } }] };
			}
			assert.strictEqual(path, '/slots?model=test%2Fmodel&autoload=false');
			return slots;
		});
		const idle = { is_processing: false, next_token: [{ n_decoded: 15 }] };
		assert.deepStrictEqual([
			await read([idle]),
			await read([idle, { is_processing: true, next_token: [{ n_decoded: 0 }] }]),
			await read([{ is_processing: true, next_token: [{ n_decoded: 1 }] }]),
			await read([{ is_processing: true, next_token: { n_decoded: 5 } }]),
			await read([{ is_processing: true }]),
			await read([]),
		], [{ phase: 'idle' }, { phase: 'prefilling' }, { phase: 'decoding' }, { phase: 'decoding' }, { phase: 'busy' }, { phase: 'unavailable' }]);
	});

	test('prefill uses native progress only for the matching worker and task, not the current prompt buffer size', async () => {
		const progress = new LocalChatPrefillProgress();
		const read = (task = 0, port = '58434', decoded = 0) => readLocalChatInferenceStatus('selected', async path => path === '/models'
			? { data: [{ id: 'selected', status: { value: 'loaded', args: ['--port', port] } }] }
			: [{ is_processing: true, id_task: task, n_prompt_tokens: 4108, n_prompt_tokens_processed: 2060, next_token: [{ n_decoded: decoded }] }], progress);
		const first = await read();
		const prefix = '[58434] 0.04.833.144 I slot print_timing: id  0 | task 0 | prompt processing, n_tokens =   2060, progress = ';
		progress.acceptLine(`${prefix}0.32, t = 3.51 s / 586.31 tokens per second\n`);
		const midway = await read();
		const otherWorker = await read(0, '58555');
		const nextTask = await read(1);
		progress.acceptLine(`${prefix}1.00, t = 14.41 s / 442.40 tokens per second\n`);
		const lastBatch = await read();
		const decoding = await read(0, '58434', 1);
		progress.acceptLine('[58434] 0.17.343.446 I slot release: id  0 | task 0 | stop processing: n_tokens = 6382, truncated = 0\n');
		const reused = await read();
		const tokens = { phase: 'prefilling', processedTokens: 2060 };
		assert.deepStrictEqual({ first, midway, otherWorker, nextTask, lastBatch, decoding, reused }, {
			first: tokens, midway: { phase: 'prefilling', percent: 32 }, otherWorker: tokens, nextTask: tokens,
			lastBatch: { phase: 'prefilling', percent: 99 }, decoding: { phase: 'decoding' }, reused: tokens
		});
	});

	test('adding a second model preserves the first preset and applies independent context sizes', () => {
		const models = localChatModels.filter(model => model.id === 'qwen3.8-27b' || model.id === 'inkling-2-mini').map(model => ({ id: model.id, variant: model.variants[0] }));
		const sizes = { 'qwen3.8-27b': 65536 };
		const first = createLocalChatPreset([models[0]], sizes);
		const both = createLocalChatPreset(models, sizes);
		const changed = createLocalChatPreset(models, { ...sizes, 'inkling-2-mini': 262144 });
		assert.deepStrictEqual({
			preserved: both.startsWith(first),
			initial: both.match(/ctx-size = \d+/g),
			updated: changed.match(/ctx-size = \d+/g),
		}, {
			preserved: true,
			initial: ['ctx-size = 65536', 'ctx-size = 32768'],
			updated: ['ctx-size = 65536', 'ctx-size = 262144'],
		});
	});

	test('the shared process rejects an oversized variant before starting any transfer', async () => {
		const model = localChatModels[0];
		const variant = model.variants[2];
		const configuration = new TestConfigurationService();
		store.add(configuration.onDidChangeConfigurationEmitter);
		const service = store.add(new class extends LocalChatModelsService {
			protected override readonly totalBytes = estimateLocalChatMemory(model, variant, 32768) - 1;
		}(
			new class extends mock<INativeEnvironmentService>() { override readonly userHome = URI.file(tmpdir()); }(),
			configuration, new class extends mock<IRequestService>() { }(), new NullLogService()
		));
		const statuses = await service.configure([model.id], {}, { [model.id]: variant.quantization });
		assert.deepStrictEqual(statuses.map(status => [status.id, status.phase, status.error]), [
			[model.id, 'error', 'This variant exceeds device memory. Choose a smaller variant or context size.']
		]);
	});

	test('switching a sharded variant changes only the weights, and memory accounts for both shards and context', () => {
		const model = localChatModels.find(model => model.id === 'qwen4-35b-a3b')!;
		const [small, , large] = model.variants;
		const preset = createLocalChatPreset([{ id: model.id, variant: large }], {});
		const smallMemory = estimateLocalChatMemory(model, small, 32768);
		const largeMemory = estimateLocalChatMemory(model, large, 32768);
		assert.deepStrictEqual({
			preset: preset.split('\n').slice(1),
			accountsForShards: largeMemory > variantDownloadBytes(large),
			largerWeights: largeMemory > smallMemory,
			largerContext: estimateLocalChatMemory(model, large, 262144) > largeMemory,
		}, {
			preset: ['[qwen4-35b-a3b]', 'model = qwen4-35b-a3b/Qwen4-35B-A3B-Q8_0-00001-of-00002.gguf', 'ctx-size = 32768'],
			accountsForShards: true, largerWeights: true, largerContext: true,
		});
	});

	test('follows only Hugging Face redirects and verifies both shards before completing', async () => {
		const root = await fs.mkdtemp(join(tmpdir(), 'vscode-local-chat-'));
		const source = 'https://huggingface.co/unsloth/example/resolve/revision/';
		const requested: string[] = [];
		const downloader = new ModelDownloader({
			log: new NullLogService(), isAllowedUrl: isLocalChatModelUrl,
			http: {
				async request({ url }) {
					const { hostname, pathname } = new URL(url);
					requested.push(hostname);
					if (hostname === 'huggingface.co') {
						const location = pathname.endsWith('blocked') ? 'https://untrusted.example/file' : `https://us.aws.cdn.hf.co${pathname}`;
						return { status: 302, headers: { location }, body: bufferToStream(VSBuffer.alloc(0)), abort() { } };
					}
					return { status: 200, headers: {}, body: bufferToStream(VSBuffer.fromString(pathname.slice(-1))), abort() { } };
				}
			}
		});
		const download = (names: string[]) => downloader.download({
			modelId: 'test', familyDir: root, targetDir: root, signal: new AbortController().signal,
			files: names.map(relativePath => ({
				relativePath, url: source + relativePath, sizeBytes: 1, sha256: createHash('sha256').update(relativePath.slice(-1)).digest('hex')
			}))
		});
		try {
			await download(['shard1', 'shard2']);
			const reused = await download(['shard1', 'shard2']);
			await assert.rejects(download(['blocked']), { code: 'urlPolicy' });
			assert.deepStrictEqual({
				requested, reused: reused.reusedFiles, azurePolicy: isAllowedDownloadUrl(source),
				shards: await Promise.all(['shard1', 'shard2'].map(name => fs.readFile(join(root, name), 'utf8')))
			}, {
				requested: ['huggingface.co', 'us.aws.cdn.hf.co', 'huggingface.co', 'us.aws.cdn.hf.co', 'huggingface.co'],
				reused: ['shard1', 'shard2'], azurePolicy: false, shards: ['1', '2']
			});
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
