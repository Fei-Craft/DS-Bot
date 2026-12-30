import { LOCAL_AGENT_HOST_ERRORS as DESKTOP_LOCAL_AGENT_HOST_ERRORS, ZH as DESKTOP_ZH } from '../../../ds-bot/src/client/locales/zh.js'
import {
  extractFailureReason,
  FAILURE_SHORT_LABELS,
  isAuthLikeFailure,
  LOCAL_AGENT_HOST_REASON_CODES,
  PROVIDER_REASON_MAX,
  shouldShowProviderReason,
} from '../../../ds-bot/src/shared/failure-reason.js'

// Phone copy shares the desktop dictionary. Mobile-only strings have their own
// Chinese entries here; the English source stays the key, as on the desktop.
const ZH = DESKTOP_ZH as Record<string, string>
const LOCAL_AGENT_HOST_ZH = DESKTOP_LOCAL_AGENT_HOST_ERRORS as unknown as readonly (readonly [RegExp, string])[]
// Words the desktop uses in another sense (e.g. its "New" badge, "Light"
// motion, browser "Back", "Files" file tree, "View" noun, "Private" privacy,
// "Active" in-progress, "Blocked" task, "Month" noun, "Steps" to follow, etc.);
// the phone's own meaning wins for these.
export const MOBILE_SENSE = new Set([
  'Active',
  'Back',
  'Blocked',
  'Close side chat',
  'Everyone',
  'Files',
  'Instructions',
  'Light',
  'Month',
  'New',
  'Not installed',
  'Off',
  'On',
  'Private',
  'Question',
  'Side chat',
  'Status',
  'Steps',
  'System',
  'Team workspace',
  'Unknown',
  'Verified',
  'View',
])

