/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { cancelOnDispose } from '../../../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../../../base/common/errors.js';
import { Disposable, toDisposable } from '../../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../../base/common/uri.js';
import { localize } from '../../../../../../nls.js';
import { COPILOT_CLI_AGENT_PROVIDER_ID } from '../../../../../../platform/agentHost/common/agent.js';
import { IAgentHostService } from '../../../../../../platform/agentHost/common/agentService.js';
import { hasModelResponsesCapability, isModelHidden } from '../../../../../../platform/agentHost/common/meta/agentModelResponsesMeta.js';
import { CommandsRegistry } from '../../../../../../platform/commands/common/commands.js';
import { getLocalChatModel } from '../../../../../../platform/localChatModels/common/localChatModels.js';
import { INotificationService } from '../../../../../../platform/notification/common/notification.js';
import { IChatRequestVariableEntry, IGenericChatRequestVariableEntry } from '../../../common/attachments/chatVariableEntries.js';
import { IChatUtilityModelService } from '../../../common/chatUtilityModelService.js';
import { SessionType } from '../../../common/chatSessionsService.js';
import { ChatMessageRole, ILanguageModelChatMetadataAndIdentifier, ILanguageModelsService } from '../../../common/languageModels.js';
import { ChatInputNotificationActionKind, ChatInputNotificationSeverity, IChatInputNotificationService } from './chatInputNotificationService.js';

const planInstructions = `. Check it against the user's request and the actual workspace before executing:\n`;

/** Only the local Copilot host runs planner requests, even when the executor is a BYOK model. */
export function getCloudPlanModels(host: IAgentHostService, languageModels: ILanguageModelsService): ILanguageModelChatMetadataAndIdentifier[] {
	if (!host.createModelResponse || host.connectionAvailable?.get() === false) {
		return [];
	}
	const root = host.rootState.value;
	const agent = !(root instanceof Error) && root?.agents.find(candidate => candidate.provider === COPILOT_CLI_AGENT_PROVIDER_ID);
	if (!agent) {
		return [];
	}
	const models: ILanguageModelChatMetadataAndIdentifier[] = [];
	for (const model of agent.models) {
		if (model.policyState === 'disabled' || model.modelSourceId || isModelHidden(model) || !hasModelResponsesCapability(model)) {
			continue;
		}
		const identifier = `${SessionType.AgentHostCopilot}:${model.id}`;
		const metadata = languageModels.lookupLanguageModel(identifier);
		if (!metadata || metadata.isUserSelectable === false || metadata.isBYOK || metadata.byokModelIdentifier || languageModels.isModelHidden(identifier)) {
			continue;
		}
		// Model responses do not accept a chat's context configuration.
		models.push({ identifier, metadata: { ...metadata, configurationSchema: undefined } });
	}
	return models;
}

/** Restored agent host attachments keep the label and model text, but get a new ID. */
export function getLocalChatPlan(variables: readonly IChatRequestVariableEntry[]): { attachment: IGenericChatRequestVariableEntry; text: string } | undefined {
	for (const entry of variables) {
		if (entry.kind === 'generic' && typeof entry.value === 'string' && entry.value.startsWith('Suggested plan from ')) {
			const separator = entry.value.indexOf(planInstructions);
			if (separator !== -1) {
				return { attachment: entry, text: entry.value.slice(separator + planInstructions.length) };
			}
		}
	}
	return undefined;
}

/** A single tool-free request, separate from the local conversation and its attachments. */
export class LocalChatPlanner extends Disposable {
	private static _nextId = 0;
	private readonly _token = cancelOnDispose(this._store);

	constructor(
		private readonly _inputUri: URI,
		@IAgentHostService private readonly _host: IAgentHostService,
		@ILanguageModelsService private readonly _languageModels: ILanguageModelsService,
		@IChatUtilityModelService private readonly _utilityModels: IChatUtilityModelService,
		@IChatInputNotificationService private readonly _inputNotifications: IChatInputNotificationService,
		@INotificationService private readonly _notificationService: INotificationService,
	) {
		super();
	}

	async plan(query: string, model: ILanguageModelChatMetadataAndIdentifier | undefined, plannerId: string): Promise<IGenericChatRequestVariableEntry | undefined> {
		if (!model || !getLocalChatModel(model.metadata.byokModelIdentifier ?? model.identifier) || !query.trim()) {
			this._notificationService.warn(localize('localChatPlan.requiresPrompt', "Enter a message and select a VS Code local model to use cloud planning."));
			return undefined;
		}
		const planner = getCloudPlanModels(this._host, this._languageModels).find(candidate => candidate.metadata.id === plannerId);
		if (!planner) {
			this._notificationService.warn(localize('localChatPlan.unavailable', "The selected planning model is no longer available. Choose another cloud model and try again."));
			return undefined;
		}
		const plannerName = planner.metadata.name;
		const id = `localChatPlan.${LocalChatPlanner._nextId++}`;
		const commandId = `_chat.cancel.${id}`;
		this._register(CommandsRegistry.registerCommand(commandId, () => this.dispose()));
		this._register(toDisposable(() => this._inputNotifications.deleteNotification(id)));
		this._inputNotifications.setNotification({
			id,
			inputUri: this._inputUri,
			severity: ChatInputNotificationSeverity.Info,
			message: localize('localChatPlan.progressWithModel', "Planning with {0} before running {1} locally…", plannerName, model.metadata.name),
			description: undefined,
			busy: true,
			progress: {},
			actions: [{
				kind: ChatInputNotificationActionKind.Command,
				commandId,
				label: localize('localChatPlan.cancel', "Cancel"),
				primary: false,
				keepOpen: true,
			}],
			dismissible: false,
			autoDismissOnMessage: false,
		});
		try {
			const plan = await this._utilityModels.sendRequest({
				purpose: 'localChatPlan',
				model: { provider: COPILOT_CLI_AGENT_PROVIDER_ID, id: plannerId },
				messages: [
					{ role: ChatMessageRole.System, content: [{ type: 'text', value: 'Write a concise execution plan for a local coding agent in the user’s language. Give concrete steps, including how to verify the result. You cannot see files, attachments or history. Do not invent details or carry out the task. Return only the plan. Pay attention to clarity and completeness local agent model is small and weak, so you must emphasize details that could be neglected by small models.' }] },
					{ role: ChatMessageRole.User, content: [{ type: 'text', value: query }] },
				],
			}, this._token);
			if (this._token.isCancellationRequested) {
				return undefined;
			}
			if (!plan?.trim()) {
				throw new Error(localize('localChatPlan.emptyModel', "{0} did not return a plan.", plannerName));
			}
			return {
				kind: 'generic',
				id: 'localChatPlan',
				name: localize('localChatPlan.modelName', "{0} Plan", plannerName),
				value: `Suggested plan from ${plannerName}${planInstructions}${plan.trim()}`,
			};
		} catch (error) {
			if (!this._token.isCancellationRequested && !isCancellationError(error)) {
				this._notificationService.error(localize('localChatPlan.failed', "Cloud planning failed. Your message was not sent to the local model. {0}", error instanceof Error ? error.message : String(error)));
			}
			return undefined;
		}
	}
}
