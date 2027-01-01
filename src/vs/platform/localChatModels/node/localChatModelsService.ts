/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, fork } from 'child_process';
import { randomInt, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { totalmem } from 'os';
import { RunOnceScheduler, Sequencer, SequencerByKey, timeout } from '../../../base/common/async.js';
import { abortOnDispose, CancellationToken, cancelOnDispose } from '../../../base/common/cancellation.js';
import { toErrorMessage } from '../../../base/common/errorMessage.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable, DisposableMap, DisposableSet, DisposableStore, MutableDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { FileAccess } from '../../../base/common/network.js';
import { equals } from '../../../base/common/objects.js';
import { dirname, join } from '../../../base/common/path.js';
import { isLinux, isWindows } from '../../../base/common/platform.js';
import { removeAnsiEscapeCodes } from '../../../base/common/strings.js';
import { StreamSplitter } from '../../../base/node/nodeStreams.js';
import { findFreePortFaster } from '../../../base/node/ports.js';
import { localize } from '../../../nls.js';
import { LocalModelLlamaServerPathSettingId } from '../../agentHost/common/localModel.js';
import { collectAgentHostResources } from '../../agentHost/node/agentHostResources.js';
import { LocalModelDownloadError, ModelDownloader, RequestServiceHttpClient } from '../../agentHost/node/copilot/localModelBridge/shim/downloader.js';
import { estimateContextMemoryBytes, IGgufModelMetadata } from '../../agentHost/node/copilot/localModelBridge/shim/gguf.js';
import { GpuMemoryProbe, type IGpuAdapter, readFreeSystemMemory } from '../../agentHost/node/copilot/localModelBridge/shim/gpuMemoryProbe.js';
import { buildProbeEnvironment, LlamaCppRuntime } from '../../agentHost/node/copilot/localModelBridge/shim/llamaCppRuntime.js';
import { NodeProcessRunner } from '../../agentHost/node/copilot/localModelBridge/shim/processRunner.js';
import { computeFootprintBytes } from '../../agentHost/node/copilot/localModelBridge/shim/servingProfile.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { INativeEnvironmentService } from '../../environment/common/environment.js';
import { ILogService } from '../../log/common/log.js';
import { IRequestService } from '../../request/common/request.js';
import { canUnloadLocalChatModel, ILocalChatDeviceInfo, ILocalChatEndpoint, ILocalChatModelsService, ILocalChatModelStatus, ILocalChatPc, ILocalChatVariant, localChatContextSize, localChatContextSizes, LocalChatInferenceStatus, localChatMemoryBudget, LocalChatModel, localChatModels, LocalChatRuntimeStatus, smallerLocalChatContext, variantDownloadBytes } from '../common/localChatModels.js';
import { localChatPcPreset, localChatUbatch, selectLocalChatPc } from './localChatHardware.js';
import { inspectLocalChatRuntime, managedRuntimeBuild, prepareLocalChatRuntime } from './localChatRuntime.js';

// Architecture metadata from the pinned GGUF headers, available before downloading any weights.
const memoryProfiles: Record<LocalChatModel['id'], IGgufModelMetadata> = {
	'qwen4-35b-a3b': {
		architecture: 'qwen4exp', blockCount: 41, embeddingLength: 2048, headCount: 16, headCountKv: 2, keyLength: 256, valueLength: 256,
		vocabSize: 248320, fullAttentionInterval: 4, ssm: { convKernel: 4, stateSize: 128, groupCount: 16, innerSize: 4096 },
	},
	'qwen3.8-27b': {
		architecture: 'qwen35', blockCount: 65, embeddingLength: 5120, headCount: 24, headCountKv: 4, keyLength: 256, valueLength: 256,
		vocabSize: 248320, fullAttentionInterval: 4, ssm: { convKernel: 4, stateSize: 128, groupCount: 16, innerSize: 6144 },
	},
	'muse-glimmer-1.5-30b': {
		architecture: 'muse-glimmer', blockCount: 52, embeddingLength: 6656, headCount: 32, headCountKv: 2, keyLength: 128, valueLength: 128,
		vocabSize: 202048, slidingWindow: 2048, slidingWindowLayers: Array.from({ length: 52 }, (_, i) => (i + 1) % 4 !== 0),
	},
	'inkling-2-mini': {
		// The 12-layer core runs three times, with separate cache entries for each pass.
		architecture: 'inkling2_loop', blockCount: 48, embeddingLength: 2304, headCount: 24, headCountKv: 8, keyLength: 128, valueLength: 128,
		vocabSize: 201024, slidingWindow: 1024, slidingWindowLayers: Array.from({ length: 48 }, (_, i) => (i + 1) % 6 !== 0),
	},
};

export function estimateLocalChatMemory(model: LocalChatModel, variant: ILocalChatVariant, contextSize: number, pc?: ILocalChatPc): number {
	const contextBytes = estimateContextMemoryBytes(memoryProfiles[model.id], localChatContextSize(contextSize), { ubatchTokens: localChatUbatch(pc) });
	// llama.cpp's default lazy mode can fall back to resident weights on integrated GPUs.
	const lazyBytes = pc?.gpu && !pc.gpu.unifiedMemory ? variant.lazyBytes ?? 0 : 0;
	return computeFootprintBytes({ primaryBytes: variantDownloadBytes(variant) - lazyBytes, draftBytes: 0, contextBytes });
}

interface ISelectedLocalModel {
	readonly id: string;
	readonly variant: ILocalChatVariant;
}

/** The single-slot router forwards each worker's native prompt progress prefixed by its port. */
export class LocalChatPrefillProgress {
	private latest: { port: string; task: number; percent: number } | undefined;

	acceptLine(line: string): void {
		const slot = /^\[\s*(?<port>\d+)\]\s+.*?\bslot\s+\w+:\s+id\s+\d+\s+\|\s+task\s+(?<task>\d+)\s+\|\s+(?<message>.*)/.exec(removeAnsiEscapeCodes(line))?.groups;
		if (!slot) {
			return;
		}
		if (slot.message.startsWith('processing task') || slot.message.startsWith('stop processing')) {
			this.latest = undefined;
			return;
		}
		const match = /^prompt processing(?: progress)?, .*?\bprogress = (?<fraction>\d+(?:\.\d+)?)(?:,|$)/.exec(slot.message);
		const fraction = Number(match?.groups?.fraction);
		if (fraction >= 0 && fraction <= 1) {
			// llama.cpp rounds to two decimals and may report 1.00 before the final batch.
			this.latest = { port: slot.port, task: Number(slot.task), percent: Math.min(99, Math.round(fraction * 100)) };
		}
	}

	getPercent(args: unknown, task: unknown): number | undefined {
		if (!this.latest || this.latest.task !== task || !Array.isArray(args)) {
			return undefined;
		}
		const index = args.indexOf('--port');
		return index >= 0 && args[index + 1] === this.latest.port ? this.latest.percent : undefined;
	}
}

/** Only query slots for an already loaded model. A status check must never load or evict weights. */
export async function readLocalChatInferenceStatus(id: string, request: (path: string) => Promise<unknown>, progress?: LocalChatPrefillProgress): Promise<LocalChatInferenceStatus> {
	const models = await request('/models');
	if (!isRecord(models) || !Array.isArray(models.data)) {
		return { phase: 'unavailable' };
	}
	const model = models.data.find(entry => entry?.id === id);
	const status = model?.status;
	switch (status?.value) {
		case 'unloaded': return { phase: status.failed ? 'failed' : 'unloaded' };
		case 'loading': return { phase: 'loading' };
		case 'sleeping': return { phase: 'sleeping' };
		case 'loaded': break;
		default: return { phase: 'unavailable' };
	}

	const slots = await request(`/slots?model=${encodeURIComponent(id)}&autoload=false`);
	if (!Array.isArray(slots) || !slots.length || !slots.every(slot => typeof slot?.is_processing === 'boolean')) {
		return { phase: 'unavailable' };
	}
	// Idle slots retain counters from the previous generation.
	const active = slots.find(slot => slot.is_processing);
	if (!active) {
		return { phase: 'idle' };
	}
	const next = Array.isArray(active.next_token) ? active.next_token[0] : active.next_token;
	const decoded = next?.n_decoded;
	if (decoded === 0) {
		const percent = progress?.getPercent(status.args, active.id_task);
		if (percent !== undefined) {
			return { phase: 'prefilling', percent };
		}
		// /slots reports the growing prompt buffer, not the total input length.
		const processedTokens = active.n_prompt_tokens_processed;
		return Number.isSafeInteger(processedTokens) && processedTokens > 0 ? { phase: 'prefilling', processedTokens } : { phase: 'prefilling' };
	}
	return { phase: typeof decoded === 'number' && decoded > 0 ? 'decoding' : 'busy' };
}

/** The picker may have sampled an idle slot before a request began in another window. */
export async function unloadLocalChatModel(id: string, request: (path: string, body?: { model: string }) => Promise<unknown>): Promise<void> {
	const status = await readLocalChatInferenceStatus(id, request);
	if (status.phase === 'unloaded') {
		return;
	}
	if (!canUnloadLocalChatModel(status)) {
		throw new Error(localize('localChatModels.notIdle', "The model can only be unloaded when it is idle or sleeping."));
	}
	const result = await request('/models/unload?wait=1', { model: id });
	if (!isRecord(result) || result.success !== true) {
		throw new Error(localize('localChatModels.unloadFailed', "llama-server did not confirm that the model was unloaded."));
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createLocalChatPreset(models: readonly ISelectedLocalModel[], contextSizes: Readonly<Record<string, number>>, pc?: ILocalChatPc): string {
	return ['version = 1', ...(pc ? ['[*]', ...localChatPcPreset(pc)] : []), ...models.map(({ id, variant }) => `[${id}]\nmodel = ${id}/${variant.files[0].relativePath}\nctx-size = ${localChatContextSize(contextSizes[id])}`)].join('\n');
}

export function isLocalChatModelUrl(value: string): boolean {
	const url = URL.parse(value);
	return !!url && url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
		&& (url.hostname === 'huggingface.co' || url.hostname.endsWith('.cdn.hf.co') || url.hostname === 'cas-bridge.xethub.hf.co');
}

/** One authenticated, lazy-loading llama.cpp router shared by the desktop windows. */
class LocalChatRouter extends Disposable {
	private readonly apiKey = randomUUID();
	private readonly prefill = new LocalChatPrefillProgress();
	private child: ChildProcess | undefined;
	private directory: string | undefined;
	private baseUrl = '';

	constructor(
		private readonly home: string,
		private readonly temp: string,
		private readonly log: ILogService,
		private readonly onExit: (error: Error) => void,
	) {
		super();
	}

	async serve(binary: string, models: readonly ISelectedLocalModel[], contextSizes: Readonly<Record<string, number>>, pc?: ILocalChatPc): Promise<ILocalChatEndpoint> {
		if (!this.directory) {
			const directory = await fs.mkdtemp(join(this.temp, 'vscode-local-models-'));
			if (this._store.isDisposed) {
				await fs.rmdir(directory);
				throw new Error(localize('localChatModels.stopped', "Local model server stopped."));
			}
			this.directory = directory;
		}
		const preset = join(this.directory, 'models.ini');
		// Only list verified, selected weights, never scan the user's model library.
		await fs.writeFile(preset, createLocalChatPreset(models, contextSizes, pc));
		if (!this.child) {
			const port = await findFreePortFaster(randomInt(49152, 65000), 10, 5000);
			if (!port || this._store.isDisposed) {
				throw new Error(localize('localChatModels.port', "Could not allocate a local model server port."));
			}
			this.baseUrl = `http://127.0.0.1:${port}`;
			// The supervisor owns the process tree and observes IPC disconnect even if Electron kills this process.
			const child = this.child = fork(FileAccess.asFileUri('vs/platform/localChatModels/node/localChatModelProcessMain.js').fsPath, [
				this.directory, binary,
				'--host', '127.0.0.1', '--port', String(port), '--offline', '--no-webui',
				'--models-max', '1',
				'--parallel', '1', '--jinja'
			], {
				cwd: this.home, detached: !isWindows, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
				env: { ...buildProbeEnvironment(process.platform, process.env, dirname(binary), this.temp, this.apiKey), ELECTRON_RUN_AS_NODE: '1' }
			});
			child.stderr!.on('data', (data: Buffer) => this.log.error('[LocalChatModels] Supervisor:', data.toString()));
			const lines = child.stdout!.pipe(new StreamSplitter('\n'));
			this._register(toDisposable(() => lines.destroy()));
			lines.on('data', (line: Buffer) => this.prefill.acceptLine(line.toString()));
			child.once('error', error => this.onExit(error));
			child.once('exit', code => {
				if (!this._store.isDisposed) {
					this.onExit(new Error(localize('localChatModels.exit', "llama-server exited unexpectedly (code {0}). Check your llama.cpp installation.", code)));
				}
			});
			await this.waitForStartup();
		}

		const body = await this.request('/models?reload=1', AbortSignal.timeout(10000));
		const entries = isRecord(body) && Array.isArray(body.data) ? body.data : [];
		if (!models.every(model => entries.some(entry => entry?.id === model.id))) {
			throw new Error(localize('localChatModels.missing', "llama-server did not list the selected models. Install a current build of llama.cpp."));
		}
		return {
			url: `${this.baseUrl}/v1/chat/completions`, apiKey: this.apiKey, ids: models.map(model => model.id),
			modelBits: Object.fromEntries(models.map(({ id, variant }) => [id, variant.bits])),
			contextSizes
		};
	}

	private async request(path: string, signal: AbortSignal, body?: { model: string }): Promise<unknown> {
		const headers = new Headers({ Authorization: `Bearer ${this.apiKey}` });
		if (body) {
			headers.set('Content-Type', 'application/json');
		}
		const response = await fetch(`${this.baseUrl}${path}`, {
			headers, redirect: 'error', signal, method: body ? 'POST' : 'GET', body: JSON.stringify(body)
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(localize('localChatModels.statusError', "llama-server returned HTTP {0}.", response.status));
		}
		return response.json();
	}

	async getInferenceStatus(id: string, signal: AbortSignal): Promise<LocalChatInferenceStatus> {
		const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
		return readLocalChatInferenceStatus(id, path => this.request(path, timeoutSignal), this.prefill);
	}

	unload(id: string): Promise<void> {
		const signal = AbortSignal.timeout(15000);
		return unloadLocalChatModel(id, (path, body) => this.request(path, signal, body));
	}

	private async waitForStartup(): Promise<void> {
		for (let attempt = 0; attempt < 100 && !this._store.isDisposed; attempt++) {
			const response = await fetch(`${this.baseUrl}/models`, { redirect: 'error', signal: AbortSignal.timeout(1000) }).catch(error => {
				if (error.cause?.code !== 'ECONNREFUSED') {
					throw error;
				}
				return undefined;
			});
			if (response) {
				await response.body?.cancel();
				if (response.status === 401) {
					return;
				}
				if (response.status !== 503) {
					throw new Error(localize('localChatModels.auth', "llama-server did not require authentication."));
				}
			}
			await timeout(100);
		}
		throw new Error(localize('localChatModels.timeout', "llama-server did not start in time."));
	}

	override dispose(): void {
		super.dispose();
		if (this.child?.connected) {
			this.child.disconnect();
		}
		// After a successful fork the supervisor owns cleanup, including on abrupt shutdown.
		if (this.directory && !this.child?.pid) {
			const directory = this.directory;
			fs.unlink(join(directory, 'models.ini')).then(() => fs.rmdir(directory)).catch(error => this.log.warn(error));
		}
	}
}

interface ILocalChatRuntime {
	readonly binary: string;
	readonly build?: number;
	readonly pc?: ILocalChatPc;
}

export class LocalChatModelsService extends Disposable implements ILocalChatModelsService {
	declare readonly _serviceBrand: undefined;
	protected readonly totalBytes = collectAgentHostResources().memoryBytes ?? totalmem();
	protected readonly isPc = isWindows || isLinux;
	private readonly runner = new NodeProcessRunner();
	private readonly probeSignal = abortOnDispose(this._store);
	private adapters: Promise<readonly IGpuAdapter[]> | undefined;
	private readonly runtimeLifetime = this._register(new DisposableStore());
	private readonly runtimeChange = this._register(new Emitter<void>());
	private runtimeStatus: LocalChatRuntimeStatus | undefined;
	private runtimeSetup: Promise<ILocalChatRuntime> | undefined;
	private runtime: ILocalChatRuntime | undefined;
	private configurationVersion = 0;
	private lastConfiguration: { ids: readonly string[]; contextSizes: Readonly<Record<string, number>>; quantizations: Readonly<Record<string, string>> } | undefined;
	private readonly change = this._register(new Emitter<ILocalChatModelStatus>());
	readonly onDidChangeStatus = this.change.event;
	private readonly statuses = new Map<string, ILocalChatModelStatus>();
	private readonly inferenceMonitors = this._register(new DisposableSet<DisposableStore>());
	private readonly didUnload = this._register(new Emitter<string>());
	private readonly downloads = this._register(new DisposableMap<string, DisposableStore>());
	private readonly transfers = new SequencerByKey<string>();
	private readonly routerQueue = new Sequencer();
	private readonly verified = new Map<string, ILocalChatVariant>();
	private readonly requested = new Map<string, ILocalChatVariant>();
	private readonly staleLocks = new Set<string>();
	private readonly downloader: ModelDownloader;
	private readonly http: RequestServiceHttpClient;
	private readonly home: string;
	private readonly router = this._register(new MutableDisposable<LocalChatRouter>());
	private endpoint: ILocalChatEndpoint | undefined;
	private contextSizes: Readonly<Record<string, number>> = {};

	constructor(
		@INativeEnvironmentService private readonly environment: INativeEnvironmentService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IRequestService requestService: IRequestService,
		@ILogService private readonly log: ILogService,
	) {
		super();
		this.home = join(environment.userHome.fsPath, '.models');
		this.http = new RequestServiceHttpClient(requestService);
		this.downloader = new ModelDownloader({ http: this.http, log, isAllowedUrl: isLocalChatModelUrl });
		this._register(configuration.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(LocalModelLlamaServerPathSettingId)) {
				this.stopRouter();
				this.clearRuntime();
				if (!this.lastConfiguration?.ids.length) {
					return;
				}
				for (const id of this.verified.keys()) {
					this.update({ id, phase: 'starting' });
				}
				const { ids, contextSizes, quantizations } = this.lastConfiguration;
				void this.configure(ids, contextSizes, quantizations).catch(error => this.log.error('[LocalChatModels] Reconfiguration failed', error));
			}
		}));
	}

	private get runtimeRoot(): string {
		return join(this.environment.userDataPath, 'llama.cpp');
	}

	onDynamicRuntimeStatus(): Event<LocalChatRuntimeStatus> {
		const store = new DisposableStore();
		this.inferenceMonitors.add(store);
		let previous: LocalChatRuntimeStatus | undefined;
		let revision = 0;
		const scheduler = store.add(new RunOnceScheduler(async () => {
			const current = ++revision;
			let status = this.runtimeStatus;
			if (!status) {
				try {
					status = await inspectLocalChatRuntime(this.configuration.getValue<string>(LocalModelLlamaServerPathSettingId), this.runtimeRoot);
				} catch (error) {
					status = { phase: 'error', message: toErrorMessage(error), retry: false };
				}
			}
			if (store.isDisposed || current !== revision) {
				return;
			}
			if (!equals(previous, status)) {
				previous = status;
				change.fire(status);
			}
			if (!store.isDisposed && !this.runtimeStatus) {
				scheduler.schedule(15000);
			}
		}, 0));
		const change = store.add(new Emitter<LocalChatRuntimeStatus>({
			onDidAddFirstListener: () => scheduler.schedule(),
			onDidRemoveLastListener: () => this.inferenceMonitors.deleteAndDispose(store)
		}));
		store.add(this.runtimeChange.event(() => {
			revision++;
			scheduler.schedule();
		}));
		return change.event;
	}

	onDynamicInferenceStatus(id: string): Event<LocalChatInferenceStatus> {
		const store = new DisposableStore();
		this.inferenceMonitors.add(store);
		const signal = abortOnDispose(store);
		let previous: LocalChatInferenceStatus | undefined;
		// Don't probe /slots while the router is stopping its worker. A transient
		// failure would replace the confirmed unloaded state with "Status unavailable".
		const scheduler = store.add(new RunOnceScheduler(() => this.routerQueue.queue(async () => {
			if (store.isDisposed) {
				return;
			}
			const router = this.router.value;
			let status: LocalChatInferenceStatus = { phase: 'unavailable' };
			if (router && this.endpoint?.ids.includes(id)) {
				try {
					status = await router.getInferenceStatus(id, signal);
				} catch (error) {
					if (!signal.aborted && previous?.phase !== 'unavailable') {
						this.log.debug('[LocalChatModels] Could not read inference status', toErrorMessage(error));
					}
				}
			}
			if (store.isDisposed) {
				return;
			}
			if (router === this.router.value && !equals(previous, status)) {
				previous = status;
				change.fire(status);
			}
			if (!store.isDisposed) {
				const { phase } = status;
				const active = phase === 'loading' || phase === 'prefilling' || phase === 'decoding' || phase === 'busy';
				scheduler.schedule(active ? 300 : phase === 'unavailable' || phase === 'failed' ? 3000 : 1000);
			}
		}), 0));
		const change = store.add(new Emitter<LocalChatInferenceStatus>({
			onDidAddFirstListener: () => scheduler.schedule(),
			onDidRemoveLastListener: () => this.inferenceMonitors.deleteAndDispose(store)
		}));
		store.add(this.didUnload.event(modelId => {
			if (id === modelId && previous?.phase !== 'unloaded') {
				previous = { phase: 'unloaded' };
				change.fire(previous);
			}
		}));
		return change.event;
	}

	private getAdapters(): Promise<readonly IGpuAdapter[]> {
		return this.adapters ??= new GpuMemoryProbe(undefined, this.runner).probe({ signal: this.probeSignal }).then(({ result }) => result.adapters);
	}

	private async listDevices(binary: string) {
		const runtime = new LlamaCppRuntime({ storage: undefined, log: this.log, runner: this.runner, tempDir: this.environment.tmpDir.fsPath });
		return runtime.listDevices(binary, this.probeSignal);
	}

	private clearRuntime(status?: LocalChatRuntimeStatus): void {
		this.runtimeLifetime.clear();
		this.runtimeSetup = undefined;
		this.runtime = undefined;
		this.adapters = undefined;
		this.runtimeStatus = status;
		this.runtimeChange.fire();
	}

	private ensureRuntime(): Promise<ILocalChatRuntime> {
		if (!this.runtimeSetup) {
			const token = cancelOnDispose(this.runtimeLifetime);
			this.runtimeStatus = { phase: 'checking' };
			this.runtimeChange.fire();
			this.runtimeSetup = this.transfers.queue('llama.cpp', async () => {
				try {
					const runtime = await this.prepareRuntime(token);
					if (!token.isCancellationRequested) {
						this.runtimeStatus = { phase: 'ready', build: runtime.build };
						this.runtimeChange.fire();
					}
					return runtime;
				} catch (error) {
					if (!token.isCancellationRequested) {
						this.clearRuntime({ phase: 'error', message: toErrorMessage(error), retry: true });
					}
					throw error;
				}
			});
		}
		return this.runtimeSetup;
	}

	async installRuntime(): Promise<void> {
		const configuration = this.lastConfiguration;
		if (configuration?.ids.length && this.runtimeStatus?.phase === 'error') {
			await this.configure(configuration.ids, configuration.contextSizes, configuration.quantizations);
			return;
		}
		const setup = this.ensureRuntime();
		await setup;
		if (setup === this.runtimeSetup && !this.lastConfiguration?.ids.length) {
			this.clearRuntime();
		}
	}

	protected async prepareRuntime(token: CancellationToken): Promise<ILocalChatRuntime> {
		const binary = await prepareLocalChatRuntime(this.configuration.getValue<string>(LocalModelLlamaServerPathSettingId), {
			root: this.runtimeRoot,
			tempDir: this.environment.tmpDir.fsPath,
			http: this.http, runner: this.runner, log: this.log,
			onInstall: status => {
				if (!token.isCancellationRequested) {
					this.runtimeStatus = status;
					this.runtimeChange.fire();
					for (const id of this.lastConfiguration?.ids ?? []) {
						this.update({ id, phase: 'installingRuntime' });
					}
				}
			}
		}, token);
		const build = managedRuntimeBuild(this.runtimeRoot, binary);
		if (!this.isPc) {
			return { binary, build };
		}
		const [adapters, devices] = await Promise.all([this.getAdapters(), this.listDevices(binary)]);
		if (!devices) {
			throw new Error(localize('localChatModels.devicesFailed', "Could not list llama-server devices. Check your llama.cpp build and GPU drivers."));
		}
		return { binary, build, pc: selectLocalChatPc(this.totalBytes, adapters, devices) };
	}

	private async getPcInfo(): Promise<ILocalChatPc | undefined> {
		if (!this.isPc) {
			return undefined;
		}
		// Opening Settings alone must not execute an installed or configured llama-server.
		const runtime = this.runtime;
		if (!runtime?.pc) {
			return selectLocalChatPc(this.totalBytes, await this.getAdapters());
		}
		const { gpu } = runtime.pc;
		if (!gpu) {
			return runtime.pc;
		}
		const device = (await this.listDevices(runtime.binary))?.find(device => device.name === gpu.device && device.description === gpu.description);
		if (!device) {
			throw new Error(localize('localChatModels.deviceMissing', "llama-server no longer reports the selected GPU. Check your drivers and re-enable local models."));
		}
		return { ...runtime.pc, gpu: { ...gpu, freeBytes: Math.min(gpu.totalBytes, device.freeBytes) } };
	}

	async getDeviceInfo(): Promise<ILocalChatDeviceInfo> {
		const pc = await this.getPcInfo();
		const installedFiles: string[] = [];
		const estimates: Record<string, Record<number, number>> = {};
		for (const model of localChatModels) {
			for (const variant of model.variants) {
				const key = variant.files[0].relativePath;
				estimates[key] = Object.fromEntries(localChatContextSizes.map(size => [size, estimateLocalChatMemory(model, variant, size, pc)]));
				try {
					const stats = await Promise.all(variant.files.map(file => fs.stat(join(this.home, model.id, file.relativePath))));
					if (stats.every((stat, index) => stat.isFile() && stat.size === variant.files[index].sizeBytes)) {
						installedFiles.push(key);
					}
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code !== 'ENOENT' && code !== 'ENOTDIR') {
						throw error;
					}
				}
			}
		}
		const availableBytes = Math.min(this.totalBytes, isLinux ? process.availableMemory() : await readFreeSystemMemory(this.runner, process.platform));
		return { totalBytes: this.totalBytes, availableBytes, installedFiles, estimates, pc };
	}

	async configure(ids: readonly string[], contextSizes: Readonly<Record<string, number>>, quantizations: Readonly<Record<string, string>>): Promise<readonly ILocalChatModelStatus[]> {
		const version = ++this.configurationVersion;
		this.lastConfiguration = { ids, contextSizes, quantizations };
		let runtimeError: string | undefined;
		const needsRuntime = localChatModels.some(model => ids.includes(model.id) && model.variants.some(variant =>
			variant.quantization === quantizations[model.id] && (this.isPc || estimateLocalChatMemory(model, variant, contextSizes[model.id]) <= this.totalBytes)));
		if (!needsRuntime) {
			this.clearRuntime();
		} else if (!this.runtime) {
			try {
				const runtime = await this.ensureRuntime();
				if (version !== this.configurationVersion || this._store.isDisposed) {
					return [...this.statuses.values()];
				}
				this.runtime = runtime;
			} catch (error) {
				if (version !== this.configurationVersion || this._store.isDisposed) {
					return [...this.statuses.values()];
				}
				this.log.error('[LocalChatModels] Runtime setup failed', error);
				runtimeError = toErrorMessage(error);
			}
		}
		const pc = this.runtime?.pc;
		const { capacity } = localChatMemoryBudget(this.totalBytes, pc);
		let refresh = !this.router.value && this.verified.size > 0;
		for (const model of localChatModels) {
			const { id } = model;
			const enabled = ids.includes(id);
			const variant = enabled ? model.variants.find(candidate => candidate.quantization === quantizations[id]) : undefined;
			const context = localChatContextSize(contextSizes[id]);
			const tooLarge = variant && estimateLocalChatMemory(model, variant, context, pc) > capacity;
			if (this.requested.get(id) !== variant || tooLarge || runtimeError) {
				this.downloads.deleteAndDispose(id);
				this.requested.delete(id);
				refresh = this.verified.delete(id) || refresh;
			}
			if (!enabled) {
				if (this.statuses.has(id)) {
					this.update({ id, phase: 'off' });
				}
				continue;
			}
			if (!variant || runtimeError) {
				this.update({ id, phase: 'error', error: runtimeError ?? localize('localChatModels.unknownVariant', "Unknown model variant.") });
				continue;
			}
			if (tooLarge) {
				const smaller = smallerLocalChatContext(context, capacity, size => estimateLocalChatMemory(model, variant, size, pc));
				this.update({
					id, phase: 'error', suggestedContextSize: smaller,
					error: smaller ? localize('localChatModels.smallerContext', "Not enough memory at {0}K. Try {1}K context or a smaller variant.", context / 1024, smaller / 1024)
						: localize('localChatModels.tooLarge', "This variant exceeds device memory. Choose a smaller variant or context size.")
				});
				continue;
			}
			this.requested.set(id, variant);
			if (this.verified.has(id) && localChatContextSize(contextSizes[id]) !== localChatContextSize(this.contextSizes[id])) {
				refresh = true;
				this.update({ id, phase: 'starting' });
			} else if (!this.downloads.has(id)) {
				const store = new DisposableStore();
				this.downloads.set(id, store);
				this.update({ id, phase: 'downloading', percent: 0 });
				this.transfers.queue(id, () => this.download(id, variant, store));
			}
		}
		this.contextSizes = contextSizes;
		if (refresh) {
			if (this.endpoint) {
				this.endpoint = { ...this.endpoint, ids: this.endpoint.ids.filter(id => this.verified.has(id)) };
			}
			await this.refreshRouter();
		}
		return [...this.statuses.values()];
	}

	async getEndpoint(): Promise<ILocalChatEndpoint | undefined> {
		return this.endpoint;
	}

	unload(id: string): Promise<void> {
		return this.routerQueue.queue(async () => {
			const router = this.router.value;
			if (!router || !this.endpoint?.ids.includes(id) || !this.verified.has(id)) {
				throw new Error(localize('localChatModels.notAvailable', "The local model is no longer available."));
			}
			await router.unload(id);
			this.didUnload.fire(id);
		});
	}

	private update(status: ILocalChatModelStatus): void {
		status = { ...status, quantization: this.requested.get(status.id)?.quantization };
		const previous = this.statuses.get(status.id);
		if (!equals(previous, status)) {
			this.statuses.set(status.id, status);
			this.change.fire(status);
		}
	}

	private async download(id: string, variant: ILocalChatVariant, store: DisposableStore): Promise<void> {
		if (store.isDisposed) {
			return;
		}
		const dir = join(this.home, id);
		try {
			if (this.staleLocks.delete(id)) {
				await this.downloader.clearStaleLock(dir);
			}
			if (store.isDisposed) {
				return;
			}
			await this.downloader.download({
				modelId: id, targetDir: dir, familyDir: dir, signal: abortOnDispose(store),
				files: variant.files.map(file => ({ ...file, url: `https://huggingface.co/${variant.source}/${file.relativePath}` })),
				onProgress: progress => {
					if (!store.isDisposed && progress.phase !== 'placing') {
						this.update({ id, phase: progress.phase, percent: Math.floor(100 * progress.completedBytes / progress.totalBytes) });
					}
				}
			});
			if (!store.isDisposed) {
				this.verified.set(id, variant);
				this.update({ id, phase: 'starting' });
				this.refreshRouter();
			}
		} catch (error) {
			if (!store.isDisposed) {
				this.log.error('[LocalChatModels] Download failed', error);
				if (error instanceof LocalModelDownloadError && error.code === 'staleLock') {
					this.staleLocks.add(id);
				}
				const reason = error instanceof LocalModelDownloadError ? error.code : toErrorMessage(error);
				this.update({ id, phase: 'error', error: localize('localChatModels.downloadError', "Download failed ({0}). Turn off and on to retry.", reason) });
			}
		}
	}

	private refreshRouter(): Promise<void> {
		return this.routerQueue.queue(async () => {
			if (this._store.isDisposed || !this.verified.size || !this.runtime) {
				this.stopRouter();
				return;
			}
			const router: LocalChatRouter = this.router.value ??= new LocalChatRouter(this.home, this.environment.tmpDir.fsPath, this.log, error => this.failRouter(router, error));
			try {
				const { binary, pc } = this.runtime;
				const models = Array.from(this.verified, ([id, variant]) => ({ id, variant }));
				if (this.router.value !== router || !models.length) {
					return;
				}
				const endpoint = await router.serve(binary, models, this.contextSizes, pc);
				if (this.router.value === router) {
					const ids = models.filter(({ id, variant }) => this.verified.get(id) === variant).map(model => model.id);
					this.endpoint = { ...endpoint, ids };
					for (const id of ids) {
						this.update({ id, phase: 'available' });
					}
				}
			} catch (error) {
				this.failRouter(router, error);
			}
		});
	}

	private failRouter(router: LocalChatRouter, error: Error): void {
		if (this.router.value === router) {
			this.log.error('[LocalChatModels] Server failed', error);
			this.stopRouter();
			for (const id of this.verified.keys()) {
				this.update({ id, phase: 'error', error: toErrorMessage(error) });
			}
		}
	}

	private stopRouter(): void {
		this.endpoint = undefined;
		this.router.clear();
	}
}