export const MOBILE_ZH: Record<string, string> = {
  'queued': '排队中',
  'answer': '回答',
  'view': '卡片',
  'note': '笔记',
  "This is the phone app's code. In Settings → Phone on the computer, use Open in a browser or Copy browser link.": '这是手机 App 的配对码。请在电脑的设置 → 手机中选择“在浏览器中打开”或“复制浏览器链接”。',
  'This is a browser pairing link. In Settings → Phone on the computer, scan the QR code to pair the phone app.': '这是浏览器配对链接。请在电脑的设置 → 手机中扫描二维码以配对手机 App。',
  'Not available from a browser. Use the phone app or the computer.': '浏览器不支持此操作。请使用手机 App 或电脑。',
  'Start a new part in a group chat from the computer.': '群聊换段请在电脑上操作。',
  'This is not a DS Bot pairing code.': '这不是 DS Bot 配对码。',
  'DS Bot is open in another tab': 'DS Bot 已在另一个标签页中打开',
  'This browser cannot keep a single DS Bot tab active. Use a browser with Web Locks over HTTPS or localhost.': '此浏览器无法确保只有一个 DS Bot 标签页处于活动状态。请使用支持 Web Locks 的浏览器，并通过 HTTPS 或 localhost 访问。',
  'On the computer, open DS Bot, go to Settings → Phone and copy the pairing link. Paste it here.': '在电脑上打开 DS Bot，进入设置 → 手机，复制配对链接并粘贴到这里。',
  'Pick a folder from Folders.': '请从“文件夹”中选择一个文件夹。',
  'Wants to send an email': '想发送一封邮件',
  'Send email': '发送邮件',
  '{bot} asks for the secret {name}': '{bot} 请求密钥 {name}',
  'Pair with your computer': '与电脑配对',
  'On the computer, open DS Bot, go to Settings → Phone and show a QR code. Then scan it here.': '在电脑上打开 DS Bot，进入设置 → 手机，出示二维码，然后在这里扫描。',
  'Use the camera': '使用相机',
  'No camera? Paste the pairing link.': '没有相机？粘贴配对链接。',
  'Pair': '配对',
  'Turns': '轮次',
  'Steps': '步数',
  'Context used': '上下文占用',
  'Poke': '戳一戳',
  'Pet': '摸一摸',
  'Add photos': '添加照片',
  'Add attachments': '添加附件',
  'Photos': '照片',
  'Drop photos or files to attach': '拖放图片或文件到此处添加',
  'Update DS Bot on the computer to send files larger than 2.8 MB': '请更新电脑端 DS Bot 以发送超过 2.8 MB 的文件',
  'This file is too large to send (max 3 MB)': '文件太大，无法发送（最大 3 MB）',
  'You can send up to 20 files per message': '每条消息最多可发送 20 个文件',
  'Not sent. Tap to retry': '未发出，点按重试',
  'Latest messages': '最新消息',
  'Forget {name}?': '忘记 {name}？',
  'Use Full access?': '使用完全权限？',
  'Turn off shared permissions?': '关闭全员统一权限？',
  'Turn off': '关闭',
  'Members with Full access can edit files and run commands without asking.': '拥有完全权限的成员将可直接修改文件并执行命令，无需再确认。',
  'Clear diagnostics?': '清空诊断记录？',
  'Pick at least two Bots. The admin leads the group.': '至少选两个 Bot，管理员带领这个群。',
  'The computer did not accept this phone. Show a new QR code on the computer and scan it again.': '电脑没有接受这台手机。在电脑上出示新的二维码，再扫一次。',
  'The computer is not connected to the Server. Check that DS Bot is open and phone access is on.': '电脑没有连上服务器。确认 DS Bot 已打开且手机访问已开启。',
  'Not connected to the computer yet.': '还没有连上电脑。',
  'Type your own…': '输入自己的回答…',
  '{nodes} nodes · {edges} edges': '{nodes} 个节点 · {edges} 条连线',
  '{count} curves': '{count} 条曲线',
  '{count} locations': '{count} 个地点',
  'Use wss:// for the Server. On Android, ws:// is only for private, IPv4 link-local, or loopback addresses on trusted networks.': '请使用 wss:// 连接服务器。在 Android 上，ws:// 仅适用于可信网络中的私有 IP、IPv4 链路本地地址或回环地址。',
  "Could not reach the Server. Check the network. If the computer's Server address changed, pair again under Computers.": '连不上服务器。请检查网络；如果电脑的服务器地址改了，在「电脑」里重新配对。',
  'Too many calls at once.': '同时请求过多，请稍后再试。',
  'Update DS Bot on the computer to use this phone.': '请先更新电脑上的 DS Bot，再用这台手机。',
  'Open team list': '打开团队列表',
  'Close team list': '关闭团队列表',
  'Pairing link': '配对链接',
  'Forget this computer': '忘记这台电脑',
  'Tap again to forget': '再点一次确认忘记',
  'Nothing needs you': '没有要等你的事',
  'Version': '版本',
  '{count} new': '{count} 条新消息',
  'asked for work': '来要工作',
  'replied': '回复了',
  'reported back': '交回了工作',
  'stopped': '停下了',
  'Yesterday': '昨天',
  'Add instructions in Bot settings': '在 Bot 设置里写下它的职责',
  'This image cannot be saved or shared': '这张图片无法保存或分享',
  'Records': '记录',
  'Edit memory': '编辑记忆',
  'Add to memory': '添加记忆',
  'DS Bot account': 'DS Bot 账号',
  'Effort': '强度',
  'Tap again to delete this Bot': '再点一次删除这个 Bot',
  'Tap again to delete this group': '再点一次删除这个群聊',
  'New group': '新群聊',
  'New': '新建',
  'Danger': '危险操作',
  'Photo': '照片',
  'Another Bot has this name.': '已经有 Bot 叫这个名字。',
  'Back': '返回',
  'Aside': '旁注',
  'Delete aside': '删除旁注',
  'This file is too large to preview': '文件太大，无法预览',
  'Save {name}': '保存 {name}',
  'Saving to the device is not available on this phone': '这台手机还不能保存到本机',
  'Not saved': '没有保存',
  'Share': '分享',
  'Sharing…': '正在分享…',
  'Could not share this photo': '分享这张图片失败',
  'Save to gallery': '保存到相册',
  'Saved to the gallery': '已保存到相册',
  'Could not save this photo to the gallery': '保存到相册失败',
  'This image format cannot be saved to the gallery': '这种图片格式不能保存到相册',
  'This image format cannot be saved or shared': '这种图片格式不能保存或分享',
  'An image from a link cannot be saved or shared': '来自链接的图片不能保存或分享',
  'This image is too large to keep': '这张图片太大，无法保存或分享',
  'The link is not an image': '这个链接不是图片',
  'Saving to the gallery is not available on this phone': '这台手机还不能保存到相册',
  'The side answer failed.': '旁问的回答失败了。',
  'New side chat': '新的旁聊',
  'Edit capability': '编辑能力',
  'MCP': 'MCP',
  'Unknown': '未知',
  'Install update': '安装更新',
  'Install DSH update': '安装 DSH 更新',
  'What is new': '新内容',
  'Log size': '日志大小',
  'Log entries': '日志条数',
  'Last entry': '最后一条',
  'Hide log': '收起日志',
  'Copy all': '全部复制',
  'Computers': '电脑',
  'Follow system': '跟随系统',
  'Light': '浅色',
  'In-app banners': '应用内横幅',
  'App update': '应用更新',
  'Current version': '当前版本',
  'Not checked yet': '尚未检查',
  '{version} available': '有新版本 {version}',
  'Downloading {pct}%': '正在下载 {pct}%',
  'Downloading…': '正在下载…',
  'Ready to install': '已就绪，可安装',
  'Opening installer…': '正在打开安装器…',
  'Update failed': '更新失败',
  'Verified': '已校验',
  'Cancel download': '取消下载',
  'Install {version}': '安装 {version}',
  'Allow installing updates': '允许安装应用更新',
  'Download {version} ({size})': '下载 {version}（{size}）',
  'Download {version}': '下载 {version}',
  'Preferences': '偏好设置',
  'Auto-check for updates': '自动检查更新',
  'Download mirror': '下载镜像',
  'Mirror address must start with https://': '镜像地址必须以 https:// 开头',
  'Check again': '重新检查',
  'Open release page': '打开发布页',
  'System permission': '系统权限',
  'System notifications': '系统通知',
  'Needs you channel': '“等你处理”通知通道',
  'Replies channel': '“回复与完成”通知通道',
  'Alerts': '提醒类型',
  'Replies & completions': '回复与任务完成',
  'Group messages': '群聊消息',
  'Show message preview': '显示消息预览',
  'Background delivery': '后台与离线送达',
  'Background mode': '后台模式',
  'Periodic': '定时同步',
  'Instant': '实时保活',
  'Unrestricted battery': '电池无限制',
  'Offline push (UnifiedPush)': '离线推送（UnifiedPush）',
  'Turn off offline push': '关闭离线推送',
  'Update DS Bot on the computer to enable offline push.': '请先更新电脑上的 DS Bot 以开启离线推送。',
  'Send test notification': '发送测试通知',
  'Notifications are working on this phone.': '这台手机的通知已正常工作。',
  'Connected to {name}': '已连接到 {name}',
  'Background notifications active': '后台实时通知已开启',
  'Needs approval: {text}': '等待批准：{text}',
  'Needs your approval': '等待你的批准',
  'Question: {text}': '提问：{text}',
  'Card: {text}': '卡片：{text}',
  'Waiting for your response': '等待你处理卡片',
  '{bot} is waiting for your reply: {title}': '{bot} 等你回复：{title}',
  '{bot} is waiting for your reply': '{bot} 等你回复',
  'Waiting for a secret': '等待填写密钥',
  'Needs connector: {name}': '需要连接：{name}',
  'Needs connector sign-in': '需要登录连接器',
  'Browser handoff: {text}': '请接手浏览器：{text}',
  'Learning proposal: {text}': '学习提议：{text}',
  'New learning proposal': '有新的学习提议',
  'New group message': '有新的群消息',
  'Downloaded APK SHA-256 verification failed': '下载的 APK 校验 SHA-256 失败',
  'Not enough free storage space for the update': '手机剩余存储空间不足，无法下载更新',
  'Release does not provide a verified SHA-256 checksum for the Android APK.': '该版本未提供有效的 Android APK SHA-256 校验值。',
  'Release checksum mismatch between SHA256SUMS.txt and release metadata.': '版本校验文件 SHA256SUMS.txt 与发布元数据不一致。',
  'Follow computer': '跟随电脑',
  'Always send': '总是发送',
  'Always newline': '总是换行',
  'Model providers': '模型服务商',
  'Location': '位置',
  'Updates & diagnostics': '更新和诊断',
  'Forget': '忘记',
  'Add a computer': '添加一台电脑',
  'Tap again to delete': '再点一次删除',
  'Unlock to continue': '解锁后继续',
  'Set a screen lock on this phone to do this': '请先给这台手机设一个屏幕锁',
  ' and {count} more': ' 还有 {count} 个',
  'Provider name': '服务商名字',
  'API base URL': 'API 地址',
  'Provider id': '服务商标识',
  'Find models': '查找模型',
  'Or type model ids, comma separated': '或输入模型标识，用逗号分隔',
  'Create a token on {name}': '在 {name} 上创建令牌',
  'Diagnostics log': '诊断日志',
  'Clear diagnostics': '清除诊断',
  'Could not check': '检查失败',
  'Licenses': '许可',
  'Tokens in': '输入',
  'Tokens out': '输出',
  'Needs re-auth': '需要重新授权',
  'disconnected': '未连接',
  'approved': '已批准',
  'pending': '待批准',
  'denied': '已拒绝',
  'Ask': '提问',
  'Ask memory': '问记忆',
  'Scope': '范围',
  'Topic': '主题',
  'Day': '今天',
  'Week': '本周',
  'Runs': '运行',
  'Used {count} tools': '用了 {count} 个工具',
  'Used {count} tool': '用了 {count} 个工具',
  ' · thought for {seconds}s': ' · 想了 {seconds} 秒',
  ' — failed': ' — 失败了',
  '{name} {event}': '{name}{event}',
  'Answer on the computer.': '在电脑上回答。',
  'Set up your mailbox on the computer.': '请在电脑上设置邮箱。',
  'This question is no longer open.': '这个问题已经关闭了。',
  'This approval is no longer open.': '这项批准已经关闭了。',
  'Search the team': '搜索团队',
  'A secret is needed': '需要一个密钥',
  'View it on the computer': '在电脑上查看',
  'Open it on the computer': '在电脑上查看',
  'Questions': '提问',
  'Secret requests': '密钥',
  'Cards': '卡片',
  'Demo team': '演示团队',
  'Read full message': '查看完整消息',
  'Confirmation needed': '需要确认',
  'Your turn in the browser': '请接手浏览器',
  'Browser handoffs': '浏览器交接',
  'Allow a secret': '允许使用密钥',
  'the Bot': 'Bot',
  '{name} could not answer: {reason}': '{name} 无法回答：{reason}',
  '{name} could not answer': '{name} 无法回答',
  'Copy as CSV': '复制为 CSV',
  'Something went wrong': '出了点问题',
  'New reply': '新回复',
  'Table': '表格',
  'Jump to latest': '回到底部',
  'New messages below': '下方有新消息',
  'Pending sync': '待同步到电脑',
  'Only HTTPS update URLs are allowed': '更新地址必须使用 https://',
  'Update source redirected to an insecure address': '更新源跳转到了不安全的地址',
  'Cached APK failed SHA-256 verification': '已缓存的安装包 SHA-256 校验失败',
  'Release checksum file is missing the Android APK digest.': '发布校验文件缺少安卓安装包摘要',
  'Update package exceeds maximum allowed size': '更新包超过允许的大小上限',
  'Download failed': '下载失败',
  'Could not resolve the latest release version.': '无法获取最新版本信息。',
  'No valid download URL found for the Android APK.': '未找到有效的安卓安装包下载地址。',
  'Invalid releases response.': '版本信息格式无效。',
  'APK file is not in the update cache': '安装包不在更新缓存目录中',
  'An update download is already in progress': '已有更新正在下载中',
  'Invalid relay server address': '中转服务器地址无效',
  'Sign in with DS Bot': '使用 DS Bot 账号登录',
  'Sign in required': '需要登录',
  'No sign-in methods are configured on this server.': '当前服务器尚未配置可用的登录方式。',
  'Sign in with your DS Bot account to use this Relay Server.': '请先登录 DS Bot 账号以使用此中转服务器。',
  'Your DS Bot session is no longer valid. Sign in again.': '你的 DS Bot 登录已失效，请重新登录。',
  'Waiting for {provider} sign-in…': '正在等待 {provider} 登录…',
  'Did not come back here? Paste the callback link from your browser.': '没有自动回到这里？粘贴浏览器里的回调链接。',
  'Callback link': '回调链接',
  'Clipboard is empty. Copy the callback link from your browser first.': '剪贴板为空，请先在浏览器里复制回调链接。',
  'Could not open the browser automatically. Copy the sign-in link and open it in your browser.': '无法自动打开浏览器，请复制登录链接后在浏览器中打开。',
  'That is not a DS Bot sign-in callback link.': '这不是有效的 DS Bot 登录回调链接。',
  'Sign-in could not be verified. Please try again.': '登录校验失败，请重新登录。',
  'Sign-in expired. Please try again.': '登录已过期，请重新登录。',
  'Auth server address must use https://': '认证服务器地址必须使用 https://',
  'Could not finish signing in. Please try again.': '未能完成登录，请重试。',
  'Could not reach the sign-in server. Check your network and try again.': '无法连接登录服务器，请检查网络后重试。',
  'Could not open this link.': '无法打开该链接。',
  '{name} paused because tool calls kept failing or repeating. Reply with guidance.': '{name} 的工具调用连续失败或重复循环，已自动暂停。回复指导即可继续。',
  '{name} paused after switching conversation parts several times without stopping. Reply with guidance.': '{name} 已连续多次自动换段仍未结束，已自动暂停。回复指导即可继续。',
  'View and edit saved memories': '查看和编辑已保存的记忆',
  '{command} is not available in this chat.': '{command} 在当前对话中不可用。',
  '{command} does not take attachments.': '{command} 不支持发送附件。',
  '{command} does not take arguments.': '{command} 不接受额外参数。',
  'Mention': '提及',
  'This side chat was closed. Your draft is kept; pick another side chat or start a new one.': '这个旁聊已关闭。已为你保留输入内容，请另选一个旁聊或新建。',
  'Dynamic Island & Live Activities': '灵动岛与实时活动',
  'Live Updates & Island': '实时更新与灵动岛',
  'Live Activities': '实时活动',
  'Live Activity channel': '“实时活动”通知通道',
  'Preview on Island': '在灵动岛上预览',
  'Channel blocked': '通知通道已屏蔽',
  'Off in Settings': '系统设置中已关闭',
  'Super Island / Focus': '超级岛 / 焦点通知',
  'Focus Notification': '焦点通知',
  'Live Updates': '实时更新',
  'Fluid Cloud': '流体云',
  'Magic Capsule': '灵动胶囊',
  'Now Bar': '实时窗',
  'Origin Island': '原子岛',
  'Standard ongoing': '标准常驻通知',
  'Needs permission': '需要开启权限',
  'Turn on in Settings': '需在系统设置中开启',
  'Restricted by ROM': '系统版本受限',
  'Open iOS Settings': '打开 iOS 设置',
  'Open notification settings': '打开通知设置',
  'Open Live Updates settings': '打开实时更新设置',
  'Dynamic Island and Lock Screen Live Activities are enabled.': '已开启灵动岛与锁屏实时活动。',
  'Turn on Live Activities for DS Bot in iOS Settings to show Bot progress on the Dynamic Island and Lock Screen.': '请在 iOS 设置中为 DS Bot 开启“实时活动”，即可在灵动岛和锁屏查看 Bot 进度。',
  'Requires iOS 16.2 or later with Live Activities support.': '需要 iOS 16.2 或更高版本并支持实时活动。',
  'The Live Activity notification channel is disabled or minimized in Android settings. Restore its importance to Default or higher.': '实时活动通知通道在系统设置中被关闭或设为最低优先级，请恢复为“默认”或更高。',
  'HyperOS Focus Notification and Android 16 Live Updates are both active.': '小米澎湃 OS 焦点通知与 Android 16 实时更新均已生效。',
  'Xiaomi HyperOS Focus Notification is active.': '小米澎湃 OS 焦点通知已生效。',
  'Android 16 Live Updates are active on HyperOS.': '澎湃 OS 上的 Android 16 实时更新已生效。',
  'Enable Focus Notifications (or Live Updates on HyperOS 3.1+) for DS Bot in system settings. China HyperOS builds may restrict third-party Focus APIs unless Android 16 Live Updates are enabled.': '请在系统设置中为 DS Bot 开启焦点通知（或 HyperOS 3.1+ 的实时更新）。国行澎湃 OS 可能限制第三方焦点通知，需开启 Android 16 实时更新。',
  'This HyperOS build does not expose Focus Notification or Android 16 Live Updates to third-party apps; Bot status falls back to a standard ongoing notification.': '当前澎湃 OS 版本未向第三方应用开放焦点通知或 Android 16 实时更新，Bot 状态将回退为标准常驻通知。',
  'ColorOS / OxygenOS 16 Fluid Cloud Live Updates are active.': 'ColorOS / OxygenOS 16 流体云实时更新已生效。',
  'Enable Live Updates / Fluid Cloud for DS Bot in system notification settings (ColorOS 16+).': '请在系统通知设置中为 DS Bot 开启实时更新 / 流体云（需 ColorOS 16+）。',
  'Fluid Cloud for third-party apps requires ColorOS / OxygenOS / Realme UI 16 (Android 16). Earlier builds show a standard ongoing notification.': '第三方应用接入流体云需要 ColorOS / OxygenOS / Realme UI 16（Android 16），旧版本将显示标准常驻通知。',
  'Honor MagicOS 10 Live Capsule (Android 16 Live Updates) is active.': '荣耀 MagicOS 10 灵动胶囊（Android 16 实时更新）已生效。',
  'Enable Live Updates for DS Bot in MagicOS notification settings.': '请在 MagicOS 通知设置中为 DS Bot 开启实时更新。',
  'Magic Capsule for third-party apps requires MagicOS 10 (Android 16). Earlier builds show a standard ongoing notification.': '第三方应用接入灵动胶囊需要 MagicOS 10（Android 16），旧版本将显示标准常驻通知。',
  'Samsung One UI 8+ Now Bar Live Updates are active.': '三星 One UI 8+ 实时窗已生效。',
  'Enable Live notifications for DS Bot in Samsung Settings (on early One UI 8 builds, also check Developer Options → Live notifications for all apps).': '请在三星系统设置中为 DS Bot 开启实时通知（早期 One UI 8 版本还需在开发者选项中开启“为所有应用启用实时通知”）。',
  'Now Bar for third-party apps requires One UI 8 (Android 16) or later.': '第三方应用接入实时窗需要 One UI 8（Android 16）或更高版本。',
  'Android 16 Live Updates are active on OriginOS.': 'OriginOS 上的 Android 16 实时更新已生效。',
  'OriginOS on this device currently blocks third-party Live Updates. Check system notification settings, or use standard ongoing notifications.': '当前设备上的 OriginOS 暂未对第三方应用放开实时更新，请检查系统通知设置，或使用标准常驻通知。',
  'Atomic Island on older or China OriginOS builds restricts third-party apps; Bot status shows as a standard ongoing notification.': '旧版或国行 OriginOS 的原子岛限制第三方应用接入，Bot 状态将显示为标准常驻通知。',
  'Android 16 Live Updates status-bar chip is active.': 'Android 16 状态栏实时更新胶囊已生效。',
  'Allow Live Updates for DS Bot in Android notification settings.': '请在系统通知设置中允许 DS Bot 发送实时更新。',
  'Live status-bar chips require Android 16 or a supported vendor ROM. Bot progress shows as a standard ongoing notification.': '状态栏实时胶囊需要 Android 16 或受支持的系统版本，当前将显示为标准常驻通知。',
  'Live Activities are unavailable on web.': '网页端不支持系统实时活动。',
  'Show Bot progress and urgent requests on the Dynamic Island or status-bar pill.': '在灵动岛或系统状态栏胶囊中实时显示 Bot 进度与待办提醒。',
  '{count} items waiting for you': '{count} 项等待你处理',
  '{count} Bots working': '{count} 个 Bot 正在工作',
  'Working on your request': '正在处理你的请求',
  'Running background task': '正在运行后台任务',
  'Turn failed': '执行失败',
  'Needs attention': '需要关注',
  'Paused in background': '后台已暂停',
  'Previewing Live Activity on this device': '正在此设备上预览灵动岛实况通知',
  'Live Activity preview': '实时活动预览',
  'Sending a message': '发送消息',
  'waiting for you': '项等你处理',
  '1 Bot': '1 个 Bot',
  '1 Bot also working': '还有 1 个 Bot 也在跑',
  '{count} Bots also working': '还有 {count} 个 Bot 也在跑',
  'Stuck': '卡住',
  'Files': '文件',
  'Instructions': '指令',
  'Private': '私有',
  'Everyone': '全体轮流',
  'View': '查看',
  'Side chat': '旁聊',
  'Close side chat': '关闭旁聊',
  'System': '跟随系统',
  'Off': '关闭',
  'On': '开启',
  'Active': '已启用',
  'Not installed': '未安装分发器',
  'Blocked': '已拦截',
  'Team workspace': '团队工作区',
  'Status': '状态',
  'Month': '本月',
  'Question': '提问',
}

