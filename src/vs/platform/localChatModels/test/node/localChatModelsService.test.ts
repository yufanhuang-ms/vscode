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
import { DeferredPromise } from '../../../../base/common/async.js';
import { bufferToStream, VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Event } from '../../../../base/common/event.js';
import { FileAccess } from '../../../../base/common/network.js';
import { dirname, join } from '../../../../base/common/path.js';
import { URI } from '../../../../base/common/uri.js';
import { zip } from '../../../../base/node/zip.js';
import { mock } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { isAllowedDownloadUrl, ModelDownloader } from '../../../agentHost/node/copilot/localModelBridge/shim/downloader.js';
import { adaptersFromDxgi, computeLinuxGpuCapacity, parseDxgiProbeOutput } from '../../../agentHost/node/copilot/localModelBridge/shim/gpuMemoryProbe.js';
import { parseListDevicesOutput } from '../../../agentHost/node/copilot/localModelBridge/shim/servingProfile.js';
import { TestConfigurationService } from '../../../configuration/test/common/testConfigurationService.js';
import { INativeEnvironmentService } from '../../../environment/common/environment.js';
import { NullLogService } from '../../../log/common/log.js';
import { IRequestService } from '../../../request/common/request.js';
import { ILocalChatPc, localChatMemoryBudget, localChatModels, variantDownloadBytes } from '../../common/localChatModels.js';
import { checkLocalChatServer, localChatServerCandidates, selectLocalChatPc } from '../../node/localChatHardware.js';
import { createLocalChatPreset, estimateLocalChatMemory, isLocalChatModelUrl, LocalChatModelsService, LocalChatPrefillProgress, readLocalChatInferenceStatus, unloadLocalChatModel } from '../../node/localChatModelsService.js';
import { inspectLocalChatRuntime, installLocalChatRuntime, localChatRuntimePackage, prepareLocalChatRuntime } from '../../node/localChatRuntime.js';

