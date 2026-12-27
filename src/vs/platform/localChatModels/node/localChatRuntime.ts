/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { promises as fs } from 'fs';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { toErrorMessage } from '../../../base/common/errorMessage.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { join } from '../../../base/common/path.js';
import { detectLibcSync, type LibcFamily } from '../../../base/node/libc.js';
import { extract } from '../../../base/node/zip.js';
import { localize } from '../../../nls.js';
import { LocalModelLlamaServerPathSettingId } from '../../agentHost/common/localModel.js';
import { type ILocalModelHttpClient, isSafeModelFileName, LocalModelDownloadError, ModelDownloader } from '../../agentHost/node/copilot/localModelBridge/shim/downloader.js';
import type { IProcessRunner } from '../../agentHost/node/copilot/localModelBridge/shim/processRunner.js';
import type { ILogService } from '../../log/common/log.js';
import type { LocalChatRuntimeProgress, LocalChatRuntimeStatus } from '../common/localChatModels.js';
import { checkLocalChatServer, resolveServerPath } from './localChatHardware.js';

// ggml-org/llama.cpp v1.2.0 points to b13368. Update the build and release asset digests together.
const build = 13368;
const packages: Readonly<Record<string, { sizeBytes: number; sha256: string }>> = {
	'macos-arm64.tar.gz': { sizeBytes: 17629551, sha256: '615d610946ca893197d29d6fe4fced29db4a65aafc06c6883617902cdf8b066c' },
	'win-vulkan-x64.zip': { sizeBytes: 30696248, sha256: '77549767d85ad0fa04d8c5823394baad7b24ee032e2f444b065c65d51e125a07' },
	'win-vulkan-arm64.zip': { sizeBytes: 18888251, sha256: '2ec662c8493b390b331fd7ac5162a7841f8c41555422f30767326817c0947400' },
	'ubuntu-vulkan-x64.tar.gz': { sizeBytes: 29003767, sha256: 'cf3808175fe69d93f2b5283a9585638603cb61a7b4e6bb7e03fc2f8994ebddd5' },
	'ubuntu-vulkan-arm64.tar.gz': { sizeBytes: 24392530, sha256: 'fc115b1915440b027e787cbeb323afca71c79f461ac3e264f0df744b0c4f31be' },
};

interface IRuntimePackage {
	readonly build: number;
	readonly relativePath: string;
	readonly sizeBytes: number;
	readonly sha256: string;
}

export function localChatRuntimePackage(platform: NodeJS.Platform, arch: string, libc?: LibcFamily): IRuntimePackage | undefined {
	const suffix = platform === 'darwin' ? `macos-${arch}.tar.gz`
		: platform === 'win32' ? `win-vulkan-${arch}.zip`
			: platform === 'linux' && libc !== 'musl' ? `ubuntu-vulkan-${arch}.tar.gz` : undefined;
	if (!suffix || !packages[suffix]) {
		return undefined;
	}
	return { build, relativePath: `llama-b${build}-bin-${suffix}`, ...packages[suffix] };
}

interface IRuntimeOptions {
	readonly root: string;
	readonly tempDir: string;
	readonly http: ILocalModelHttpClient;
	readonly runner: IProcessRunner;
	readonly log: ILogService;
	readonly onInstall: (status: LocalChatRuntimeProgress) => void;
}

function runtimePaths(root: string, asset: IRuntimePackage) {
	const windows = asset.relativePath.endsWith('.zip');
	const executable = windows ? 'llama-server.exe' : 'llama-server';
	const directory = join(root, `${asset.relativePath}-${asset.sha256.slice(0, 12)}`);
	return { windows, executable, directory, binary: join(directory, executable) };
}

export function managedRuntimeBuild(root: string, binary: string): number | undefined {
	const asset = localChatRuntimePackage(process.platform, process.arch, detectLibcSync());
	return asset && runtimePaths(root, asset).binary === binary ? asset.build : undefined;
}

/** Settings can discover executables without running them or starting a transfer. */
export async function inspectLocalChatRuntime(configured: string | undefined, root: string, findServer = resolveServerPath): Promise<LocalChatRuntimeStatus> {
	if (await findServer(configured)) {
		return { phase: configured?.trim() ? 'configured' : 'detected' };
	}
	const asset = localChatRuntimePackage(process.platform, process.arch, detectLibcSync());
	if (!asset) {
		return { phase: 'unsupported' };
	}
	const { directory, binary } = runtimePaths(root, asset);
	try {
		if ((await fs.lstat(directory)).isDirectory() && (await fs.lstat(binary)).isFile()) {
			await fs.access(binary, fs.constants.X_OK);
			return { phase: 'installed', build };
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
			throw error;
		}
	}
	return { phase: 'missing', build };
}

