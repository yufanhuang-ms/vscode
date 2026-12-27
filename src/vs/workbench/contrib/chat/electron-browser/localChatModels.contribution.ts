/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as aria from '../../../../base/browser/ui/aria/aria.js';
import { equals } from '../../../../base/common/arrays.js';
import { RunOnceScheduler, Sequencer } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { equals as objectsEqual } from '../../../../base/common/objects.js';
import { derived, derivedOpts, observableFromEvent, observableSignal, observableValue } from '../../../../base/common/observable.js';
import { isLinux, isWindows } from '../../../../base/common/platform.js';
import { localize } from '../../../../nls.js';
import { getLocalModelSafetyDisclosure, LocalModelLlamaServerPathSettingId } from '../../../../platform/agentHost/common/localModel.js';
import { ChatAIDisabledSettingId } from '../../../../platform/chat/common/chatSettings.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope, Extensions, IConfigurationNode, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { registerSharedProcessRemoteService } from '../../../../platform/ipc/electron-browser/services.js';
import { canUnloadLocalChatModel, ILocalChatDeviceInfo, ILocalChatModelsService, ILocalChatModelStatus, localChatContextSize, LocalChatInferenceStatus, localChatModels, LocalChatRuntimeStatus } from '../../../../platform/localChatModels/common/localChatModels.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IProgressService } from '../../../../platform/progress/common/progress.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { ChatEntitlementContextKeys, IChatEntitlementService } from '../../../services/chat/common/chatEntitlementService.js';
import { IWorkbenchExtensionEnablementService } from '../../../services/extensionManagement/common/extensionManagement.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { IExtensionsWorkbenchService } from '../../extensions/common/extensions.js';
import { ISettingInstallationPrerequisite, settingInstallations } from '../../preferences/common/preferences.js';
import { ensureChatExtensionEnabled } from '../browser/chatManagement/chatModelSetup.js';
import { ILanguageModelsConfigurationService } from '../common/languageModelsConfiguration.js';
import { applyLocalChatContextSuggestion, canSetUpLocalChatModels, getLocalChatVariantOptions, isLocalChatGroup, localChatInference, localChatSecretKey, updateLocalChatModelsConfiguration } from '../common/localChatModelsConfiguration.js';

registerSharedProcessRemoteService(ILocalChatModelsService, 'localChatModels');

const settings: IConfigurationNode = {
	id: 'chatSidebar',
	title: localize('localChatModels.chat', "Chat"),
	type: 'object',
	properties: Object.fromEntries(localChatModels.map((model, order) => [model.setting, {
		type: 'boolean', default: false, order, scope: ConfigurationScope.APPLICATION, ignoreSync: true,
		tags: ['usesOnlineServices'],
		markdownDescription: localize('localChatModels.description', "Enable {0} in Chat. VS Code uses `#{1}#` or a compatible local llama.cpp installation. Otherwise, it downloads and updates a verified build from GitHub on Apple silicon, Windows and Linux (glibc, x64 or Arm64). Models download from Hugging Face to `~/.models`. Switching variants or disabling the model keeps its files. {2}", model.name, LocalModelLlamaServerPathSettingId, getLocalModelSafetyDisclosure())
	}]))
};

function inferenceLabel(status: LocalChatInferenceStatus): string {
	switch (status.phase) {
		case 'unloaded': return localize('localChatModels.unloaded', "Unloaded");
		case 'loading': return localize('localChatModels.loading', "Loading");
		case 'sleeping': return localize('localChatModels.sleeping', "Sleeping");
		case 'idle': return localize('localChatModels.idle', "Idle");
		case 'prefilling':
			if (status.percent !== undefined) {
				return localize('localChatModels.prefillPercent', "Prefilling {0}%", status.percent);
			}
			return status.processedTokens !== undefined
				? localize('localChatModels.prefillTokens', "Prefilling {0} tokens", status.processedTokens.toLocaleString())
				: localize('localChatModels.prefilling', "Prefilling");
		case 'decoding': return localize('localChatModels.decoding', "Decoding");
		case 'busy': return localize('localChatModels.busy', "Busy");
		case 'failed': return localize('localChatModels.loadFailed', "Load failed");
		case 'unavailable': return localize('localChatModels.statusUnavailable', "Status unavailable");
	}
}

