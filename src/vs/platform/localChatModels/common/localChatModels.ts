/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../base/common/event.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';

export const localChatContextSizes = [32768, 65536, 131072, 262144];

export function localChatContextSize(value: unknown): number {
	return typeof value === 'number' && localChatContextSizes.includes(value) ? value : localChatContextSizes[0];
}

export const localChatModels = [
	{
		id: 'qwen4-35b-a3b',
		name: 'Qwen 4 35B',
		setting: 'chat.localModels.qwen4_35b',
		efforts: ['none', 'low', 'high', 'xhigh'],
		defaultEffort: 'high',
		source: 'unsloth/Qwen4-35B-A3B-GGUF/resolve/3260a77d6f04ad2a5b227b1915b6a1d148140fad/UD-Q4_K_M',
		files: [
			{ relativePath: 'Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf', sizeBytes: 23664328800, sha256: 'd37d19099ff3c2eebc58c0bea9e0919fb4a1a4697d61e6081660762489b5f433' },
			{ relativePath: 'Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf', sizeBytes: 11520258240, sha256: '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4' },
		]
	},
	{
		id: 'qwen3.8-27b',
		name: 'Qwen3.8-27B',
		setting: 'chat.localModels.qwen38_27b',
		efforts: ['none', 'low', 'medium', 'xhigh'],
		defaultEffort: 'xhigh',
		source: 'unsloth/Qwen3.8-27B-GGUF/resolve/4af51b3542f775b0a8e4b310bfb3f17e01c306c9',
		files: [
			{ relativePath: 'Qwen3.8-27B-UD-Q4_K_M.gguf', sizeBytes: 16564259744, sha256: '1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529' },
		]
	},
	{
		id: 'muse-glimmer-1.5-30b',
		name: 'Muse Glimmer 1.5',
		setting: 'chat.localModels.museGlimmer15',
		efforts: ['low', 'medium', 'high', 'xhigh'],
		defaultEffort: 'xhigh',
		source: 'unsloth/Muse-Glimmer-1.5-30B-GGUF/resolve/3fd47b689ebdc2e160b537717cae869a85e1811a',
		files: [
			{ relativePath: 'Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf', sizeBytes: 15686273120, sha256: '638bff03d01a73b9a6efb869f8044e629f42664e947d1fc41956cdc192d584fa' },
		]
	},
	{
		id: 'inkling-2-mini',
		name: 'Inkling 2 Mini',
		setting: 'chat.localModels.inkling2Mini',
		efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
		defaultEffort: 'high',
		source: 'unsloth/Inkling-2-Mini-GGUF/resolve/8078d149286eec7193795413b9e0643da6d11fa1',
		files: [
			{ relativePath: 'Inkling-2-Mini-UD-Q4_K_M.gguf', sizeBytes: 16610544608, sha256: '78fcedcf93c5d1bfe83e225513b71392bb52259be0eaa5f8899c856a2e5834ae' },
		]
	}
];

export interface ILocalChatModelStatus {
	readonly id: string;
	readonly phase: 'downloading' | 'verifying' | 'starting' | 'available' | 'error' | 'off';
	readonly percent?: number;
	readonly error?: string;
}

export type LocalChatInferenceStatus =
	| { readonly phase: 'unloaded' | 'loading' | 'sleeping' | 'idle' | 'decoding' | 'busy' | 'failed' | 'unavailable' }
	| { readonly phase: 'prefilling'; readonly percent?: number; readonly processedTokens?: number };

export interface ILocalChatEndpoint {
	readonly url: string;
	readonly apiKey: string;
	readonly ids: readonly string[];
	readonly contextSizes: Readonly<Record<string, number>>;
}

export const ILocalChatModelsService = createDecorator<ILocalChatModelsService>('localChatModels');

export interface ILocalChatModelsService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeStatus: Event<ILocalChatModelStatus>;
	onDynamicInferenceStatus(id: string): Event<LocalChatInferenceStatus>;
	getInstalledModelIds(): Promise<readonly string[]>;
	configure(ids: readonly string[], contextSizes: Readonly<Record<string, number>>): Promise<readonly ILocalChatModelStatus[]>;
	getEndpoint(): Promise<ILocalChatEndpoint | undefined>;
}
