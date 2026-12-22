// Built-in Agent preset display copy registered under DSH's `settings.agentPreset`
// namespace so `ds-bot/src/client/agent-preset.js` (CreateBot, BotSettingsForm) resolves
// localized names and descriptions across English, Chinese, and supplemented locales.
export const BUILTIN_AGENT_PRESET_DICTS = {
  en: {
    presetStandardName: 'Standard mode',
    presetStandardDescription: 'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.',
    presetPtcName: 'PTC mode',
    presetPtcDescription: 'Includes all Standard mode capabilities. Better suited to tasks that call tools in batches and then filter, organize, deduplicate, count, or summarize the results.',
    presetMinimalName: 'Minimal mode',
    presetMinimalDescription: 'The agent uses a terminal and image reading, with context compaction. Useful for testing and comparing its basic performance.',
    presetCordisName: 'Creator mode',
    presetCordisDescription: 'Customize the engine through conversation. Write host plugins, tools, or custom modes; use Appearance or ui-plugins for desktop themes and UI.',
  },
  zh: {
    presetStandardName: '标准模式',
    presetStandardDescription: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
    presetPtcName: 'PTC 模式',
    presetPtcDescription: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
    presetMinimalName: '极简模式',
    presetMinimalDescription: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
    presetCordisName: '创造模式',
    presetCordisDescription: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',
  },
}

export function registerBuiltinPresetLocales(locale) {
  if (!locale || typeof locale.register !== 'function') return () => {}
  const offs = [
    locale.register('settings.agentPreset', 'en', BUILTIN_AGENT_PRESET_DICTS.en),
    locale.register('settings.agentPreset', 'zh', BUILTIN_AGENT_PRESET_DICTS.zh),
  ]
  return () => { for (const off of offs) if (typeof off === 'function') off() }
}