function runtimeLabel(status: LocalChatRuntimeStatus): { text: string; action?: string } {
	switch (status.phase) {
		case 'checking': return { text: localize('localChatModels.checkRuntime', "Checking llama.cpp…") };
		case 'configured': return { text: localize('localChatModels.configuredRuntime', "llama.cpp · Custom path detected") };
		case 'detected': return { text: localize('localChatModels.detectedRuntime', "llama.cpp · System installation detected") };
		case 'installed': return { text: localize('localChatModels.installedRuntime', "llama.cpp b{0} · Installed", status.build) };
		case 'missing': return {
			text: localize('localChatModels.missingRuntime', "llama.cpp b{0} · Not installed", status.build),
			action: localize('localChatModels.downloadEngine', "Download llama.cpp")
		};
		case 'unsupported': return { text: localize('localChatModels.unsupportedRuntime', "Automatic installation is unavailable. Install llama.cpp and set {0}.", LocalModelLlamaServerPathSettingId) };
		case 'downloading': return { text: localize('localChatModels.downloadRuntime', "Downloading llama.cpp b{0} · {1}%", status.build, status.percent) };
		case 'verifying': return { text: localize('localChatModels.verifyRuntime', "Verifying llama.cpp b{0}…", status.build) };
		case 'installing': return { text: localize('localChatModels.installRuntime', "Installing llama.cpp b{0}…", status.build) };
		case 'ready': return { text: status.build ? localize('localChatModels.readyBuild', "llama.cpp b{0} · Ready", status.build) : localize('localChatModels.readyRuntime', "llama.cpp · Ready") };
		case 'error': return { text: status.message, action: status.retry ? localize('localChatModels.retryRuntime', "Retry") : undefined };
	}
}

function getStatusText(status: ILocalChatModelStatus): string {
	switch (status.phase) {
		case 'installingRuntime': return localize('localChatModels.waitRuntime', "Waiting for llama.cpp…");
		case 'downloading': return localize('localChatModels.downloading', "Downloading {0}%", status.percent);
		case 'verifying': return localize('localChatModels.verifying', "Verifying {0}%", status.percent);
		case 'starting':
		case 'available': return localize('localChatModels.starting', "Configuring…");
		case 'off': return localize('localChatModels.off', "Off");
		case 'error': return status.error ?? localize('localChatModels.failed', "Setup failed");
	}
}

class LocalChatModelsContribution extends Disposable {
	static readonly ID = 'workbench.contrib.localChatModels';
	private readonly queue = new Sequencer();
	private readonly statuses = new Map(localChatModels.map(model => [String(model.id), observableValue(this, { text: getStatusText({ id: model.id, phase: 'off' }), ready: false, disabled: false })]));
	private selected: string[] = [];
	private readonly device = observableValue<ILocalChatDeviceInfo | undefined>(this, undefined);
	private readonly variantIndices = new Map(localChatModels.map(model => [model.id, observableValue(this, 0)]));
	private readonly contexts = new Map(localChatModels.map(model => [model.id, observableValue(this, localChatContextSize(undefined))]));
	private quantizations: Record<string, string> = {};
	private contextSizes: Record<string, number> = {};
	private registered = false;
	private readonly hardwareChanged = observableSignal(this);

	// All visible model rows share one memory sample. Stop sampling when the Settings rows are recycled.
	private readonly deviceMonitor = derived(this, reader => {
		this.hardwareChanged.read(reader);
		const lifetime = reader.store;
		let reportedError = false;
		const scheduler = lifetime.add(new RunOnceScheduler(async () => {
			try {
				const device = await this.service.getDeviceInfo();
				if (!lifetime.isDisposed) {
					reportedError = false;
					this.device.set(device, undefined);
					this.refresh();
				}
			} catch (error) {
				if (!lifetime.isDisposed && !reportedError) {
					reportedError = true;
					this.notifications.error(error);
				}
			}
			if (!lifetime.isDisposed) {
				scheduler.schedule(15000);
			}
		}, 0));
		scheduler.schedule();
		return this.device;
	});