const systemZh = (): boolean => {
  try { return Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase().startsWith('zh') } catch { return false }
}
export const isZh = (): boolean => langOverride === 'zh' || (langOverride === 'system' && systemZh())

const fill = (text: string, params?: Record<string, string | number>) =>
  params === undefined ? text : text.replace(/\{(\w+)\}/g, (match, name: string) => (params[name] === undefined ? match : String(params[name])))

// The desktop gets a gap between Han characters and Latin letters/digits from CSS
// text-autospace; RN has none, so the composed string gets the space here.
const autospaced = (text: string) =>
  text.replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, '$1 $2').replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, '$1 $2')

let langOverride: 'system' | 'zh' | 'en' = 'system'
export function setLang(lang: 'system' | 'zh' | 'en'): void { langOverride = lang }
export function getLang(): 'system' | 'zh' | 'en' { return langOverride }
export function resolvedLang(): 'zh' | 'en' { return isZh() ? 'zh' : 'en' }

export function t(key: string, params?: Record<string, string | number>): string {
  let text = key
  const zh = isZh()
  if (zh) {
    if (MOBILE_SENSE.has(key) && Object.hasOwn(MOBILE_ZH, key)) text = MOBILE_ZH[key]
    else if (Object.hasOwn(ZH, key)) text = ZH[key]
    else if (Object.hasOwn(MOBILE_ZH, key)) text = MOBILE_ZH[key]
  }
  text = fill(text, params)
  return zh ? autospaced(text) : text
}

