/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { parse } from '../../../../../base/common/json.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { createTextModel } from '../../../../../editor/test/common/testTextModel.js';
import { localChatModels } from '../../../../../platform/localChatModels/common/localChatModels.js';
import { parseLanguageModelsProviderGroups } from '../../browser/languageModelsConfigurationService.js';
import { applyLocalChatContextSuggestion, canSetUpLocalChatModels, getLocalChatVariantOptions, updateLocalChatModelsConfiguration } from '../../common/localChatModelsConfiguration.js';

suite('LanguageModelsConfiguration', () => {
	const testDisposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('only variants exceeding total RAM are disabled, even when available RAM is low', () => {
		const model = localChatModels[0];
		const installedFiles = [model.variants[0].files[0].relativePath];
		const gib = 1024 ** 3;
		const estimates = Object.fromEntries(model.variants.map((variant, index) => [variant.files[0].relativePath, { 32768: [32, 48, 60][index] * gib }]));
		const device = { totalBytes: 48 * gib, availableBytes: 32 * gib, installedFiles, estimates };
		const states = model.variants.map((_, index) => getLocalChatVariantOptions(model, index, 32768, device));
		assert.deepStrictEqual(states.map(({ options, selected, summary }) => {
			const option = options[selected];
			return [option.text.includes('Installed'), option.decoratorRight, summary.includes('Low free RAM'), option.isDisabled];
		}), [
			[true, '32 GiB · Fits', false, false], [false, '48 GiB · Fits', true, false], [false, '60 GiB · Too large', false, true]
		]);
	});

	test('PC variants show GPU, hybrid and too large with a context suggestion; low free VRAM does not block downloads', () => {
		const model = localChatModels[0];
		const gib = 1024 ** 3;
		const estimates = Object.fromEntries(model.variants.map((variant, index) => [variant.files[0].relativePath, {
			32768: 16 * gib, 65536: 19 * gib, 131072: [7, 19, 20][index] * gib,
		}]));
		const pc = {
			preview: false, systemReserveBytes: 4 * gib,
			gpu: { device: 'CUDA0', description: 'NVIDIA RTX', totalBytes: 8 * gib, freeBytes: 2 * gib, reserveMiB: 1024, unifiedMemory: false },
		};
		const device = { totalBytes: 16 * gib, availableBytes: 8 * gib, installedFiles: [], estimates, pc };
		const { options, summary } = getLocalChatVariantOptions(model, 1, 131072, device);
		assert.deepStrictEqual({
			options: options.map(option => [option.decoratorRight, option.isDisabled]),
			recommendation: options[2].description,
			memory: summary.includes('VRAM: 8 GiB total · 2 GiB available'),
			pressure: summary.includes('Low available memory'),
		}, {
			options: [['7 GiB · GPU', false], ['19 GiB · GPU + CPU', false], ['20 GiB · Too large', true]],
			recommendation: 'Estimated 20 GiB at 128K context · Too large. Try 64K context.',
			memory: true, pressure: true,
		});
	});

	test('a confirmed smaller context edits only the rejected model and does not overwrite a later user choice', () => {
		const text = `[
			// Keep provider comments
			{"vendor":"customendpoint","name":"VS Code Local Models","apiKey":"\${input:chat.lm.secret.vscodeLocalModels}","models":[],
			"settings":{"inkling-2-mini":{"contextSize":262144,"reasoningEffort":"low"},"qwen3.8-27b":{"contextSize":262144}}}
		]`;
		const updated = applyLocalChatContextSuggestion(text, 'inkling-2-mini', 262144, 65536);
		assert.strictEqual(updated, text.replace('262144', '65536'));
		assert.throws(() => applyLocalChatContextSuggestion(updated, 'inkling-2-mini', 262144, 32768), /configuration has changed/);
	});

	test('first-run Chat disablement allows local model setup, unlike explicit opt-outs and BYOK restrictions', () => {
		const initial = { installed: true, disabled: true, completed: false };
		assert.deepStrictEqual({
			initial: canSetUpLocalChatModels(initial, true),
			disabledAfterSetup: canSetUpLocalChatModels({ ...initial, completed: true }, true),
			workspaceDisabled: canSetUpLocalChatModels({ ...initial, disabledInWorkspace: true }, true),
			hidden: canSetUpLocalChatModels({ ...initial, hidden: true }, true),
			restricted: canSetUpLocalChatModels(initial, false)
		}, { initial: true, disabledAfterSetup: false, workspaceDisabled: false, hidden: false, restricted: false });
	});

	test('local models register once, refresh the authenticated endpoint and preserve other providers', () => {
		const unrelated = { name: 'Personal', vendor: 'customendpoint', models: [{ id: 'other' }] };
		const original = `[\n// Keep this provider\n${JSON.stringify(unrelated)},\n]`;
		const endpoint = { ids: ['inkling-2-mini'], modelBits: { 'inkling-2-mini': 4 } as const, contextSizes: { 'inkling-2-mini': 131072 }, url: 'http://127.0.0.1:55300/v1/chat/completions', apiKey: 'not-for-json' };
		const first = updateLocalChatModelsConfiguration(original, endpoint);
		const next = { ...endpoint, ids: ['qwen4-35b-a3b', 'inkling-2-mini'], modelBits: { 'qwen4-35b-a3b': 6, 'inkling-2-mini': 8 } as const, url: 'http://127.0.0.1:55301/v1/chat/completions' };
		const updated = updateLocalChatModelsConfiguration(first, next);
		assert.deepStrictEqual({
			keepsComment: updated.includes('// Keep this provider'),
			firstName: parse(first)[1].models[0].name,
			credentialsInFile: updated.includes(endpoint.apiKey),
			idempotent: updateLocalChatModelsConfiguration(updated, next) === updated,
			providers: parse(updated),
			disabled: parse(updateLocalChatModelsConfiguration(updated, undefined))
		}, {
			keepsComment: true, firstName: 'Inkling 2 Mini · 4-bit', credentialsInFile: false, idempotent: true,
			providers: [unrelated, {
				vendor: 'customendpoint', name: 'VS Code Local Models', apiKey: '${input:chat.lm.secret.vscodeLocalModels}',
				models: [
					{ id: 'qwen4-35b-a3b', name: 'Qwen 4 35B · 6-bit', url: next.url, apiType: 'chat-completions', toolCalling: true, vision: false, contextWindow: 32768, maxInputTokens: 24576, maxOutputTokens: 8192, thinking: true, supportsReasoningEffort: ['none', 'low', 'high', 'xhigh'], defaultReasoningEffort: 'high' },
					{ id: 'inkling-2-mini', name: 'Inkling 2 Mini · 8-bit', url: next.url, apiType: 'chat-completions', toolCalling: true, vision: false, contextWindow: 131072, maxInputTokens: 122880, maxOutputTokens: 8192, thinking: true, supportsReasoningEffort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'high' }
				]
			}],
			disabled: [unrelated]
		});
	});

	test('unchecking one installed model preserves the other model and per-model preferences', () => {
		const endpoint = { ids: ['muse-glimmer-1.5-30b', 'inkling-2-mini'], modelBits: { 'muse-glimmer-1.5-30b': 6, 'inkling-2-mini': 4 } as const, contextSizes: { 'muse-glimmer-1.5-30b': 65536 }, url: 'http://127.0.0.1:55300/v1/chat/completions', apiKey: 'not-for-json' };
		const settings = { 'muse-glimmer-1.5-30b': { contextSize: 65536 } };
		const [group] = parse(updateLocalChatModelsConfiguration('[]', endpoint));
		const onlyInkling = updateLocalChatModelsConfiguration(JSON.stringify([{ ...group, settings }]), { ...endpoint, ids: ['inkling-2-mini'] });
		const restored = updateLocalChatModelsConfiguration(onlyInkling, endpoint);
		assert.deepStrictEqual([parse(onlyInkling), parse(restored)], [
			[{ ...group, settings, models: [group.models[1]] }],
			[{ ...group, settings }]
		]);
	});

	test('local models do not overwrite invalid files or similarly named user endpoints', () => {
		const endpoint = { ids: ['inkling-2-mini'], modelBits: { 'inkling-2-mini': 4 } as const, contextSizes: {}, url: 'http://127.0.0.1:55300/v1/chat/completions', apiKey: 'not-for-json' };
		for (const text of ['[', '{}', '[{"vendor":"customendpoint","name":"VS Code Local Models","models":[]}]']) {
			assert.throws(() => updateLocalChatModelsConfiguration(text, endpoint));
		}
	});

	test('parseLanguageModelsConfiguration - empty', () => {
		const model = testDisposables.add(createTextModel('[]'));
		const result = parseLanguageModelsProviderGroups(model);
		assert.deepStrictEqual(result, []);
	});

	test('parseLanguageModelsConfiguration - simple', () => {
		const content = JSON.stringify([{
			vendor: 'vendor',
			name: 'group',
			configurations: []
		}], null, '\t');
		const model = testDisposables.add(createTextModel(content));
		const result = parseLanguageModelsProviderGroups(model);

		assert.strictEqual(result.length, 1);
		assert.strictEqual(result[0].name, 'group');
		assert.strictEqual(result[0].vendor, 'vendor');
		assert.ok(result[0].range);
	});

	test('parseLanguageModelsConfiguration - with configuration range', () => {
		const content = `[
	{
		"vendor": "vendor",
		"name": "group",
		"configurations": [
			{
				"configuration": {
					"foo": "bar"
				}
			}
		]
	}
]`;
		const model = testDisposables.add(createTextModel(content));
		const result = parseLanguageModelsProviderGroups(model);

		const configurations = result[0].configurations as { configuration: Record<string, unknown> }[];
		const config = configurations[0].configuration;
		assert.deepStrictEqual(config, { foo: 'bar' });
	});

	test('parseLanguageModelsConfiguration - multiple vendors and groups', () => {
		const content = `[
	{ "vendor": "vendor1", "name": "g1", "configurations": [] },
	{ "vendor": "vendor1", "name": "g2", "configurations": [] },
	{ "vendor": "vendor2", "name": "g3", "configurations": [] }
]`;
		const model = testDisposables.add(createTextModel(content));
		const result = parseLanguageModelsProviderGroups(model);

		assert.strictEqual(result.length, 3);
		assert.strictEqual(result[0].name, 'g1');
		assert.strictEqual(result[0].vendor, 'vendor1');
		assert.strictEqual(result[1].name, 'g2');
		assert.strictEqual(result[1].vendor, 'vendor1');
		assert.strictEqual(result[2].name, 'g3');
		assert.strictEqual(result[2].vendor, 'vendor2');
	});

	test('parseLanguageModelsConfiguration - complex configuration values', () => {
		const content = `[
	{
		"vendor": "vendor",
		"name": "group",
		"configurations": [
			{
				"configuration": {
					"str": "value",
					"num": 123,
					"bool": true,
					"null": null,
					"arr": [1, 2],
					"obj": { "nested": "val" }
				}
			}
		]
	}
]`;
		const model = testDisposables.add(createTextModel(content));
		const result = parseLanguageModelsProviderGroups(model);

		const configurations = result[0]?.configurations as { configuration: Record<string, unknown> }[];
		const config = configurations[0].configuration;
		assert.strictEqual(config.str, 'value');
		assert.strictEqual(config.num, 123);
		assert.strictEqual(config.bool, true);
		assert.strictEqual(config.null, null);
		assert.deepStrictEqual(config.arr, [1, 2]);
		assert.deepStrictEqual(config.obj, { nested: 'val' });
	});

	test('parseLanguageModelsConfiguration - with comments', () => {
		const content = `[
	// This is a comment
	/* Block comment */
	{
		"vendor": "vendor",
		"name": "group",
		"configurations": []
	}
]`;
		const model = testDisposables.add(createTextModel(content));
		const result = parseLanguageModelsProviderGroups(model);

		assert.strictEqual(result.length, 1);
		assert.strictEqual(result[0].name, 'group');
		assert.strictEqual(result[0].vendor, 'vendor');
	});

	test('parseLanguageModelsConfiguration - __proto__ is an own data property', () => {
		const model = testDisposables.add(createTextModel('[{ "name": "group", "__proto__": { "vendor": "polluted" } }]'));
		const result = parseLanguageModelsProviderGroups(model);
		const group = result[0] as typeof result[0] & { __proto__: { vendor: string } };

		assert.deepStrictEqual({
			prototype: Object.getPrototypeOf(group),
			hasOwnProto: Object.hasOwn(group, '__proto__'),
			protoVendor: group.__proto__.vendor,
			vendor: group.vendor,
		}, {
			prototype: Object.prototype,
			hasOwnProto: true,
			protoVendor: 'polluted',
			vendor: undefined,
		});
	});

	test('parseLanguageModelsConfiguration - ranges', () => {
		const content = `[
	{
		"vendor": "vendor",
		"name": "g1",
		"configurations": []
	},
	{
		"vendor": "vendor",
		"name": "g2",
		"configurations": []
	}
]`;
		const model = testDisposables.add(createTextModel(content));
		const result = parseLanguageModelsProviderGroups(model);

		const g1 = result[0];
		const g2 = result[1];

		assert.ok(g1.range);
		assert.ok(g2.range);
		assert.strictEqual(g1.range.startLineNumber, 2);
		assert.strictEqual(g1.range.endLineNumber, 6);
		assert.strictEqual(g2.range.startLineNumber, 7);
		assert.strictEqual(g2.range.endLineNumber, 11);
	});

	test('parseLanguageModelsConfiguration - models range', () => {
		const content = `[
	{
		"vendor": "vendor",
		"name": "group",
		"models": [
			{ "id": "one" },
			{ "id": "two" }
		]
	}
]`;
		const model = testDisposables.add(createTextModel(content));
		const result = parseLanguageModelsProviderGroups(model);

		assert.deepStrictEqual({
			startLineNumber: result[0].modelsRange?.startLineNumber,
			endLineNumber: result[0].modelsRange?.endLineNumber
		}, {
			startLineNumber: 5,
			endLineNumber: 8
		});
	});

	test('parseLanguageModelsConfiguration - empty models range', () => {
		const content = JSON.stringify([{
			vendor: 'vendor',
			name: 'group',
			models: []
		}], null, '\t');
		const model = testDisposables.add(createTextModel(content));
		const result = parseLanguageModelsProviderGroups(model);

		assert.deepStrictEqual(result[0].modelsRange, {
			startLineNumber: 5,
			startColumn: 13,
			endLineNumber: 5,
			endColumn: 15
		});
	});
});