	constructor(
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IChatEntitlementService private readonly chat: IChatEntitlementService,
		@IContextKeyService contextKeys: IContextKeyService,
		@ILocalChatModelsService private readonly service: ILocalChatModelsService,
		@ILanguageModelsConfigurationService private readonly models: ILanguageModelsConfigurationService,
		@IFileService private readonly files: IFileService,
		@ITextFileService private readonly textFiles: ITextFileService,
		@ISecretStorageService private readonly secrets: ISecretStorageService,
		@INotificationService private readonly notifications: INotificationService,
		@IProductService private readonly product: IProductService,
		@IExtensionsWorkbenchService private readonly extensions: IExtensionsWorkbenchService,
		@IWorkbenchExtensionEnablementService private readonly enablement: IWorkbenchExtensionEnablementService,
		@IProgressService private readonly progress: IProgressService,
		@IStorageService storage: IStorageService,
	) {
		super();
		const runtime = observableFromEvent(this, service.onDynamicRuntimeStatus(), status => status ?? { phase: 'checking' } as const);
		const prerequisite: ISettingInstallationPrerequisite = {
			name: localize('localChatModels.engine', "Inference Engine"),
			state: derivedOpts({ owner: this, equalsFn: objectsEqual }, reader => runtimeLabel(runtime.read(reader))),
			install: () => {
				if (this.canSetUp()) {
					this.service.installRuntime().catch(error => this.notifications.error(error));
				}
			}
		};
		for (const model of localChatModels) {
			const key = `chat.localModels.variant.${model.id}`;
			const index = this.variantIndices.get(model.id)!;
			const readSelection = () => {
				const stored = storage.get(key, StorageScope.APPLICATION, model.variants[0].quantization);
				index.set(Math.max(0, model.variants.findIndex(variant => variant.quantization === stored)), undefined);
			};
			readSelection();
			this._register(storage.onDidChangeValue(StorageScope.APPLICATION, key, this._store)(() => {
				readSelection();
				this.refresh();
			}));
			const state = derivedOpts({ owner: this, equalsFn: objectsEqual }, reader => {
				const device = this.deviceMonitor.read(reader).read(reader);
				return device && getLocalChatVariantOptions(model, index.read(reader), this.contexts.get(model.id)!.read(reader), device);
			});
			settingInstallations.set(model.setting, {
				name: model.name, status: this.statuses.get(model.id)!, prerequisite,
				variants: {
					state,
					select: selected => {
						if (this.canSetUp() && state.get()?.options[selected]?.isDisabled === false) {
							storage.store(key, model.variants[selected].quantization, StorageScope.APPLICATION, StorageTarget.MACHINE);
						}
					}
				}
			});
			this._register(toDisposable(() => settingInstallations.delete(model.setting)));
		}
		localChatInference.set(new Map(localChatModels.map(({ id, name }) => {
			const status = this.statuses.get(id)!;
			const inference = observableFromEvent(this, service.onDynamicInferenceStatus(id), state => state);
			const unloading = observableValue(this, false);
			const unload = async () => {
				if (unloading.get() || !status.get().ready || !this.canSetUp()) {
					return;
				}
				unloading.set(true, undefined);
				try {
					await service.unload(id);
					aria.status(localize('localChatModels.unloadedAnnouncement', "{0} unloaded from memory.", name));
				} catch (error) {
					this.notifications.error(error);
				} finally {
					unloading.set(false, undefined);
				}
			};
			return [id, derived(this, reader => {
				const state = status.read(reader).ready && inference.read(reader);
				if (!state) {
					return undefined;
				}
				if (unloading.read(reader)) {
					return { label: localize('localChatModels.unloading', "Unloading…") };
				}
				return { label: inferenceLabel(state), unload: canUnloadLocalChatModel(state) ? unload : undefined };
			})];
		})), undefined);
		this._register(toDisposable(() => localChatInference.set(undefined, undefined)));
		this._register(service.onDidChangeStatus(status => {
			if (!this.selected.includes(status.id)) {
				return;
			}
			this.showStatus(status);
			if (status.suggestedContextSize && status.error) {
				this.offerSmallerContext(status.id, status.suggestedContextSize, status.error);
			}
			if (status.phase === 'available' || status.phase === 'error') {
				this.syncConfiguration();
			}
		}));
		this._register(configuration.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('chat.localModels') || e.affectsConfiguration(ChatAIDisabledSettingId)) {
				this.refresh();
			}
		}));
		this._register(chat.onDidChangeSentiment(() => this.refresh()));
		this._register(models.onDidChangeLanguageModelGroups(groups => {
			if (groups.some(isLocalChatGroup)) {
				this.refresh();
			}
		}));
		this._register(contextKeys.onDidChangeContext(e => {
			if (e.affectsSome(new Set([ChatEntitlementContextKeys.clientByokEnabled.key]))) {
				this.refresh();
			}
		}));
		this.refresh();
	}

	private refresh(): void {
		const visible = !this.chat.sentiment.hidden;
		if (this.registered !== visible) {
			this.registered = visible;
			Registry.as<IConfigurationRegistry>(Extensions.Configuration).updateConfigurations({ add: visible ? [settings] : [], remove: visible ? [] : [settings] });
		}
		const allowed = this.canSetUp();
		const selected = allowed ? localChatModels.filter(model => {
			const { applicationValue, userLocalValue } = this.configuration.inspect<boolean>(model.setting);
			return (applicationValue ?? userLocalValue) === true;
		}).map(model => model.id) : [];
		const preferences = this.models.getLanguageModelsProviderGroups().find(isLocalChatGroup)?.settings;
		const quantizations: Record<string, string> = {};
		const contextSizes: Record<string, number> = {};
		for (const model of localChatModels) {
			const { id } = model;
			const variant = model.variants[this.variantIndices.get(id)!.get()];
			const contextSize = localChatContextSize(preferences?.[id]?.contextSize);
			this.contexts.get(id)!.set(contextSize, undefined);
			if (selected.includes(id)) {
				quantizations[id] = variant.quantization;
				contextSizes[id] = contextSize;
			} else {
				const installed = this.device.get()?.installedFiles.includes(variant.files[0].relativePath);
				const text = !allowed ? localize('localChatModels.unavailable', "Chat or custom models are disabled.")
					: installed ? localize('localChatModels.installed', "Installed · Off") : getStatusText({ id, phase: 'off' });
				this.statuses.get(id)!.set({ text, ready: false, disabled: !allowed }, undefined);
			}
		}
		if (equals(this.selected, selected) && objectsEqual(this.contextSizes, contextSizes) && objectsEqual(this.quantizations, quantizations)) {
			return;
		}
		const removed = this.selected.some(id => this.quantizations[id] !== quantizations[id]);
		this.selected = selected;
		this.contextSizes = contextSizes;
		this.quantizations = quantizations;
		this.configure(selected, removed).catch(error => {
			if (this.selected !== selected) {
				return;
			}
			for (const id of selected) {
				this.showStatus({ id, phase: 'error', error: toErrorMessage(error) });
			}
			this.notifications.error(error);
		});
	}

	private canSetUp(): boolean {
		return !this.configuration.getValue<boolean>(ChatAIDisabledSettingId) && canSetUpLocalChatModels(this.chat.sentiment, this.chat.clientByokEnabled);
	}

	private async configure(selected: string[], removed: boolean): Promise<void> {
		await this.models.whenReady;
		if (this._store.isDisposed || this.selected !== selected) {
			return;
		}
		if (selected.length && this.chat.sentiment.disabled) {
			for (const id of selected) {
				this.showStatus({ id, phase: 'starting' });
			}
			const stillSelected = () => !this._store.isDisposed && this.selected === selected && this.canSetUp();
			await ensureChatExtensionEnabled(this.product, this.extensions, this.enablement, this.progress, stillSelected);
			if (!stillSelected()) {
				return;
			}
		}
		const statuses = await this.service.configure(selected, this.contextSizes, this.quantizations);
		if (this.selected !== selected) {
			return;
		}
		if (isWindows || isLinux) {
			this.hardwareChanged.trigger(undefined);
		}
		for (const status of statuses) {
			if (selected.includes(status.id)) {
				this.showStatus(status);
			}
		}
		if (removed || statuses.some(status => status.phase === 'available')) {
			this.syncConfiguration();
		}
	}

	private showStatus(status: ILocalChatModelStatus): void {
		if (this.selected.includes(status.id) && (!status.quantization || status.quantization === this.quantizations[status.id])) {
			const state = this.statuses.get(status.id)!;
			if (status.phase === 'available') {
				const variant = localChatModels.find(model => model.id === status.id)?.variants.find(candidate => candidate.quantization === status.quantization);
				const file = variant?.files[0].relativePath;
				const device = this.device.get();
				if (device && file && !device.installedFiles.includes(file)) {
					this.device.set({ ...device, installedFiles: [...device.installedFiles, file] }, undefined);
				}
				if (state.get().ready) {
					return;
				}
			}
			state.set({ text: getStatusText(status), ready: false, disabled: false }, undefined);
		}
	}

	private offerSmallerContext(id: string, suggested: number, error: string): void {
		const previous = this.contextSizes[id];
		const quantization = this.quantizations[id];
		const model = localChatModels.find(model => model.id === id)!;
		this.notifications.prompt(Severity.Warning, localize('localChatModels.contextWarning', "{0}: {1}", model.name, error), [{
			label: localize('localChatModels.useContext', "Use {0}K Context", suggested / 1024),
			run: () => this.queue.queue(async () => {
				const resource = this.models.configurationFile;
				const file = await this.files.readFile(resource);
				if (this._store.isDisposed || !this.canSetUp() || this.quantizations[id] !== quantization || this.contextSizes[id] !== previous) {
					throw new Error(localize('localChatModels.selectionChanged', "The local model selection has changed. Check the current selection before retrying."));
				}
				if (this.textFiles.isDirty(resource)) {
					throw new Error(localize('localChatModels.dirty', "Save chatLanguageModels.json and toggle the local model to retry."));
				}
				const updated = applyLocalChatContextSuggestion(file.value.toString(), id, previous, suggested);
				await this.files.writeFile(resource, VSBuffer.fromString(updated), { etag: file.etag, mtime: file.mtime });
			}).catch(error => this.notifications.error(error))
		}]);
	}

	private syncConfiguration(): void {
		this.queue.queue(async () => {
			const selected = this.selected;
			const endpoint = selected.length ? await this.service.getEndpoint() : undefined;
			const ids = endpoint?.ids.filter(id => selected.includes(id)) ?? [];
			await this.models.whenReady;
			const resource = this.models.configurationFile;
			const file = await this.files.readFile(resource);
			if (this._store.isDisposed || this.selected !== selected) {
				return;
			}
			const text = file.value.toString();
			const updated = updateLocalChatModelsConfiguration(text, endpoint && { ...endpoint, ids });
			if (endpoint && ids.length && await this.secrets.get(localChatSecretKey) !== endpoint.apiKey) {
				await this.secrets.set(localChatSecretKey, endpoint.apiKey);
			}
			if (this._store.isDisposed || this.selected !== selected) {
				return;
			}
			if (updated !== text) {
				if (this.textFiles.isDirty(resource)) {
					throw new Error(localize('localChatModels.dirty', "Save chatLanguageModels.json and toggle the local model to retry."));
				}
				await this.files.writeFile(resource, VSBuffer.fromString(updated), { etag: file.etag, mtime: file.mtime });
			}
			if (!selected.length && this.selected === selected) {
				await this.secrets.delete(localChatSecretKey);
			}
			for (const model of localChatModels) {
				const status = this.statuses.get(model.id)!;
				if (ids.includes(model.id) && this.selected.includes(model.id) && !status.get().ready) {
					status.set({ text: localize('localChatModels.ready', "Ready"), ready: true, disabled: false }, undefined);
					aria.status(localize('localChatModels.readyAnnouncement', "{0} is ready.", model.name));
				}
			}
		}).catch(error => {
			for (const id of this.selected) {
				this.showStatus({ id, phase: 'error', error: toErrorMessage(error) });
			}
			this.notifications.error(error);
		});
	}
}

registerWorkbenchContribution2(LocalChatModelsContribution.ID, LocalChatModelsContribution, WorkbenchPhase.AfterRestored);
