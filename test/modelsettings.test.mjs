// 逐模型设置：解析、归一、真正进请求体。
//
// 这些测试钉住一条底线：面板上的开关必须真的改变发给上游的请求体。
// 一个"点了没反应"的开关比没有更糟。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WORKBUDDY_GATEWAY_HOME = mkdtempSync(join(tmpdir(), 'wbgw-ms-'));

const { normalizeCatalogModel, extractCatalogContext, isCatalogModelClientVisible } = await import('../src/upstream.js');
const {
  normalizeModelSetting, effectiveSettings, applyModelSettings, DEFAULT_MODEL_SETTINGS,
} = await import('../src/modelsettings.js');

const FLASH = normalizeCatalogModel({
  id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11',
  supportsImages: true, supportsToolCall: true, supportsReasoning: true, onlyReasoning: true,
  maxInputTokens: 1000000, maxOutputTokens: 128000,
  reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: true, summary: 'auto' },
  contextWindow: { defaultLength: 300000, supportedLengths: [300000, 600000, 1000000] },
});

const NO_DISABLE = normalizeCatalogModel({
  id: 'no-disable-model', name: 'NoDisable', maxInputTokens: 128000, maxOutputTokens: 32000,
  reasoning: { effort: 'high', summary: 'auto' },
});

test('目录解析：单数 effort 形态也要认（上游两种写法都有）', () => {
  // 实测 60 个模型里：19 个用 supportedEfforts 数组，13 个用单数 effort。
  // 只认数组会把单档模型误判成"不支持推理"，面板上显示「思考 不支持」——实际它有档位。
  assert.deepEqual(NO_DISABLE.reasoning.supportedEfforts, ['high'], '单数 effort 要转成一档数组');
  assert.equal(NO_DISABLE.reasoning.singleEffort, true);
  assert.equal(NO_DISABLE.reasoning.defaultEffort, 'high');
  // 数组形态不该被标成单档
  assert.equal(FLASH.reasoning.singleEffort, false);
});

test('目录解析：推理档位与上下文档位都读出来', () => {
  assert.deepEqual(FLASH.reasoning.supportedEfforts, ['low', 'high', 'max']);
  assert.equal(FLASH.reasoning.defaultEffort, 'high');
  assert.equal(FLASH.reasoning.canDisableThinking, true);
  assert.deepEqual(FLASH.contextLengths, [300000, 600000, 1000000]);
  assert.equal(FLASH.contextLengths[0], 300000);
  assert.deepEqual(FLASH.contextLengths, [300000, 600000, 1000000]);
  // 没声明任何档位字段的模型（只有 summary）才真的没有档位
  const bare = normalizeCatalogModel({ id: 'bare', reasoning: { summary: 'auto' } });
  assert.deepEqual(bare.reasoning.supportedEfforts, []);
  assert.equal(bare.reasoning.canDisableThinking, false);
  // 没有 contextWindow 时退回 maxInputTokens
  assert.deepEqual(NO_DISABLE.contextLengths, [128000]);
});

test('设置归一：只接受上游声明过的值', () => {
  // 上游支持 low/high/max，medium 不在其中 → 丢弃
  assert.equal(normalizeModelSetting({ reasoningEffort: 'medium' }, FLASH).reasoningEffort, null);
  assert.equal(normalizeModelSetting({ reasoningEffort: 'low' }, FLASH).reasoningEffort, 'low');
  // 模型不允许关思考时，这个开关必须被拒
  assert.equal(normalizeModelSetting({ disableThinking: true }, NO_DISABLE).disableThinking, false);
  assert.equal(normalizeModelSetting({ disableThinking: true }, FLASH).disableThinking, true);
  // 不在档位里的上下文长度丢弃
  assert.equal(normalizeModelSetting({ contextLength: 999 }, FLASH).contextLength, null);
  assert.equal(normalizeModelSetting({ contextLength: 600000 }, FLASH).contextLength, 600000);
});

test('生效值：没设置时 effectiveEffort 必须是 null（不思考），而不是上游声称的默认档', () => {
  // 实测：不传 reasoning_effort 时上游思考 0 token；
  // 目录里的 defaultEffort=high 只是建议值，不等于不传就按 high 跑。
  // 面板若把 high 显示成"当前生效"，会让用户误以为在思考。
  const snapshot = effectiveSettings([FLASH], {});
  const setting = snapshot.get('deepseek-v4.1-flash');
  assert.equal(setting.configured, false);
  assert.equal(setting.reasoningEffort, null);
  assert.equal(setting.effectiveEffort, null, '没设置 = 不思考');
  assert.equal(setting.upstreamDefaultEffort, 'high', '上游建议值单独暴露');
});

