/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { parse, ParseError } from '../../../../base/common/json.js';
import { applyEdits, setProperty } from '../../../../base/common/jsonEdit.js';
import { equals } from '../../../../base/common/objects.js';
import { IObservable, observableValue } from '../../../../base/common/observable.js';
import { localize } from '../../../../nls.js';
import { resolveModelTokenLimits } from '../../../../platform/agentHost/common/byokModelTokenLimits.js';
import { ByteSize } from '../../../../platform/files/common/files.js';
import { ILocalChatDeviceInfo, ILocalChatEndpoint, localChatContextSize, localChatContextSizes, localChatMemoryBudget, LocalChatModel, localChatModelGroup as name, localChatModels, localChatModelVendor as vendor, smallerLocalChatContext, variantDownloadBytes } from '../../../../platform/localChatModels/common/localChatModels.js';
import type { IChatSentiment } from '../../../services/chat/common/chatEntitlementService.js';
import type { ISettingInstallationVariants } from '../../preferences/common/preferences.js';
import type { ILanguageModelChatMetadata, ILanguageModelConfigurationSchema } from './languageModels.js';
import type { ILanguageModelsProviderGroup } from './languageModelsConfiguration.js';

export const localChatSecretKey = 'chat.lm.secret.vscodeLocalModels';
const apiKey = `\${input:${localChatSecretKey}}`;

export interface ILocalChatInference {
	readonly label: string;
	readonly unload?: () => void;
}

/** Desktop supplies a lazy status stream and the currently available action for each managed model. */
export const localChatInference = observableValue<ReadonlyMap<string, IObservable<ILocalChatInference | undefined>> | undefined>('localChatInference', undefined);

export function getLocalChatVariantOptions(model: LocalChatModel, selected: number, contextSize: number, device: ILocalChatDeviceInfo): ISettingInstallationVariants {
	const ram = (bytes: number) => localize('localChatModels.gib', "{0} GiB", (bytes / ByteSize.GB).toLocaleString(undefined, { maximumFractionDigits: 1 }));
	const { pc } = device;
	const { capacity, available, gpuBytes } = localChatMemoryBudget(device.totalBytes, pc, device.availableBytes);
	const options = model.variants.map(variant => {
		const file = variant.files[0].relativePath;
		const installed = device.installedFiles.includes(file);
		const required = device.estimates[file][contextSize];
		const isDisabled = required > capacity;
		const fit = isDisabled ? localize('localChatModels.overCapacity', "Too large")
			: !pc ? localize('localChatModels.fits', "Fits")
				: !pc.gpu ? localize('localChatModels.cpu', "CPU")
					: required <= gpuBytes ? localize('localChatModels.gpu', "GPU") : localize('localChatModels.hybrid', "GPU + CPU");
		const smaller = isDisabled && smallerLocalChatContext(contextSize, capacity, size => device.estimates[file][size]);
		const description = localize('localChatModels.requirement', "Estimated {0} at {1}K context · {2}", ram(required), contextSize / 1024, fit);
		const text = localize('localChatModels.variant', "GGUF {0}-bit · {1} · {2} GB", variant.bits, variant.quantization, (variantDownloadBytes(variant) / 1e9).toLocaleString(undefined, { maximumFractionDigits: 1 }));
		return {
			text: installed ? localize('localChatModels.downloaded', "{0} · Installed", text) : text,
			decoratorRight: localize('localChatModels.fit', "{0} · {1}", ram(required), fit),
			description: smaller ? localize('localChatModels.tryContext', "{0}. Try {1}K context.", description, smaller / 1024) : description,
			isDisabled,
		};
	});
	const required = device.estimates[model.variants[selected].files[0].relativePath][contextSize];
	let summary = localize('localChatModels.memory', "RAM: {0} total · {1} available · {2}", ram(device.totalBytes), ram(device.availableBytes), options[selected].description);
	if (pc) {
		const gpu = pc.gpu;
		const graphics = !gpu ? localize('localChatModels.cpuOnly', "CPU only")
			: gpu.unifiedMemory ? localize('localChatModels.shared', "{0} · Shared memory", gpu.description)
				: gpu.freeBytes === undefined ? localize('localChatModels.vram', "{0} · {1} VRAM", gpu.description, ram(gpu.totalBytes))
					: localize('localChatModels.freeVram', "{0} · VRAM: {1} total · {2} available", gpu.description, ram(gpu.totalBytes), ram(gpu.freeBytes));
		summary = localize('localChatModels.pcMemory', "{0} · {1} · {2} usable after reserves", summary, graphics, ram(capacity));
		if (pc.preview) {
			summary = localize('localChatModels.preview', "{0}. GPU support is verified by llama-server when enabled.", summary);
		}
	}
	return {
		options, selected,
		summary: !options[selected].isDisabled && required > available
			? pc ? localize('localChatModels.lowMemory', "{0} · Low available memory", summary) : localize('localChatModels.tight', "{0} · Low free RAM", summary)
			: summary
	};
}

