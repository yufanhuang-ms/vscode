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

export interface ILocalChatVariant {
	readonly bits: number;
	readonly quantization: string;
	readonly source: string;
	/** Bytes read on demand by llama.cpp when the backend supports lazy loading. */
	readonly lazyBytes?: number;
	readonly files: readonly { relativePath: string; sizeBytes: number; sha256: string }[];
}

const qwen4 = 'unsloth/Qwen4-35B-A3B-GGUF/resolve/3260a77d6f04ad2a5b227b1915b6a1d148140fad';
const qwen38 = 'unsloth/Qwen3.8-27B-GGUF/resolve/4af51b3542f775b0a8e4b310bfb3f17e01c306c9';
const muse = 'unsloth/Muse-Glimmer-1.5-30B-GGUF/resolve/3fd47b689ebdc2e160b537717cae869a85e1811a';
const inkling = 'AtomicChat/Inkling-2-Mini-GGUF/resolve/412917a4dbf42232b5366e00e5913926e63f2973';

function singleFile(source: string, name: string, bits: number, quantization: string, sizeBytes: number, sha256: string): ILocalChatVariant {
	return { source, bits, quantization, files: [{ relativePath: `${name}-${quantization}.gguf`, sizeBytes, sha256 }] };
}

function qwen4Variant(bits: number, quantization: string, firstBytes: number, firstHash: string, secondBytes: number, secondHash: string): ILocalChatVariant {
	const prefix = `Qwen4-35B-A3B-${quantization}`;
	return {
		source: `${qwen4}/${quantization}`, bits, quantization,
		// The second shard contains only per_layer_token_embd.weight (PLE).
		lazyBytes: secondBytes,
		files: [
			{ relativePath: `${prefix}-00001-of-00002.gguf`, sizeBytes: firstBytes, sha256: firstHash },
			{ relativePath: `${prefix}-00002-of-00002.gguf`, sizeBytes: secondBytes, sha256: secondHash },
		]
	};
}

export function variantDownloadBytes(variant: ILocalChatVariant): number {
	return variant.files.reduce((total, file) => total + file.sizeBytes, 0);
}

export const localChatModels = [
	{
		id: 'qwen4-35b-a3b',
		name: 'Qwen 4 35B',
		setting: 'chat.localModels.qwen4_35b',
		efforts: ['none', 'low', 'high', 'xhigh'],
		defaultEffort: 'high',
		variants: [
			qwen4Variant(4, 'UD-Q4_K_M', 23664328800, 'd37d19099ff3c2eebc58c0bea9e0919fb4a1a4697d61e6081660762489b5f433', 11520258240, '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4'),
			qwen4Variant(6, 'UD-Q6_K', 29186981984, '7a514ffeccea084e8e3713aac9b63f0df1d14c39b2aa806b845ae2645d4d550a', 21760487616, '537fac733dd303202d4d13e517fd27eb0726b4e6452a45ae6540fa5db067ba0e'),
			qwen4Variant(8, 'Q8_0', 38232743776, '6c05843b3969dfe5cddd363859390cbd3c945442feee71928c03a15ac539ba04', 21760487616, '537fac733dd303202d4d13e517fd27eb0726b4e6452a45ae6540fa5db067ba0e'),
		]
	},
	{
		id: 'qwen3.8-27b',
		name: 'Qwen3.8-27B',
		setting: 'chat.localModels.qwen38_27b',
		efforts: ['none', 'low', 'medium', 'xhigh'],
		defaultEffort: 'xhigh',
		variants: [
			singleFile(qwen38, 'Qwen3.8-27B', 4, 'UD-Q4_K_M', 16564259744, '1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529'),
			singleFile(qwen38, 'Qwen3.8-27B', 6, 'UD-Q6_K', 21980441504, '6cac55f876015d6d4b94b1656d23f79f424ac9b583652aedf0633dba116576a8'),
			singleFile(qwen38, 'Qwen3.8-27B', 8, 'Q8_0', 29047086048, 'a680f44a06920e5d689774823782006aa3acc8db95750323373b24139b67e348'),
		]
	},
	{
		id: 'muse-glimmer-1.5-30b',
		name: 'Muse Glimmer 1.5',
		setting: 'chat.localModels.museGlimmer15',
		efforts: ['low', 'medium', 'high', 'xhigh'],
		defaultEffort: 'xhigh',
		variants: [
			singleFile(muse, 'Muse-Glimmer-1.5-30B', 4, 'UD-Q4_K_XL', 15686273120, '638bff03d01a73b9a6efb869f8044e629f42664e947d1fc41956cdc192d584fa'),
			singleFile(muse, 'Muse-Glimmer-1.5-30B', 6, 'UD-Q6_K_XL', 26245435936, '0ebdc4f468f57a18a26afb9bb1d62cef9afb8d98d88c2dc669a6632412606bfc'),
			singleFile(muse, 'Muse-Glimmer-1.5-30B', 8, 'Q8_0', 29612982336, '3ecb6a111c87cd1ebf51898b2f5472d2d4faeb639ca9dfa058d34fac19a3e77f'),
		]
	},
	{
		id: 'inkling-2-mini',
		name: 'Inkling 2 Mini',
		setting: 'chat.localModels.inkling2Mini',
		efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
		defaultEffort: 'high',
		variants: [
			singleFile('unsloth/Inkling-2-Mini-GGUF/resolve/8078d149286eec7193795413b9e0643da6d11fa1', 'Inkling-2-Mini', 4, 'UD-Q4_K_M', 16610544608, '78fcedcf93c5d1bfe83e225513b71392bb52259be0eaa5f8899c856a2e5834ae'),
			singleFile(inkling, 'Inkling-2-Mini', 6, 'Q6_K', 23403247616, '3c2657ed35103b8b7313f4e3b02531f5a54601946d41648d3b0f0f23ca10b32a'),
			singleFile(inkling, 'Inkling-2-Mini', 8, 'Q8_0', 27736934144, '11672c705f0de2805fc6f67b0f185fd8417b40363641b26eb2654ad1216b45f8'),
		]
	}
] as const;