test('生效值：用户设置优先于上游默认', () => {
  const snapshot = effectiveSettings([FLASH], { 'deepseek-v4.1-flash': { enabled: true, reasoningEffort: 'max' } });
  const setting = snapshot.get('deepseek-v4.1-flash');
  assert.equal(setting.configured, true);
  assert.equal(setting.reasoningEffort, 'max');
  assert.equal(setting.effectiveEffort, 'max');
});

test('关闭思考时不再下发 effort 且 effectiveEffort 为 null', () => {
  const snapshot = effectiveSettings([FLASH], { 'deepseek-v4.1-flash': { reasoningEffort: 'max', disableThinking: true } });
  const setting = snapshot.get('deepseek-v4.1-flash');
  assert.equal(setting.effectiveEffort, null, '关思考后不该再声称有强度');

  const { body, applied } = applyModelSettings({ model: 'x' }, FLASH, setting);
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal('reasoning_effort' in body, false, '关思考不能同时带 effort，语义冲突');
  assert.deepEqual(applied, ['disableThinking']);
});

test('推理强度真的写进请求体', () => {
  const setting = normalizeModelSetting({ reasoningEffort: 'low' }, FLASH);
  const { body, applied } = applyModelSettings({ model: 'x' }, FLASH, setting);
  assert.equal(body.reasoning_effort, 'low');
  assert.deepEqual(applied, ['reasoning_effort=low']);
});

test('模型不支持推理时不写任何推理字段', () => {
  // 没有任何 reasoning 字段的模型
  const noReasoning = normalizeCatalogModel({ id: 'plain', maxInputTokens: 8000 });
  assert.equal(noReasoning.reasoning, null);
  const setting = normalizeModelSetting({ reasoningEffort: 'high', disableThinking: true }, noReasoning);
  const { body, applied } = applyModelSettings({ model: 'x' }, noReasoning, setting);
  assert.equal('reasoning_effort' in body, false);
  assert.equal('thinking' in body, false);
  assert.deepEqual(applied, []);
});

test('单档模型：只能选它那一档或关掉，不能传别的档位', () => {
  const setting = normalizeModelSetting({ reasoningEffort: 'low' }, NO_DISABLE);
  assert.equal(setting.reasoningEffort, null, 'low 不在该模型的档位里，必须丢弃');
  const ok = normalizeModelSetting({ reasoningEffort: 'high' }, NO_DISABLE);
  assert.equal(ok.reasoningEffort, 'high');
});

test('applyModelSettings 不改原对象', () => {
  const original = { model: 'x', messages: [] };
  const snapshot = effectiveSettings([FLASH], { 'deepseek-v4.1-flash': { reasoningEffort: 'max' } });
  applyModelSettings(original, FLASH, snapshot.get('deepseek-v4.1-flash'));
  assert.equal('reasoning_effort' in original, false);
});

test('默认设置是关闭的（避免刚装好就列出一堆模型）', () => {
  assert.equal(DEFAULT_MODEL_SETTINGS.enabled, false);
});