suite('Local chat models', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const GiB = 1024 ** 3;

	test('server discovery honors explicit paths and ignores relative search paths on Windows and Linux', () => {
		assert.deepStrictEqual([
			localChatServerCandidates(' C:\\Apps\\llama-server.exe ', 'win32', { Path: 'D:\\bin' }),
			localChatServerCandidates('relative/llama-server', 'linux', { PATH: '/bin' }),
			localChatServerCandidates('', 'win32', { Path: ';.;tools;C:\\Program Files\\llama.cpp;D:\\bin' }),
			localChatServerCandidates('', 'linux', { PATH: ':.:tools:/opt/bin:/usr/bin' }),
		], [
			['C:\\Apps\\llama-server.exe'], [],
			['C:\\Program Files\\llama.cpp\\llama-server.exe', 'D:\\bin\\llama-server.exe'],
			['/opt/bin/llama-server', '/usr/bin/llama-server', '/usr/local/bin/llama-server'],
		]);
	});

	suite('llama.cpp installation', () => {
		let root: string;
		let requests: string[];
		let archive: Buffer;
		let redirect: string;

		setup(async () => {
			root = await fs.mkdtemp(join(tmpdir(), 'vscode-llama-'));
			requests = [];
			redirect = 'https://release-assets.githubusercontent.com/test';
		});

		teardown(async () => {
			await fs.rm(root, { recursive: true, force: true });
		});

		function options() {
			return {
				root, tempDir: root, log: new NullLogService(), onInstall() { },
				http: {
					async request({ url }: { url: string }) {
						requests.push(url);
						const initial = url.startsWith('https://github.com/');
						return {
							status: initial ? 302 : 200, headers: { location: initial ? redirect : undefined },
							body: bufferToStream(initial ? VSBuffer.alloc(0) : VSBuffer.wrap(archive)), abort() { }
						};
					}
				},
				runner: {
					async run(binary: string, args: readonly string[]) {
						const version = await fs.readFile(binary, 'utf8');
						const stdout = args[0] === '--version' ? `version: test (build ${version})`
							: '--models-dir --models-preset --models-max --device --n-gpu-layers --fit --fit-target --flash-attn --ubatch-size';
						return { exitCode: 0, stdout, stderr: '', timedOut: false, aborted: false, truncated: false, signal: undefined };
					}
				}
			};
		}

		function install(build: number, suffix = 'win-vulkan-x64.zip') {
			return installLocalChatRuntime({
				build, relativePath: `llama-b${build}-bin-${suffix}`, sizeBytes: archive.length,
				sha256: createHash('sha256').update(archive).digest('hex')
			}, options(), CancellationToken.None);
		}

		test('selects native archives without substituting cross-architecture or glibc binaries', () => {
			const targets = ['darwin', 'linux', 'win32'] as const;
			assert.deepStrictEqual([
				...targets.flatMap(platform => ['x64', 'arm64'].map(arch => localChatRuntimePackage(platform, arch)?.relativePath.split('-bin-')[1])),
				localChatRuntimePackage('linux', 'arm64', 'musl'), localChatRuntimePackage('win32', 'ia32')
			], [undefined, 'macos-arm64.tar.gz', 'ubuntu-vulkan-x64.tar.gz', 'ubuntu-vulkan-arm64.tar.gz', 'win-vulkan-x64.zip', 'win-vulkan-arm64.zip', undefined, undefined]);
		});

		test('an explicit server is never replaced or bypassed by an automatic download', async () => {
			const path = join(root, 'server');
			await assert.rejects(prepareLocalChatRuntime(path, options(), CancellationToken.None), /absolute path/);
			await fs.writeFile(path, '123', { mode: 0o755 });
			const checkDiscovered = (build: number) => checkLocalChatServer(path, root, options().runner, new AbortController().signal, { build, exact: false });
			await assert.rejects(checkDiscovered(124), /verify llama.cpp build b124/);
			await checkDiscovered(122);
			assert.deepStrictEqual([await prepareLocalChatRuntime(path, options(), CancellationToken.None), requests], [path, []]);
		});

		test('Windows uses the configured installation directory for both detection and setup', async function () {
			if (process.platform !== 'win32') {
				this.skip();
			}
			const directory = join(root, 'Program Files', 'llama.cpp');
			await fs.mkdir(directory, { recursive: true });
			await assert.rejects(inspectLocalChatRuntime(directory, root), /absolute path/);
			await assert.rejects(prepareLocalChatRuntime(directory, options(), CancellationToken.None), /absolute path/);

			const server = join(directory, 'llama-server.exe');
			await fs.writeFile(server, '123');
			assert.deepStrictEqual(await inspectLocalChatRuntime(directory, root), { phase: 'configured' });
			assert.strictEqual(await prepareLocalChatRuntime(directory, options(), CancellationToken.None), server);
			assert.deepStrictEqual(requests, []);
		});

		test('passive detection distinguishes missing, managed and external executables without probing them', async () => {
			const detect = () => inspectLocalChatRuntime(undefined, root, async () => undefined);
			const missing = await detect();
			if (missing.phase === 'unsupported') {
				return;
			}
			assert.strictEqual(missing.phase, 'missing');
			const asset = localChatRuntimePackage(process.platform, process.arch)!;
			const dir = join(root, `${asset.relativePath}-${asset.sha256.slice(0, 12)}`);
			const server = join(dir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
			await fs.mkdir(dir);
			await fs.writeFile(server, 'not a runnable binary', { mode: 0o755 });
			assert.deepStrictEqual([await detect(), await inspectLocalChatRuntime(server, root), await inspectLocalChatRuntime('', root, async () => server)], [
				{ phase: 'installed', build: asset.build }, { phase: 'configured' }, { phase: 'detected' }
			]);
			await fs.unlink(server);
			assert.deepStrictEqual(await detect(), missing);
		});

		test('reuses the pinned ZIP offline and does not replace a working build on failed upgrade', async () => {
			const zipPath = join(root, 'fixture.zip');
			archive = await fs.readFile(await zip(zipPath, [{ path: 'llama-server.exe', contents: '123' }, { path: 'llama.dll', contents: 'dll' }]));
			const previous = await install(123);
			await assert.rejects(install(124), /verify llama.cpp build b124/);
			const reused = await install(123);
			archive = await fs.readFile(await zip(zipPath, [{ path: 'llama-server.exe', contents: '124' }]));
			const upgraded = await install(124);
			assert.deepStrictEqual({
				reused: previous === reused, requests: requests.length,
				dll: await fs.readFile(join(dirname(previous), 'llama.dll'), 'utf8'),
				versions: await Promise.all([previous, upgraded].map(path => fs.readFile(path, 'utf8'))),
				staging: (await fs.readdir(root)).filter(name => name.startsWith('.install-'))
			}, { reused: true, requests: 6, dll: 'dll', versions: ['123', '124'], staging: [] });
		});

		test('blocks foreign redirects and corrupt archives before executing a probe', async () => {
			archive = Buffer.from('corrupt');
			redirect = 'https://release-assets.githubusercontent.com.example.org/test';
			await assert.rejects(install(123), /urlPolicy/);
			assert.deepStrictEqual(requests, ['https://github.com/ggml-org/llama.cpp/releases/download/b123/llama-b123-bin-win-vulkan-x64.zip']);
			redirect = 'https://release-assets.githubusercontent.com/test';
			const asset = localChatRuntimePackage('darwin', 'arm64')!;
			await assert.rejects(installLocalChatRuntime({ ...asset, sizeBytes: archive.length }, options(), CancellationToken.None), /integrity/);
		});

		test('extracts executable permissions and sibling library chains from a POSIX release', async function () {
			if (process.platform === 'win32') {
				this.skip();
			}
			const tar = await import('tar');
			const dir = join(root, 'llama-b123');
			await fs.mkdir(dir);
			await fs.writeFile(join(dir, 'llama-server'), '123', { mode: 0o755 });
			await fs.writeFile(join(dir, 'libllama.so.1.2'), 'library');
			await fs.symlink('libllama.so.1.2', join(dir, 'libllama.so.1'));
			await fs.symlink('libllama.so.1', join(dir, 'libllama.so'));
			const file = join(root, 'fixture.tar.gz');
			await tar.c({ cwd: root, file, gzip: true }, ['llama-b123']);
			archive = await fs.readFile(file);
			const binary = await install(123, 'ubuntu-vulkan-arm64.tar.gz');
			assert.deepStrictEqual([(await fs.stat(binary)).mode & 0o100, await fs.readFile(join(dirname(binary), 'libllama.so'), 'utf8')], [0o100, 'library']);
		});
	});

	test('Windows uses one llama-visible discrete GPU, not shared RAM, other cards or duplicate backends', () => {
		const adapters = adaptersFromDxgi(parseDxgiProbeOutput([
			`DXGI-ADAPTER\t0\t1\t32902\t1\t0\t0\t0\t0\t${16 * GiB}\t0\t\t1\tIntel Graphics`,
			`DXGI-ADAPTER\t0\t2\t4318\t2\t0\t0\t${8 * GiB}\t0\t${16 * GiB}\t0\t\t0\tNVIDIA RTX`,
			`DXGI-ADAPTER\t0\t3\t4098\t3\t0\t0\t${24 * GiB}\t0\t0\t0\t\t0\tAMD Radeon`,
			'DXGI-END',
		].join('\r\n'))!);
		const devices = parseListDevicesOutput('Available devices:\r\nVulkan0: Intel Graphics (16384 MiB, 16000 MiB free)\r\nCUDA0: NVIDIA RTX (8192 MiB, 6144 MiB free)\r\nVulkan1: NVIDIA RTX (8192 MiB, 4096 MiB free)')!;
		const pc = selectLocalChatPc(16 * GiB, adapters, devices);
		const model = localChatModels[3];
		const preset = createLocalChatPreset([{ id: model.id, variant: model.variants[0] }], { [model.id]: 65536 }, pc);
		assert.deepStrictEqual({
			budget: localChatMemoryBudget(16 * GiB, pc, 5 * GiB),
			preset: preset.split('\n').filter(line => !line.startsWith('model = ')),
		}, {
			budget: { capacity: 19 * GiB, available: 10 * GiB, gpuBytes: 7 * GiB },
			preset: ['version = 1', '[*]', 'device = CUDA0', 'n-gpu-layers = auto', 'fit = on', 'fit-target = 1024', 'flash-attn = auto', 'ubatch-size = 256', '[inkling-2-mini]', 'ctx-size = 65536'],
		});
	});

	test('Linux DRM VRAM contributes once, an APU and an unidentified device do not increase the RAM budget', () => {
		const { adapters } = computeLinuxGpuCapacity({
			arch: 'x64', systemMemoryBytes: 32 * GiB, memTotalBytes: 32 * GiB, nvidia: [],
			amdCards: [{ card: 'card0', vramTotalBytes: 512 * 1024 ** 2, gttTotalBytes: 16 * GiB }, { card: 'card1', vramTotalBytes: 12 * GiB, gttTotalBytes: undefined }],
		});
		const devices = parseListDevicesOutput('Vulkan0: AMD Radeon Graphics (16896 MiB, 10000 MiB free)\nROCm0: AMD Radeon RX (12288 MiB, 9000 MiB free)')!;
		const select = (list: typeof devices) => selectLocalChatPc(32 * GiB, adapters, list);
		const profiles = [select(devices), select(devices.slice(0, 1)), selectLocalChatPc(32 * GiB, [], devices), select([])];
		assert.deepStrictEqual(profiles.map(pc => [pc.gpu?.device, localChatMemoryBudget(32 * GiB, pc).capacity / GiB]), [
			['ROCm0', 35], ['Vulkan0', 24], ['Vulkan0', 24], [undefined, 24],
		]);
	});

	test('CPU-only llama-server ignores native GPUs and uses the same smaller compute batch as its memory estimate', () => {
		const pc = selectLocalChatPc(32 * GiB, [{ id: 'gpu', vendorId: 0x10DE, description: 'NVIDIA', capacityBytes: 16 * GiB, unifiedMemory: false }], []);
		const model = localChatModels[1];
		const variant = model.variants[0];
		const preset = createLocalChatPreset([{ id: model.id, variant }], {}, pc);
		assert.deepStrictEqual({
			placement: preset.split('\n').slice(2, 7),
			reducedCompute: estimateLocalChatMemory(model, variant, 32768, pc) < estimateLocalChatMemory(model, variant, 32768),
		}, { placement: ['device = none', 'n-gpu-layers = 0', 'fit = off', 'flash-attn = auto', 'ubatch-size = 256'], reducedCompute: true });
	});

	test('Linux arm64 memory alone and a software Vulkan renderer do not imply GPU support', () => {
		const { adapters } = computeLinuxGpuCapacity({ arch: 'arm64', systemMemoryBytes: 32 * GiB, memTotalBytes: 32 * GiB, nvidia: [], amdCards: [] });
		const software = parseListDevicesOutput('Vulkan0: llvmpipe (LLVM 18) (16384 MiB, 16000 MiB free)')!;
		assert.deepStrictEqual([selectLocalChatPc(32 * GiB, adapters).gpu, selectLocalChatPc(32 * GiB, adapters, software).gpu], [undefined, undefined]);
	});

	function pcService(probe: (token: CancellationToken) => Promise<ILocalChatPc>) {
		const configuration = new TestConfigurationService();
		store.add(configuration.onDidChangeConfigurationEmitter);
		return store.add(new class extends LocalChatModelsService {
			protected override readonly isPc = true;
			protected override readonly totalBytes = 32 * GiB;
			protected override async prepareRuntime(token: CancellationToken) { return { binary: 'llama-server', pc: await probe(token) }; }
		}(
			new class extends mock<INativeEnvironmentService>() {
				override readonly userHome = URI.file(tmpdir());
				override readonly userDataPath = tmpdir();
			}(),
			configuration, new class extends mock<IRequestService>() { }(), new NullLogService()
		));
	}

	test('standalone engine setup reports a retryable failure and can retry without enabling a model', async () => {
		let attempts = 0;
		const service = pcService(async () => {
			if (++attempts === 1) {
				throw new Error('Download interrupted');
			}
			return selectLocalChatPc(32 * GiB, [], []);
		});
		const changes: string[] = [];
		store.add(service.onDidChangeStatus(status => changes.push(status.id)));
		await assert.rejects(service.installRuntime(), /Download interrupted/);
		const failure = await Event.toPromise(service.onDynamicRuntimeStatus());
		await Promise.all([service.installRuntime(), service.installRuntime()]);
		assert.deepStrictEqual([failure, attempts, changes, await service.getEndpoint()], [
			{ phase: 'error', message: 'Download interrupted', retry: true }, 2, [], undefined
		]);
	});

	test('a PC rejects a context above the safe budget and suggests the largest smaller context without changing it', async () => {
		const service = pcService(async () => selectLocalChatPc(32 * GiB, [], []));
		const model = localChatModels[1];
		const sizes = { [model.id]: 131072 };
		const statuses = await service.configure([model.id], sizes, { [model.id]: model.variants[0].quantization });
		assert.deepStrictEqual([statuses.map(status => [status.phase, status.suggestedContextSize]), sizes[model.id], await service.getEndpoint()], [
			[['error', 65536]], 131072, undefined
		]);
	});

	test('concurrent enables share runtime preparation and disabling cancels it without a late model download', async () => {
		const pending = new DeferredPromise<ILocalChatPc>();
		const started = new DeferredPromise<void>();
		const probes: CancellationToken[] = [];
		const service = pcService(token => {
			probes.push(token);
			started.complete();
			return pending.p;
		});
		const model = localChatModels[1];
		const enable = service.configure([model.id], {}, { [model.id]: model.variants[0].quantization });
		await started.p;
		const second = service.configure([model.id], {}, { [model.id]: model.variants[0].quantization });
		await service.configure([], {}, {});
		await pending.complete(selectLocalChatPc(32 * GiB, [], []));
		assert.deepStrictEqual([await enable, await second, probes.map(token => token.isCancellationRequested)], [[], [], [true]]);
	});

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
		const coloredSlot = (line: string) => line.replace(' I slot', ' \x1b[0m\x1b[32mI \x1b[0mslot');
		progress.acceptLine(coloredSlot(`${prefix}0.32, t = 3.51 s / 586.31 tokens per second\r\r\n`));
		const midway = await read();
		const otherWorker = await read(0, '58555');
		const nextTask = await read(1);
		progress.acceptLine(`${prefix}1.00, t = 14.41 s / 442.40 tokens per second\n`);
		const lastBatch = await read();
		const decoding = await read(0, '58434', 1);
		progress.acceptLine(coloredSlot('[58434] 0.17.343.446 I slot release: id  0 | task 0 | stop processing: n_tokens = 6382, truncated = 0\r\r\n'));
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
			protected override readonly isPc = false;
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

	test('Qwen 4 4-bit fits 32 GiB RAM and a 12 GiB discrete GPU with the PLE shard on disk', () => {
		const model = localChatModels.find(model => model.id === 'qwen4-35b-a3b')!;
		const [small, , large] = model.variants;
		// Windows reports slightly less than the nominal RAM and VRAM.
		const ram = 32694 * 1024 ** 2;
		const adapters = [{ id: 'gpu', vendorId: 0x10DE, description: 'NVIDIA GeForce RTX 3060', capacityBytes: 12110 * 1024 ** 2, unifiedMemory: false }];
		const devices = parseListDevicesOutput('Vulkan0: NVIDIA GeForce RTX 3060 (12288 MiB, 10542 MiB free)')!;
		const profiles = [selectLocalChatPc(ram, adapters), selectLocalChatPc(ram, adapters, devices)];
		assert.deepStrictEqual(profiles.map(pc => {
			const { capacity, gpuBytes } = localChatMemoryBudget(ram, pc);
			const required = estimateLocalChatMemory(model, small, 32768, pc);
			return {
				hybrid: gpuBytes < required && required <= capacity,
				allShardsWouldExceedBudget: estimateLocalChatMemory(model, small, 32768) > capacity,
				oversized: estimateLocalChatMemory(model, large, 32768, pc) > capacity,
			};
		}), [
			{ hybrid: true, allShardsWouldExceedBudget: true, oversized: true },
			{ hybrid: true, allShardsWouldExceedBudget: true, oversized: true },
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