// A detail that already ends with a period must not print a doubled one once the
// localized guidance follows it (mirrors i18n.js joinLocalizedSentence on the desktop).
const joinLocalizedSentence = (text: string) => text.replace(/[.。]+\s*(?=[请請])/g, '。').replace(/。。+/g, '。')

// Local-agent host failure messages reuse the desktop local-agent rules in Chinese
// and fall back verbatim for unknown reasons.
export function localAgentHostText(message: string): string {
  if (message === '' || !isZh()) return message
  const trimmed = message.trim()
  for (const [pattern, template] of LOCAL_AGENT_HOST_ZH) {
    if (pattern.test(trimmed)) return joinLocalizedSentence(trimmed.replace(pattern, template))
  }
  return message
}

export { isAuthLikeFailure, shouldShowProviderReason }

// Short localized words for a known failure code, sharing desktop diagnostics.js FAILURES.
export function knownFailure(code?: string): string | undefined {
  if (typeof code !== 'string' || !Object.hasOwn(FAILURE_SHORT_LABELS, code)) return undefined
  return t(FAILURE_SHORT_LABELS[code as keyof typeof FAILURE_SHORT_LABELS])
}

// The extra detail line below a DM failure/blocked card title: only shown when
// shouldShowProviderReason says the upstream message adds to the title (hiding
// redundant English text on QUOTA, RATE_LIMIT, LOCAL_AGENT_SIGNIN, plain MISSING,
// and auth-shaped failures), matching desktop turn-error.js / diagnostics.js.
export function cardFailureReasonText(message: string | undefined, code: string | undefined, status?: number): string {
  if (!shouldShowProviderReason(code, status, message)) return ''
  if (message === undefined || message.trim() === '') return ''
  const extracted = extractFailureReason(message, { code, max: false })
  if (extracted === '') return ''
  const localized = isZh() && typeof code === 'string' && LOCAL_AGENT_HOST_REASON_CODES.has(code)
    ? localAgentHostText(extracted)
    : extracted
  return localized.length > PROVIDER_REASON_MAX ? `${localized.slice(0, PROVIDER_REASON_MAX - 1).trimEnd()}…` : localized
}

