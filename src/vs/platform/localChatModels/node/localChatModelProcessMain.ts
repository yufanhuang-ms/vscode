/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import { join } from '../../../base/common/path.js';
import { NodeProcessControl } from '../../agentHost/node/copilot/localModelBridge/shim/processRunner.js';

/** The IPC pipe is owned by the shared process, not any individual workbench window. */
function run(): void {
	if (!process.connected) {
		return;
	}

	const [directory, binary, ...args] = process.argv.slice(2);
	const preset = join(directory, 'models.ini');
	delete process.env.ELECTRON_RUN_AS_NODE;
	const router = spawn(binary, [...args, '--models-dir', directory, '--models-preset', preset], {
		// On POSIX the router must lead its own group for terminateTree to include its workers.
		detached: process.platform !== 'win32',
		windowsHide: true,
		stdio: ['ignore', 'inherit', 'ignore'],
	});

	let stopping = false;
	const stop = async () => {
		if (stopping || !router.pid || router.exitCode !== null || router.signalCode !== null) {
			return;
		}
		stopping = true;
		if (!await new NodeProcessControl().terminateTree(router.pid)) {
			console.error('Failed to terminate the local model server process tree.');
			process.exitCode = 1;
		}
	};

	process.once('disconnect', stop);
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
	router.on('error', error => {
		console.error('Failed to start the local model server:', error.message);
		process.exitCode = 1;
	});
	router.once('close', async code => {
		if (!stopping) {
			process.exitCode = code ?? 1;
		}
		try {
			await fs.unlink(preset);
			await fs.rmdir(directory);
		} catch (error) {
			console.error('Failed to remove the local model server preset:', error);
		}
		if (process.connected) {
			process.disconnect();
		}
	});
}

run();