test('目录分类与可见性：按 agents / completion / 标签准确归类并过滤客户端可见模型', () => {
  const payload = {
    data: {
      agents: [
        {
          name: 'cli',
          tags: ['cli', 'default', 'model:craft'],
          models: ['deepseek-v4.1-flash', 'glm-5.3', 'hy4std'],
        },
        {
          name: 'other-experimental',
          tags: ['internal'],
          models: ['hidden-chat-model'],
        },
      ],
      completion: {
        jumpToHere: {
          model: 'codewise-jump',
          models: ['codewise-jump'],
        },
      },
    },
  };
  const ctx = extractCatalogContext(payload);
  assert.equal(ctx.agentModelIds.has('deepseek-v4.1-flash'), true);
  assert.equal(ctx.agentModelIds.has('glm-5.3'), true);
  assert.equal(ctx.agentModelIds.has('hy4std'), true);
  assert.equal(ctx.agentModelIds.has('hidden-chat-model'), false);
  assert.equal(ctx.completionModelIds.has('codewise-jump'), true);

  // 1. 客户端可见对话模型
  const chatVisible = normalizeCatalogModel({
    id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11',
    maxOutputTokens: 128000, supportsToolCall: true,
  }, ctx);
  assert.equal(chatVisible.category, 'chat');
  assert.equal(chatVisible.clientVisible, true);

  // 2. 不在 agentModelIds 里的历史对话模型（如旧 default-1.1 / 无 credits）
  const legacyChat = normalizeCatalogModel({
    id: 'default-1.1', name: 'Claude-3.7-Sonnet',
    maxOutputTokens: 8192, supportsToolCall: true,
  }, ctx);
  assert.equal(legacyChat.category, 'chat');
  assert.equal(legacyChat.clientVisible, false);

  // 3. 企业私有化标签（即便在 agents[0].models 中也归类为 internal 且不可见）
  const selfhost = normalizeCatalogModel({
    id: 'hy4std', name: 'Hy4', credits: 'x0.29', labels: ['enterprise:selfhost'],
    maxOutputTokens: 64000, supportsToolCall: true,
  }, ctx);
  assert.equal(selfhost.category, 'internal');
  assert.equal(selfhost.clientVisible, false);
  assert.deepEqual(selfhost.labels, ['enterprise:selfhost']);

  // 4. 内部实验命名
  const expInternal = normalizeCatalogModel({
    id: 'hy4dev1128a-exp1', name: 'Hy4', credits: 'x0.29',
    maxOutputTokens: 64000, supportsToolCall: true,
  }, ctx);
  assert.equal(expInternal.category, 'internal');
  assert.equal(expInternal.clientVisible, false);

  // 5. 补全模型（在 completionModelIds / codewise- / completion / 短输出无工具）
  const compJump = normalizeCatalogModel({
    id: 'codewise-jump', name: 'codewise-jump', maxOutputTokens: 256,
  }, ctx);
  assert.equal(compJump.category, 'completion');
  assert.equal(compJump.clientVisible, false);

  const compShort = normalizeCatalogModel({
    id: 'hunyuan-3b', name: 'hunyuan-3b', maxOutputTokens: 256, supportsToolCall: false,
  }, ctx);
  assert.equal(compShort.category, 'completion');
  assert.equal(compShort.clientVisible, false);

  const compName = normalizeCatalogModel({
    id: 'completion-gf', name: 'completion-gf', maxOutputTokens: 8192, supportsToolCall: true,
  }, ctx);
  assert.equal(compName.category, 'completion');
  assert.equal(compName.clientVisible, false);

  // 6. 生图/视频模型
  const videoModel = normalizeCatalogModel({
    id: 'kling-video-v3', name: 'Kling-Video-V3', videoGeneration: true, tags: ['text-to-video', 'image-to-video'],
  }, ctx);
  assert.equal(videoModel.category, 'media');
  assert.equal(videoModel.hasVideoGeneration, true);
  assert.equal(videoModel.clientVisible, false);

  const imageModel = normalizeCatalogModel({
    id: 'hunyuan-image-alpha', name: 'Hunyuan Image Alpha', tags: ['text-to-image'],
  }, ctx);
  assert.equal(imageModel.category, 'media');
  assert.equal(imageModel.clientVisible, false);

  // 7. 废弃/停用模型
  const disabledModel = normalizeCatalogModel({
    id: 'wb-lite', name: 'wb-lite', disabled: true,
  }, ctx);
  assert.equal(disabledModel.category, 'disabled');
  assert.equal(disabledModel.disabled, true);
  assert.equal(disabledModel.clientVisible, false);

  const deprecatedDesc = normalizeCatalogModel({
    id: 'old-chat', name: 'Old Chat', descriptionZh: '该模型已废弃，请迁移', credits: 'x0.1',
  }, ctx);
  assert.equal(deprecatedDesc.category, 'disabled');
  assert.equal(deprecatedDesc.clientVisible, false);
});

test('目录可见性兜底：上游未返回 agents 时按 craft 标签或 credits 判定，且兼容旧缓存对象', () => {
  const emptyCtx = extractCatalogContext({ data: { models: [] } });
  assert.equal(emptyCtx.agentModelIds.size, 0);

  const withCredits = normalizeCatalogModel({
    id: 'minimax-m4', name: 'MiniMax-M4', credits: 'x0.35', maxOutputTokens: 128000, supportsToolCall: true,
  }, emptyCtx);
  assert.equal(withCredits.category, 'chat');
  assert.equal(withCredits.clientVisible, true);

  const withCraft = normalizeCatalogModel({
    id: 'glm-5.3', name: 'GLM-5.3', tags: ['craft'], maxOutputTokens: 64000, supportsToolCall: true,
  }, emptyCtx);
  assert.equal(withCraft.category, 'chat');
  assert.equal(withCraft.clientVisible, true);

  const withoutCreditsOrCraft = normalizeCatalogModel({
    id: 'default-1.2', name: 'Claude-4.0-Sonnet', maxOutputTokens: 24000, supportsToolCall: true,
  }, emptyCtx);
  assert.equal(withoutCreditsOrCraft.category, 'chat');
  assert.equal(withoutCreditsOrCraft.clientVisible, false);

  // 兼容旧缓存对象（缺失 clientVisible）
  assert.equal(isCatalogModelClientVisible({ id: 'legacy-cached', name: 'Legacy' }), true);
  assert.equal(isCatalogModelClientVisible({ id: 'legacy-disabled', disabled: true }), false);
  assert.equal(isCatalogModelClientVisible({ id: 'legacy-media', category: 'media' }), false);
  assert.equal(isCatalogModelClientVisible({ id: 'explicit-false', clientVisible: false }), false);
});