// The reason a group round failure line names: prefers the extracted/localized
// detail when shouldShowProviderReason allows it, and otherwise falls back to the
// code's localized short label (AUTH label for auth-shaped failures, never leaking
// keys; knownFailure(code) for known codes like RATE_LIMIT/NO_ADAPTER/SERVER) so
// generic noise or empty text never leaves the user with no cause or a raw code.
export function failureReasonText(text: string | undefined, code: string | undefined, status?: number): string {
  const detail = cardFailureReasonText(text, code, status)
  if (detail !== '') return detail
  if (isAuthLikeFailure(code, status)) return knownFailure('AUTH') ?? ''
  const short = knownFailure(code)
  if (short !== undefined) return short
  return typeof code === 'string' && code.trim() !== '' ? code : ''
}

// Built by hand: Hermes formats dates in the system locale whatever locale is
// asked for, so a phone set to English would show English dates in a Chinese UI.
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const pad = (n: number) => String(n).padStart(2, '0')
export const dayLabel = (time: number) => {
  const d = new Date(time)
  return isZh() ? `${d.getMonth() + 1}月${d.getDate()}日` : `${MONTHS[d.getMonth()]} ${d.getDate()}`
}
export const timeLabel = (time: number) => `${dayLabel(time)} ${pad(new Date(time).getHours())}:${pad(new Date(time).getMinutes())}`

