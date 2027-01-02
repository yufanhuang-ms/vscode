/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../../../base/browser/dom.js';
import { Button } from '../../../../../../../base/browser/ui/button/button.js';
import { renderIcon } from '../../../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../../../../base/common/codicons.js';
import { Disposable } from '../../../../../../../base/common/lifecycle.js';
import { ISettableObservable, runOnChange } from '../../../../../../../base/common/observable.js';
import { localize } from '../../../../../../../nls.js';
import { IAgentHostService } from '../../../../../../../platform/agentHost/common/agentService.js';
import { IInstantiationService } from '../../../../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../../../platform/storage/common/storage.js';
import { ILanguageModelsService } from '../../../../common/languageModels.js';
import { LanguageModelPicker } from '../../../languageModels/languageModelPicker.js';
import { getCloudPlanModels } from '../localChatPlanner.js';

const preferredModelKey = 'chat.localChatPlan.preferredModel';

/** The preference survives a send; only an explicit click arms this input for one cloud request. */
export class CloudPlanPicker extends Disposable {
	private _picker: LanguageModelPicker | undefined;
	private _enabled = true;
	private _localModelName: string | undefined;

	constructor(
		private readonly _toggle: Button,
		private readonly _choose: Button,
		private readonly _selection: ISettableObservable<string | undefined>,
		private readonly _contextViewLayer: number | undefined,
		@IAgentHostService private readonly _host: IAgentHostService,
		@ILanguageModelsService private readonly _languageModels: ILanguageModelsService,
		@IStorageService private readonly _storage: IStorageService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
	) {
		super();
		_choose.element.appendChild(renderIcon(Codicon.chevronDownCompact));
		_choose.element.setAttribute('aria-haspopup', 'dialog');
		_choose.element.setAttribute('aria-expanded', 'false');
		this._register(_choose.onDidClick(event => {
			event?.stopPropagation();
			this._open();
		}));
		this._register(_toggle.onDidClick(event => {
			event?.stopPropagation();
			if (_selection.get()) {
				_selection.set(undefined, undefined);
			} else if (this._models().some(model => model.metadata.id === this._preferredId)) {
				_selection.set(this._preferredId, undefined);
			} else {
				this._open();
			}
		}));
		this._register(runOnChange(_selection, () => this._render()));
		this._register(_storage.onDidChangeValue(StorageScope.PROFILE, preferredModelKey, this._store)(() => this._render()));
		const refresh = () => {
			this._render();
			if (this._picker?.isVisible) {
				this._picker.refresh(this._models());
			}
		};
		this._register(_languageModels.onDidChangeLanguageModels(refresh));
		if (_host.connectionAvailable) {
			this._register(runOnChange(_host.connectionAvailable, refresh));
		}
	}

	private get _preferredId(): string {
		return this._storage.get(preferredModelKey, StorageScope.PROFILE, 'gpt-6.3-astra');
	}

	private _models() {
		return getCloudPlanModels(this._host, this._languageModels);
	}

	get width(): number {
		return this._toggle.element.offsetWidth + this._choose.element.offsetWidth;
	}

	setEnabled(enabled: boolean): void {
		this._enabled = enabled;
		this._render();
	}

	show(localModelName: string, enabled: boolean): void {
		if (this._localModelName === localModelName && this._enabled === enabled) {
			return;
		}
		this._localModelName = localModelName;
		this._toggle.element.style.display = this._choose.element.style.display = '';
		this.setEnabled(enabled);
	}

	hide(focusTarget: HTMLElement): void {
		if (!this._localModelName) {
			return;
		}
		this._localModelName = undefined;
		this._picker?.hide();
		if (this._toggle.hasFocus() || this._choose.hasFocus()) {
			focusTarget.focus();
		}
		this._toggle.element.style.display = this._choose.element.style.display = 'none';
		this._selection.set(undefined, undefined);
	}

	private _render(): void {
		if (!this._localModelName) {
			return;
		}
		const models = this._models();
		const selected = this._selection.get();
		const current = models.find(model => model.metadata.id === (selected ?? this._preferredId));
		const choose = current
			? localize('cloudPlan.chooseCurrent', "Choose Planning Model, Current: {0}", current.metadata.name)
			: localize('cloudPlan.choose', "Choose Planning Model");
		const unavailable = localize('cloudPlan.none', "No cloud models are available for planning.");
		const description = current
			? localize('cloudPlan.description', "Send only the next message text to {0} for planning. {1} runs the task locally. Attachments and history stay out of the planning request.", current.metadata.name, this._localModelName)
			: selected ? localize('cloudPlan.missing', "The selected planning model is unavailable. Turn off cloud planning or choose another model.")
				: models.length ? localize('cloudPlan.pickFirst', "Choose a cloud model to plan the next message.") : unavailable;
		this._toggle.enabled = this._enabled && (!!selected || models.length > 0);
		this._toggle.checked = !!selected;
		this._toggle.setAriaLabel(selected || current ? localize('cloudPlan.toggle', "Plan Next Message with {0}", current?.metadata.name ?? selected) : choose);
		this._toggle.element.ariaDescription = description;
		this._toggle.setTitle(description);
		dom.reset(this._toggle.element, renderIcon(selected ? Codicon.cloudUploadCompact : Codicon.cloudCompact));
		this._choose.enabled = this._enabled && models.length > 0;
		this._choose.setTitle(models.length ? choose : unavailable);
		this._choose.setAriaLabel(choose);
		this._choose.element.ariaDescription = models.length ? null : unavailable;
		if (!this._choose.enabled) {
			this._picker?.hide();
		}
	}

	private _open(): void {
		if (!this._picker) {
			this._picker = this._register(this._instantiationService.createInstance(LanguageModelPicker));
			this._register(this._picker.onDidHide(() => {
				this._choose.element.setAttribute('aria-expanded', 'false');
				const active = dom.getActiveElement(this._choose.element.ownerDocument);
				if (this._choose.element.isConnected && (!active || active === active.ownerDocument.body || active.closest('.chat-model-picker-widget'))) {
					this._choose.focus();
				}
			}));
		}
		const models = this._models();
		const currentId = this._selection.get() ?? this._preferredId;
		this._picker.show(this._choose.element, {
			models,
			selectedModelId: models.find(model => model.metadata.id === currentId)?.identifier,
			onSelect: (model, source) => {
				if (source === 'user' && this._enabled && this._localModelName && this._models().some(candidate => candidate.identifier === model.identifier)) {
					this._selection.set(model.metadata.id, undefined);
					this._storage.store(preferredModelKey, model.metadata.id, StorageScope.PROFILE, StorageTarget.MACHINE);
				}
			},
		}, undefined, false, this._contextViewLayer);
		this._choose.element.setAttribute('aria-expanded', String(this._picker.isVisible));
	}
}