export async function prepareLocalChatRuntime(configured: string | undefined, options: IRuntimeOptions, token: CancellationToken): Promise<string> {
	const lifetime = new DisposableStore();
	try {
		const signal = CancellationToken.toAbortSignal(token, lifetime);
		const binary = await resolveServerPath(configured);
		signal.throwIfAborted();
		const asset = localChatRuntimePackage(process.platform, process.arch, detectLibcSync());
		if (binary) {
			try {
				// A PATH installation must be recent enough for the pinned models. An explicit path is user-managed.
				const required = !configured?.trim() && asset ? { build, exact: false } : undefined;
				await checkLocalChatServer(binary, options.tempDir, options.runner, signal, required);
				return binary;
			} catch (error) {
				if (configured?.trim() || !asset || token.isCancellationRequested) {
					throw error;
				}
				options.log.warn('[LocalChatModels] Discovered llama-server is incompatible, installing managed runtime', error);
			}
		}
		if (!asset) {
			throw new Error(localize('localChatModels.noRuntime', "No automatic llama.cpp installation is available for this system. Install llama.cpp and set {0} to its llama-server.", LocalModelLlamaServerPathSettingId));
		}
		return await installLocalChatRuntime(asset, options, token);
	} finally {
		lifetime.dispose();
	}
}

async function extractRuntimeTar(archive: string, staging: string, build: number): Promise<void> {
	const tar = await import('tar');
	const prefix = `llama-b${build}/`;
	const links = new Map<string, string>();
	await tar.x({
		file: archive, cwd: staging, strip: 1, strict: true,
		filter: (path, entry) => {
			const name = path.slice(prefix.length);
			if (!path.startsWith(prefix) || !isSafeModelFileName(name) || !(entry instanceof tar.ReadEntry)) {
				return false;
			}
			// node-tar rejects chained library links. Create only flat sibling links after all writes.
			if (entry.type === 'SymbolicLink' && entry.linkpath && isSafeModelFileName(entry.linkpath)) {
				links.set(name, entry.linkpath);
			}
			return entry.type === 'File';
		}
	});
	for (const [name, target] of links) {
		await fs.symlink(target, join(staging, name));
	}
}

/** Publish a version only after verifying the archive, the executable and its adjacent libraries. */
export async function installLocalChatRuntime(asset: IRuntimePackage, options: IRuntimeOptions, token: CancellationToken): Promise<string> {
	const { root, log, runner, tempDir, http, onInstall } = options;
	const { relativePath, build } = asset;
	const { windows, executable, directory, binary } = runtimePaths(root, asset);
	const url = `https://github.com/ggml-org/llama.cpp/releases/download/b${build}/${relativePath}`;
	const lifetime = new DisposableStore();
	try {
		const signal = CancellationToken.toAbortSignal(token, lifetime);
		signal.throwIfAborted();
		const installed = await fs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'ENOENT') {
				throw error;
			}
			return undefined;
		});
		if (installed) {
			try {
				if (installed.isDirectory() && (await fs.lstat(binary)).isFile()) {
					await checkLocalChatServer(binary, tempDir, runner, signal, { build, exact: true });
					return binary;
				}
			} catch (error) {
				signal.throwIfAborted();
				log.warn('[LocalChatModels] Repairing incomplete llama.cpp installation', error);
			}
		}

		signal.throwIfAborted();
		const downloader = new ModelDownloader({
			http, log,
			isAllowedUrl: value => {
				const parsed = URL.parse(value);
				return value === url || (!!parsed && parsed.protocol === 'https:' && parsed.host === 'release-assets.githubusercontent.com' && !parsed.username && !parsed.password && !parsed.hash);
			}
		});
		onInstall({ phase: 'downloading', build, percent: 0 });
		const download = () => downloader.download({
			modelId: relativePath, files: [{ ...asset, url }], targetDir: root, familyDir: root, signal,
			onProgress: progress => onInstall(progress.phase === 'downloading'
				? { phase: 'downloading', build, percent: Math.floor(100 * progress.completedBytes / progress.totalBytes) }
				: { phase: progress.phase === 'verifying' ? 'verifying' : 'installing', build })
		});
		try {
			await download();
		} catch (error) {
			if (!(error instanceof LocalModelDownloadError) || error.code !== 'staleLock' || !await downloader.clearStaleLock(root)) {
				throw error;
			}
			await download();
		}
		signal.throwIfAborted();
		const archive = join(root, relativePath);
		const staging = await fs.mkdtemp(join(root, '.install-'));
		try {
			if (windows) {
				await extract(archive, staging, {}, token);
			} else {
				await extractRuntimeTar(archive, staging, build);
			}
			signal.throwIfAborted();
			await checkLocalChatServer(join(staging, executable), tempDir, runner, signal, { build, exact: true });
			if (installed) {
				await fs.rm(directory, { recursive: true, force: true });
			}
			await fs.rename(staging, directory);
		} finally {
			await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 });
		}
		await fs.unlink(archive).catch(error => log.warn('[LocalChatModels] Could not remove llama.cpp archive', error));
		return binary;
	} catch (error) {
		if (token.isCancellationRequested) {
			throw error;
		}
		const reason = error instanceof LocalModelDownloadError ? error.code : toErrorMessage(error);
		throw new Error(localize('localChatModels.installError', "Could not install llama.cpp b{0} ({1}). Turn the model off and on to retry, or set {2} to a compatible llama-server.", build, reason, LocalModelLlamaServerPathSettingId), { cause: error });
	} finally {
		lifetime.dispose();
	}
}