// The desktop's message stamps (text.js clockLabel / messageClock), built by hand
// for the same Hermes reason as dayLabel.
const clock = (time: number) => `${new Date(time).getHours()}:${pad(new Date(time).getMinutes())}`
const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
const daysBefore = (time: number, now: number) => Math.round((midnight(new Date(now)) - midnight(new Date(time))) / 86400000)
const WEEK_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const WEEK_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const ISO_WEEK_ZH = ['', '一', '二', '三', '四', '五', '六', '日']
const ISO_WEEK_EN = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
export const weekdayShort = (day: number) => (isZh() ? ISO_WEEK_ZH[day] : ISO_WEEK_EN[day]) ?? String(day)
export function clockLabel(time: number, now = Date.now()): string {
  const days = daysBefore(time, now)
  if (days === 0) return t('Today {time}', { time: clock(time) })
  if (days === 1) return t('Yesterday {time}', { time: clock(time) })
  if (days === -1) return t('Tomorrow {time}', { time: clock(time) })
  const d = new Date(time)
  const year = d.getFullYear() === new Date(now).getFullYear() ? '' : isZh() ? `${d.getFullYear()}年` : `, ${d.getFullYear()}`
  return isZh() ? `${year}${d.getMonth() + 1}月${d.getDate()}日 ${WEEK_ZH[d.getDay()]} ${clock(time)}` : `${WEEK_EN[d.getDay()]}, ${MONTHS[d.getMonth()].slice(0, 3)} ${d.getDate()}${year} ${clock(time)}`
}
// A chat list's stamp: the hour today, then the day, then the date.
export function rowClock(time: number, now = Date.now()): string {
  const days = daysBefore(time, now)
  if (days <= 0) return clock(time)
  if (days === 1) return t('Yesterday')
  const d = new Date(time)
  if (days < 7) return (isZh() ? WEEK_ZH : WEEK_EN)[d.getDay()]
  if (d.getFullYear() !== new Date(now).getFullYear()) return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
  return isZh() ? `${d.getMonth() + 1}月${d.getDate()}日` : `${MONTHS[d.getMonth()].slice(0, 3)} ${d.getDate()}`
}
export const messageClock = (time: number, now = Date.now()) => (daysBefore(time, now) === 0 ? clock(time) : clockLabel(time, now))
