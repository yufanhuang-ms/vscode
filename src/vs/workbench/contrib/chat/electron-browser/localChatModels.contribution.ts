/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as aria from '../../../../base/browser/ui/aria/aria.js';
import { equals } from '../../../../base/common/arrays.js';
import { Sequencer } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { equals as objectsEqual } from '../../../../base/common/objects.js';
import { derived, observableFromEvent, observableValue } from '../../../../base/common/observable.js';
import { localize } from '../../../../nls.js';
import { getLocalModelSafetyDisclosure, LocalModelLlamaServerPathSettingId } from '../../../../platform/agentHost/common/localModel.js';
import { ChatAIDisabledSettingId } from '../../../../platform/chat/common/chatSettings.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope, Extensions, IConfigurationNode, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { registerSharedProcessRemoteService } from '../../../../platform/ipc/electron-browser/services.js';
import { ILocalChatModelsService, ILocalChatModelStatus, localChatContextSize, LocalChatInferenceStatus, localChatModels } from '../../../../platform/localChatModels/common/localChatModels.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IProgressService } from '../../../../platform/progress/common/progress.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { ChatEntitlementContextKeys, IChatEntitlementService } from '../../../services/chat/common/chatEntitlementService.js';
import { IWorkbenchExtensionEnablementService } from '../../../services/extensionManagement/common/extensionManagement.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { IExtensionsWorkbenchService } from '../../extensions/common/extensions.js';
import { settingInstallations } from '../../preferences/common/preferences.js';
import { ensureChatExtensionEnabled } from '../browser/chatManagement/chatModelSetup.js';
import { ILanguageModelsConfigurationService } from '../common/languageModelsConfiguration.js';
import { canSetUpLocalChatModels, isLocalChatGroup, localChatInferenceLabels, localChatSecretKey, updateLocalChatModelsConfiguration } from '../common/localChatModelsConfiguration.js';

registerSharedProcessRemoteService(ILocalChatModelsService, 'localChatModels');

const settings: IConfigurationNode = {
	id: 'chatSidebar',
	title: localize('localChatModels.chat', "Chat"),
	type: 'object',
	properties: Object.fromEntries(localChatModels.map((model, order) => [model.setting, {
		type: 'boolean', default: false, order, scope: ConfigurationScope.APPLICATION, ignoreSync: true,
		tags: ['usesOnlineServices'],
		markdownDescription: localize('localChatModels.description', "Enable Chat and download {0} ({1} GB) from Hugging Face to `~/.models`. Requires llama.cpp (`#{2}#`). Set effort and context size in the Chat model picker. Uncheck to hide this model without deleting its files. {3}", model.name, (model.files.reduce((sum, file) => sum + file.sizeBytes, 0) / 1e9).toFixed(1), LocalModelLlamaServerPathSettingId, getLocalModelSafetyDisclosure())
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

function getStatusText(status: ILocalChatModelStatus): string {
	switch (status.phase) {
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
	private readonly statuses = new Map(localChatModels.map(model => [model.id, observableValue(this, { text: getStatusText({ id: model.id, phase: 'off' }), ready: false, disabled: false })]));
	private selected: string[] = [];
	private readonly installed = new Set<string>();
	private contextSizes: Record<string, number> = {};
	private registered = false;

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
	) {
		super();
		for (const model of localChatModels) {
			settingInstallations.set(model.setting, { name: model.name, status: this.statuses.get(model.id)! });
			this._register(toDisposable(() => settingInstallations.delete(model.setting)));
		}
		localChatInferenceLabels.set(new Map(localChatModels.map(({ id }) => {
			const status = this.statuses.get(id)!;
			const label = observableFromEvent(this, service.onDynamicInferenceStatus(id), state => state && inferenceLabel(state));
			return [id, derived(this, reader => status.read(reader).ready ? label.read(reader) : undefined)];
		})), undefined);
		this._register(toDisposable(() => localChatInferenceLabels.set(undefined, undefined)));
		this._register(service.onDidChangeStatus(status => {
			if (!this.selected.includes(status.id)) {
				return;
			}
			this.showStatus(status);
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
		this.service.getInstalledModelIds().then(ids => {
			if (!this._store.isDisposed) {
				for (const id of ids) {
					this.installed.add(id);
				}
				this.refresh();
			}
		}, error => this.notifications.error(error));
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
		for (const [id, status] of this.statuses) {
			if (!selected.includes(id)) {
				const text = !allowed ? localize('localChatModels.unavailable', "Chat or custom models are disabled.")
					: this.installed.has(id) ? localize('localChatModels.installed', "Installed · Off") : getStatusText({ id, phase: 'off' });
				status.set({ text, ready: false, disabled: !allowed }, undefined);
			}
		}
		const preferences = this.models.getLanguageModelsProviderGroups().find(isLocalChatGroup)?.settings;
		const contextSizes = Object.fromEntries(selected.map(id => [id, localChatContextSize(preferences?.[id]?.contextSize)]));
		if (equals(this.selected, selected) && objectsEqual(this.contextSizes, contextSizes)) {
			return;
		}
		const removed = this.selected.some(id => !selected.includes(id));
		this.selected = selected;
		this.contextSizes = contextSizes;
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
		const statuses = await this.service.configure(selected, this.contextSizes);
		if (this.selected !== selected) {
			return;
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
		if (this.selected.includes(status.id)) {
			const state = this.statuses.get(status.id)!;
			if (status.phase === 'available') {
				this.installed.add(status.id);
				if (state.get().ready) {
					return;
				}
			}
			state.set({ text: getStatusText(status), ready: false, disabled: false }, undefined);
		}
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
