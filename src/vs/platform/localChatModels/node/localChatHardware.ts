/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { constants, promises as fs } from 'fs';
import { dirname, posix, win32 } from '../../../base/common/path.js';
import { localize } from '../../../nls.js';
import { LocalModelLlamaServerPathSettingId } from '../../agentHost/common/localModel.js';
import { LLAMA_SERVER_HELP_OUTPUT_CAP_BYTES, LLAMA_SERVER_PROBE_TIMEOUT_MS } from '../../agentHost/node/copilot/localModelBridge/shim/constants.js';
import { LLAMA_DEFAULT_UBATCH } from '../../agentHost/node/copilot/localModelBridge/shim/gguf.js';
import { type IGpuAdapter, NVIDIA_VENDOR_ID } from '../../agentHost/node/copilot/localModelBridge/shim/gpuMemoryProbe.js';
import { buildProbeEnvironment, parseLlamaServerHelp, parseLlamaServerVersion } from '../../agentHost/node/copilot/localModelBridge/shim/llamaCppRuntime.js';
import type { IProcessRunner } from '../../agentHost/node/copilot/localModelBridge/shim/processRunner.js';
import { type ILlamaDevice, systemMemoryReserveBytes } from '../../agentHost/node/copilot/localModelBridge/shim/servingProfile.js';
import { type ILocalChatGpu, type ILocalChatPc } from '../common/localChatModels.js';

const MiB = 1024 ** 2;
const GiB = 1024 * MiB;

/** Check the router and fit options before committing to a multi-gigabyte download. */
export async function checkLocalChatServer(binary: string, tempDir: string, runner: IProcessRunner, signal: AbortSignal, required?: { build: number; exact: boolean }): Promise<void> {
	const options = {
		cwd: tempDir, env: buildProbeEnvironment(process.platform, process.env, dirname(binary), tempDir),
		timeoutMs: LLAMA_SERVER_PROBE_TIMEOUT_MS, maxOutputBytes: LLAMA_SERVER_HELP_OUTPUT_CAP_BYTES, signal
	};
	if (required) {
		const version = await runner.run(binary, ['--version'], options);
		signal.throwIfAborted();
		const actual = parseLlamaServerVersion(`${version.stdout}\n${version.stderr}`)?.build;
		if (version.exitCode !== 0 || actual === undefined || (required.exact ? actual !== required.build : actual < required.build)) {
			throw new Error(localize('localChatModels.wrongBuild', "Could not verify llama.cpp build b{0}.", required.build));
		}
	}
	const result = await runner.run(binary, ['--help'], options);
	signal.throwIfAborted();
	if (result.exitCode !== 0) {
		throw new Error(localize('localChatModels.probeFailed', "Could not run llama-server. Check {0} and your llama.cpp installation.", LocalModelLlamaServerPathSettingId));
	}
	const { flags } = parseLlamaServerHelp(`${result.stdout}\n${result.stderr}`);
	const missing = ['--models-dir', '--models-preset', '--models-max', '--device', '--n-gpu-layers', '--fit', '--fit-target', '--flash-attn', '--ubatch-size'].filter(flag => !flags.has(flag));
	if (missing.length) {
		throw new Error(localize('localChatModels.missingFlags', "Update llama.cpp. This llama-server is missing required options: {0}.", missing.join(', ')));
	}
}

/** Ignore relative PATH entries and never implicitly search the working directory or Windows shell wrappers. */
export function localChatServerCandidates(configured: string | undefined, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
	const windows = platform === 'win32';
	const path = windows ? win32 : posix;
	const absolute = (value: string) => windows ? /^[a-z]:[\\/]/i.test(value) : path.isAbsolute(value);
	const explicit = configured?.trim();
	if (explicit) {
		return absolute(explicit) ? [explicit] : [];
	}
	if (platform === 'darwin') {
		return ['/opt/homebrew/bin/llama-server', '/usr/local/bin/llama-server'];
	}
	if (!windows && platform !== 'linux') {
		return [];
	}
	const directories = (env.PATH ?? env.Path ?? '').split(path.delimiter);
	if (windows) {
		if (env.ProgramFiles) {
			directories.push(path.join(env.ProgramFiles, 'llama.cpp'));
		}
		if (env.LOCALAPPDATA) {
			directories.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
		}
	} else {
		directories.push('/usr/local/bin', '/usr/bin');
		if (env.HOME) {
			directories.push(path.join(env.HOME, '.local', 'bin'));
		}
	}
	return [...new Set(directories.filter(absolute).map(directory => path.join(directory, windows ? 'llama-server.exe' : 'llama-server')))];
}