export type LocalChatModel = typeof localChatModels[number];

export const localChatModelVendor = 'customendpoint';
export const localChatModelGroup = 'VS Code Local Models';

/** The workbench endpoint and the agent host use the same provider-qualified selection ID. */
export function getLocalChatModel(identifier: string): LocalChatModel | undefined {
	const prefix = `${localChatModelVendor}/${localChatModelGroup}/`;
	if (identifier.startsWith(prefix)) {
		const id = identifier.slice(prefix.length);
		return localChatModels.find(model => model.id === id);
	}
	return undefined;
}

export function localChatModelId(identifier: string): string | undefined {
	return getLocalChatModel(identifier)?.id;
}

export interface ILocalChatGpu {
	/** Only a device reported by the installed llama-server can be bound in a preset. */
	readonly device?: string;
	readonly description: string;
	readonly unifiedMemory: boolean;
	readonly totalBytes: number;
	readonly freeBytes?: number;
	readonly reserveMiB: number;
}

export interface ILocalChatPc {
	readonly gpu?: ILocalChatGpu;
	readonly systemReserveBytes: number;
	/** Until a model is enabled, only the OS hardware inventory has been consulted. */
	readonly preview: boolean;
}

export interface ILocalChatDeviceInfo {
	readonly totalBytes: number;
	readonly availableBytes: number;
	readonly pc?: ILocalChatPc;
	readonly installedFiles: readonly string[];
	readonly estimates: Readonly<Record<string, Readonly<Record<number, number>>>>;
}

/** Capacity gates downloads. Transient pressure only affects the warning and llama.cpp's load-time fit. */
export function localChatMemoryBudget(totalBytes: number, pc?: ILocalChatPc, availableBytes = totalBytes) {
	const gpu = pc?.gpu;
	const margin = (gpu?.reserveMiB ?? 0) * 1024 ** 2;
	const gpuBytes = Math.max(0, (gpu?.totalBytes ?? 0) - margin);
	const ramBytes = Math.max(0, totalBytes - (pc?.systemReserveBytes ?? 0));
	const capacity = ramBytes + (gpu?.unifiedMemory ? 0 : gpuBytes);
	const available = Math.min(ramBytes, availableBytes) + (gpu?.unifiedMemory ? 0 : Math.max(0, (gpu?.freeBytes ?? gpu?.totalBytes ?? 0) - margin));
	return { capacity, available, gpuBytes: Math.min(capacity, gpuBytes) };
}

export function smallerLocalChatContext(contextSize: number, capacity: number, estimate: (size: number) => number): number | undefined {
	return localChatContextSizes.findLast(size => size < contextSize && estimate(size) <= capacity);
}

export interface ILocalChatModelStatus {
	readonly id: string;
	readonly quantization?: string;
	readonly phase: 'installingRuntime' | 'downloading' | 'verifying' | 'starting' | 'available' | 'error' | 'off';
	readonly percent?: number;
	readonly error?: string;
	readonly suggestedContextSize?: number;
}

export type LocalChatRuntimeProgress =
	| { readonly phase: 'verifying' | 'installing'; readonly build: number }
	| { readonly phase: 'downloading'; readonly build: number; readonly percent: number };

export type LocalChatRuntimeStatus =
	| LocalChatRuntimeProgress
	| { readonly phase: 'checking' | 'detected' | 'configured' | 'unsupported' }
	| { readonly phase: 'missing' | 'installed'; readonly build: number }
	| { readonly phase: 'ready'; readonly build?: number }
	| { readonly phase: 'error'; readonly message: string; readonly retry: boolean };

export type LocalChatInferenceStatus =
	| { readonly phase: 'unloaded' | 'loading' | 'sleeping' | 'idle' | 'decoding' | 'busy' | 'failed' | 'unavailable' }
	| { readonly phase: 'prefilling'; readonly percent?: number; readonly processedTokens?: number };

export function canUnloadLocalChatModel(status: LocalChatInferenceStatus): boolean {
	return status.phase === 'idle' || status.phase === 'sleeping';
}

export interface ILocalChatEndpoint {
	readonly url: string;
	readonly apiKey: string;
	readonly ids: readonly string[];
	/** Bit widths of the verified variants in the router preset, even when unloaded. */
	readonly modelBits: Readonly<Record<string, ILocalChatVariant['bits']>>;
	readonly contextSizes: Readonly<Record<string, number>>;
}

export const ILocalChatModelsService = createDecorator<ILocalChatModelsService>('localChatModels');

export interface ILocalChatModelsService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeStatus: Event<ILocalChatModelStatus>;
	onDynamicRuntimeStatus(): Event<LocalChatRuntimeStatus>;
	installRuntime(): Promise<void>;
	onDynamicInferenceStatus(id: string): Event<LocalChatInferenceStatus>;
	/** Release the resident worker, keeping the verified weights registered for the next request. */
	unload(id: string): Promise<void>;
	getDeviceInfo(): Promise<ILocalChatDeviceInfo>;
	configure(ids: readonly string[], contextSizes: Readonly<Record<string, number>>, quantizations: Readonly<Record<string, string>>): Promise<readonly ILocalChatModelStatus[]>;
	getEndpoint(): Promise<ILocalChatEndpoint | undefined>;
}
