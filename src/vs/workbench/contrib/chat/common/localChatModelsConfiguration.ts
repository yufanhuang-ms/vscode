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
import { ILocalChatEndpoint, localChatContextSize, localChatContextSizes, localChatModels } from '../../../../platform/localChatModels/common/localChatModels.js';
import type { IChatSentiment } from '../../../services/chat/common/chatEntitlementService.js';
import type { ILanguageModelChatMetadata, ILanguageModelConfigurationSchema } from './languageModels.js';
import type { ILanguageModelsProviderGroup } from './languageModelsConfiguration.js';

export const localChatSecretKey = 'chat.lm.secret.vscodeLocalModels';
const apiKey = `\${input:${localChatSecretKey}}`;
const name = 'VS Code Local Models';
const vendor = 'customendpoint';

/** Desktop supplies a lazy status stream for each managed model. */
export const localChatInferenceLabels = observableValue<ReadonlyMap<string, IObservable<string | undefined>> | undefined>('localChatInferenceLabels', undefined);

export function isLocalChatGroup(group: ILanguageModelsProviderGroup): boolean {
	return group.name === name && group.vendor === vendor && group.apiKey === apiKey;
}

/** The original custom endpoint and its agent-host copy share a single llama.cpp preset. */
export function localChatModelId(identifier: string): string | undefined {
	const prefix = `${vendor}/${name}/`;
	if (identifier.startsWith(prefix)) {
		const id = identifier.slice(prefix.length);
		return localChatModels.find(model => model.id === id)?.id;
	}
	return undefined;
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

/** Edit only the managed provider, preserving other providers, comments and user-added models. */
export function updateLocalChatModelsConfiguration(text: string, endpoint: ILocalChatEndpoint | undefined): string {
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

	const models = endpoint ? localChatModels.filter(model => endpoint.ids.includes(model.id)).map(({ id, name, efforts, defaultEffort }) => ({
		id, name, url: endpoint.url, apiType: 'chat-completions', toolCalling: true, vision: false,
		...resolveModelTokenLimits({ contextWindow: localChatContextSize(endpoint.contextSizes[id]), maxOutputTokens: 8192 }),
		thinking: true, supportsReasoningEffort: efforts, defaultReasoningEffort: defaultEffort
	})) : [];
	const options = { insertSpaces: false, tabSize: 4, eol: text.includes('\r\n') ? '\r\n' : '\n' };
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
