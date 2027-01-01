// Lightweight display-name table for IM platforms so transcript rows (`ViaTag`) do not
// pull the full Settings form schema (`im-platforms.js`) into desktop cold-start JS.
export const IM_PLATFORM_NAMES = Object.freeze({
  telegram: 'Telegram',
  weixin: 'WeChat',
  feishu: 'Feishu / Lark',
  dingtalk: 'DingTalk',
  wecom: 'WeCom',
  qq: 'QQ',
  discord: 'Discord',
  slack: 'Slack',
})

export const imPlatformName = id => (typeof id === 'string' && Object.hasOwn(IM_PLATFORM_NAMES, id) ? IM_PLATFORM_NAMES[id] : undefined)
