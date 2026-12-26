/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import { ExtensionIdentifier } from '../../../../../platform/extensions/common/extensions.js';
import { IProductService } from '../../../../../platform/product/common/productService.js';
import { IProgressService, ProgressLocation } from '../../../../../platform/progress/common/progress.js';
import { EnablementState, IWorkbenchExtensionEnablementService } from '../../../../services/extensionManagement/common/extensionManagement.js';
import { IExtensionsWorkbenchService } from '../../../extensions/common/extensions.js';

/** Enable the provider for a user-initiated Add Models or local model setup. */
export async function ensureChatExtensionEnabled(
	productService: IProductService,
	extensionsWorkbenchService: IExtensionsWorkbenchService,
	extensionEnablementService: IWorkbenchExtensionEnablementService,
	progressService: IProgressService,
	canEnable?: () => boolean,
): Promise<void> {
	const chatExtensionId = productService.defaultChatAgent?.chatExtensionId;
	if (!chatExtensionId) {
		return;
	}

	const localExtensions = await extensionsWorkbenchService.queryLocal();
	const chatExtension = localExtensions.find(e => ExtensionIdentifier.equals(e.identifier.id, chatExtensionId));
	if (!chatExtension?.local || extensionEnablementService.isEnabled(chatExtension.local)) {
		return;
	}

	await progressService.withProgress(
		{ location: ProgressLocation.Window, title: localize('enableChatForByok', "Enabling AI features…") },
		async () => {
			if (canEnable && !canEnable()) {
				return;
			}
			await extensionsWorkbenchService.setEnablement([chatExtension], EnablementState.EnabledGlobally);
			await extensionsWorkbenchService.updateRunningExtensions(localize('enableChatForByokReason', "Enabling AI features"));
		}
	);
}