export function isLocalChatGroup(group: ILanguageModelsProviderGroup): boolean {
	return group.name === name && group.vendor === vendor && group.apiKey === apiKey;
}

export function withLocalChatContext(metadata: ILanguageModelChatMetadata): ILanguageModelChatMetadata {
	const schema: ILanguageModelConfigurationSchema = {
		...metadata.configurationSchema,
		properties: {
			...metadata.configurationSchema?.properties,
			contextSize: {
				type: 'number', group: 'tokens', title: localize('localChatModels.contextSize', "Context Size"),
				description: localize('localChatModels.contextDescription', "Changes the context window for this local model across chats. Larger windows use more memory."),
				default: localChatContextSizes[0], enum: localChatContextSizes,
				enumItemLabels: localChatContextSizes.map(size => `${size / 1024}K`),
			}
		}
	};
	return { ...metadata, configurationSchema: schema };
}

/** New profiles start with the built-in Chat extension disabled until the first model is added. */
export function canSetUpLocalChatModels(sentiment: IChatSentiment, clientByokEnabled: boolean): boolean {
	return clientByokEnabled && !sentiment.hidden && !sentiment.disabledInWorkspace && !sentiment.untrusted
		&& (!sentiment.disabled || (!!sentiment.installed && !sentiment.completed));
}

function readLocalChatGroup(text: string) {
	const errors: ParseError[] = [];
	const groups = parse(text, errors, { allowTrailingComma: true });
	if (errors.length || !Array.isArray(groups)) {
		throw new Error(localize('localChatModels.invalid', "Fix the errors in chatLanguageModels.json before configuring local models."));
	}
	const index = groups.findIndex(group => group?.vendor === vendor && group.name === name);
	const group = groups[index];
	if (group && (group.apiKey !== apiKey || !Array.isArray(group.models))) {
		throw new Error(localize('localChatModels.conflict', "A custom endpoint named '{0}' already exists. Rename it before configuring local models.", name));
	}
	return { group, index, options: { insertSpaces: false, tabSize: 4, eol: text.includes('\r\n') ? '\r\n' : '\n' } };
}

/** A rejected model is absent from the picker. Apply a confirmed suggestion only if the original choice is still current. */
export function applyLocalChatContextSuggestion(text: string, id: string, previous: number, suggested: number): string {
	const { group, index, options } = readLocalChatGroup(text);
	if (group?.settings?.[id]?.contextSize !== previous || suggested >= previous || !localChatContextSizes.includes(suggested)) {
		throw new Error(localize('localChatModels.contextChanged', "The model configuration has changed. Check the current context size before retrying."));
	}
	return applyEdits(text, setProperty(text, [index, 'settings', id, 'contextSize'], suggested, options));
}

/** Edit only the managed provider, preserving other providers, comments and user-added models. */
export function updateLocalChatModelsConfiguration(text: string, endpoint: ILocalChatEndpoint | undefined): string {
	const { group, index, options } = readLocalChatGroup(text);
	const models = endpoint ? localChatModels.filter(model => endpoint.ids.includes(model.id)).map(({ id, name, efforts, defaultEffort }) => ({
		id, name: localize('localChatModels.modelName', "{0} · {1}-bit", name, endpoint.modelBits[id]),
		url: endpoint.url, apiType: 'chat-completions', toolCalling: true, vision: false,
		...resolveModelTokenLimits({ contextWindow: localChatContextSize(endpoint.contextSizes[id]), maxOutputTokens: 8192 }),
		thinking: true, supportsReasoningEffort: efforts, defaultReasoningEffort: defaultEffort
	})) : [];
	if (!group) {
		return models.length ? applyEdits(text, setProperty(text, [-1], { name, vendor, apiKey, models }, options)) : text;
	}
	const otherModels = group.models.filter((entry: { id?: string }) => !localChatModels.some(model => model.id === entry?.id));
	const updated = [...otherModels, ...models];
	if (!updated.length && !group.settings) {
		return applyEdits(text, setProperty(text, [index], undefined, options));
	}
	return equals(group.models, updated) ? text : applyEdits(text, setProperty(text, [index, 'models'], updated, options));
}