export async function resolveServerPath(configured: string | undefined): Promise<string | undefined> {
	for (const candidate of localChatServerCandidates(configured, process.platform, process.env)) {
		try {
			let binary = candidate;
			let stat = await fs.stat(binary);
			if (process.platform === 'win32' && configured?.trim() && stat.isDirectory()) {
				binary = win32.join(candidate, 'llama-server.exe');
				stat = await fs.stat(binary);
			}
			if (stat.isFile()) {
				await fs.access(binary, constants.X_OK);
				return binary;
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== 'ENOENT' && code !== 'ENOTDIR' && (code !== 'EACCES' || configured?.trim())) {
				throw error;
			}
		}
	}
	if (configured?.trim()) {
		throw new Error(localize('localChatModels.path', "Set {0} to the absolute path of an existing llama-server executable, or clear it to enable automatic detection and installation.", LocalModelLlamaServerPathSettingId));
	}
	return undefined;
}

function matchAdapter(device: ILlamaDevice, adapters: readonly IGpuAdapter[]): IGpuAdapter | undefined {
	const description = device.description.trim().toLowerCase();
	const named = adapters.find(adapter => description && adapter.description.trim().toLowerCase() === description) ?? adapters.find(adapter => {
		const name = adapter.description.trim().toLowerCase();
		return name && description && (description.startsWith(name) || name.startsWith(description));
	});
	if (named) {
		return named;
	}
	// Linux DRM identifies cards by card number rather than marketing name.
	const vendor = device.backend === 'cuda' || /nvidia/i.test(description) ? NVIDIA_VENDOR_ID
		: device.backend === 'rocm' || /amd|radeon/i.test(description) ? 0x1002
			: /intel/i.test(description) ? 0x8086 : undefined;
	const candidates = adapters.filter(adapter => adapter.vendorId === vendor);
	const matching = candidates.filter(adapter => Math.abs(adapter.capacityBytes - device.totalBytes) < 256 * MiB);
	return matching.length === 1 ? matching[0] : undefined;
}

/** Prefer a single discrete GPU. Do not add the same card's CUDA and Vulkan views, or count UMA twice. */
export function selectLocalChatPc(totalBytes: number, adapters: readonly IGpuAdapter[], devices?: readonly ILlamaDevice[]): ILocalChatPc {
	const candidates = devices ? devices.map(device => ({ device, adapter: matchAdapter(device, adapters) }))
		: adapters.map(adapter => ({ device: undefined, adapter }));
	let gpu: ILocalChatGpu | undefined;
	for (const { device, adapter } of candidates) {
		const description = device?.description || adapter?.description || device?.name || '';
		// Linux arm64's MemTotal fallback isn't evidence of a physical GPU.
		if ((!device && adapter?.id === 'unified:gpu') || /\b(llvmpipe|lavapipe|swiftshader)\b/i.test(description)) {
			continue;
		}
		// Without a native match we can still offload, but cannot safely add the reported memory to RAM.
		const unifiedMemory = adapter?.unifiedMemory ?? true;
		const bytes = Math.min(device?.totalBytes ?? Infinity, adapter?.capacityBytes ?? Infinity, unifiedMemory ? totalBytes : Infinity);
		if (!Number.isSafeInteger(bytes) || bytes < 512 * MiB || (device && !/^[A-Za-z][A-Za-z0-9_]*\d+$/.test(device.name))) {
			continue;
		}
		const candidate: ILocalChatGpu = {
			device: device?.name, description, unifiedMemory, totalBytes: bytes,
			freeBytes: device && Math.min(bytes, device.freeBytes),
			// Keep display/driver headroom, scaling llama.cpp's 1 GiB default down on small cards.
			reserveMiB: Math.max(256, Math.min(1024, Math.ceil(bytes / (8 * MiB)))),
		};
		if (!gpu || (gpu.unifiedMemory && !unifiedMemory) || (gpu.unifiedMemory === unifiedMemory && (
			bytes > gpu.totalBytes || (bytes === gpu.totalBytes && (candidate.freeBytes ?? 0) > (gpu.freeBytes ?? 0))
		))) {
			gpu = candidate;
		}
	}
	// Bound the host's 8 GiB minimum reserve on smaller PCs.
	return { gpu, systemReserveBytes: Math.min(Math.ceil(totalBytes / 4), systemMemoryReserveBytes(totalBytes)), preview: !devices };
}

export function localChatUbatch(pc?: ILocalChatPc): number {
	return pc && (!pc.gpu || pc.gpu.totalBytes <= 8 * GiB) ? 256 : LLAMA_DEFAULT_UBATCH;
}

/** Let the loader place layers using the actual GGUF tensors and free VRAM at load time. */
export function localChatPcPreset(pc: ILocalChatPc): string[] {
	const gpu = pc.gpu;
	const placement = gpu?.device
		? [`device = ${gpu.device}`, 'n-gpu-layers = auto', 'fit = on', `fit-target = ${gpu.reserveMiB}`]
		: ['device = none', 'n-gpu-layers = 0', 'fit = off'];
	return [...placement, 'flash-attn = auto', `ubatch-size = ${localChatUbatch(pc)}`];
}
