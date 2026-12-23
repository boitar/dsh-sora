/**
 * Bilingual (`zh` / `en`) dictionary for `@dsh-sora/dsh-offline-skins`.
 * Keys in `zh` and `en` are strictly aligned and verified by unit tests.
 *
 * @module @dsh-sora/dsh-offline-skins/client/locales
 */

export type SupportedLocale = 'zh' | 'en'

export const OFFLINE_SKINS_MESSAGES = {
  zh: {
    'panel.title': '外观',
    'panel.flagshipGroup': '旗舰双色',
    'panel.classicSummary': '经典预设 (8)',
    'panel.classicLightGroup': '浅色 (3)',
    'panel.classicDarkGroup': '深色 (5)',
    'panel.lightGroup': '浅色主题 (4)',
    'panel.darkGroup': '深色主题 (6)',
    'panel.accentLabel': '快捷强调色',
    'panel.activeBadge': '当前',
    'panel.customBadge': '自定义',
    'panel.resetDefault': '恢复默认',
    'panel.save': '保存配色',
    'panel.saved': '已保存并同步',
    'panel.saveFailed': '保存失败，请重试',
    'panel.saveForbidden': '当前无权保存外观设置 (403)',
    'panel.saveRejected': '配色校验未通过，未保存',
    'panel.saveLocalOnly': '已暂存本地，未能同步到后端',
    'panel.peekHold': '按住预览',
    'panel.draftRevertedToast': '未保存的调色板草稿已自动还原',
    'panel.legacyMigratedNotice': '原带图皮肤「{id}」已在 v0.2 移除，已按原明暗平稳回落至「{target}」。',
    'panel.dismiss': '知道了',

    'accent.ink-blue': '墨蓝',
    'accent.cyan': '青',
    'accent.pine': '松绿',
    'accent.amber': '琥珀',
    'accent.violet': '紫',

    'bg.title': '背景图片',
    'bg.formatsHint': '支持本地 PNG / JPEG / WebP / GIF 图片（≤ 16 MiB），纯离线存储。',
    'bg.choose': '选择图片…',
    'bg.change': '更换图片',
    'bg.clear': '清除背景',
    'bg.uploading': '上传中…',
    'bg.opacity': '不透明度',
    'bg.blur': '模糊度',
    'bg.surfaceOpacity': '界面护栏',
    'bg.errorTooLarge': '图片大小超过 16 MiB 上限',
    'bg.errorUnsupported': '仅支持 PNG、JPEG、WebP 或 GIF 图片',
    'bg.errorUploadFailed': '背景图片保存失败，请重试',
    'bg.errorClearFailed': '背景图片清除失败，请重试',

    'editor.title': '4 色 OKLab 实时调色板',
    'editor.basePolarity': '明暗基底',
    'editor.light': '浅色',
    'editor.dark': '深色',
    'editor.importPreset': '从预设导入…',
    'editor.colorBg': '主画布背景 (bg)',
    'editor.colorBgElevated': '侧栏与浮层 (side)',
    'editor.colorFg': '主文字前景 (fg)',
    'editor.colorAccent': '主强调色 (accent)',
    'editor.invalidHex': '请输入有效的 Hex 色值（如 #2f5bd8）',
    'editor.hue': '色相',
    'editor.lightness': '明度',
    'editor.previewTitle': '实时预览',
    'editor.previewUserMsg': '帮我梳理下今天最重要的三个任务',
    'editor.previewBotMsg': '已按优先级为你整理完毕，核心改动如下：',
    'editor.previewCode': 'const status = "ready"',
    'editor.previewAction': '发送',
    'editor.derivedTitle': 'OKLab 衍生色 (5)',
    'editor.contrastTitle': 'WCAG 对比度检查 (5)',
    'editor.contrastFgBg': '正文 / 背景 (≥4.5)',
    'editor.contrastMutedBg': '次文 / 背景 (≥4.5)',
    'editor.contrastFg3Bg': '弱文 / 背景 (≥3.0)',
    'editor.contrastAccent': '按钮字 / 强调 (≥4.5)',
    'editor.contrastAccentBg': '强调 / 背景 (≥3.0)',
    'editor.contrastWarning': '部分配色未达 WCAG 对比度基线，建议拉大明度差以提升可读性。',
    'editor.contrastOk': '全部 5 组关键文本、按钮与强调色对比度均达标。',
    'editor.saveBlockedContrast': '4 项关键对比度未全部达标，请调整后再保存。',
    'editor.saveBlockedInvalidHex': '存在无效 Hex 色值，请修正后再保存。',

    'local.summary': '本地 JSON 配色扩展 ($DSH_HOME/skins/)',
    'local.loadedCount': '已加载 {count} 套',
    'local.skippedCount': '跳过 {count} 个非法文件',
    'local.truncatedBadge': '已截断',
    'local.truncatedNotice': '目录中的 JSON 文件超过扫描上限，仅检查了前 {maxCandidates} 个候选文件并展示最多 {maxSkipped} 条跳过记录。',
    'local.empty': '未在 $DSH_HOME/skins/ 中发现自定义 JSON 配色文件。',
    'local.skippedTitle': '已跳过的非法 JSON 文件',

    'general.contextMeter.title': '底栏上下文显示',
    'general.contextMeter.description': '选择对话底栏上下文计量器展示已用比例或剩余比例，实时生效。',
    'general.contextMeter.used': '已用（默认）',
    'general.contextMeter.remaining': '剩余',

    'general.motion.title': '界面动效',
    'general.motion.description': '控制界面过渡与动效。在远程桌面或软件渲染环境下建议关闭以消除卡顿。',
    'general.motion.standard': '标准',
    'general.motion.off': '关闭',

    'readingWidth.title': '对话阅读宽度',
    'readingWidth.description': '标准模式下宽表格会自动向外展开；也可直接拖拽对话左右边缘调宽，双击复位',
    'readingWidth.standard': '标准 (760px)',
    'readingWidth.wide': '宽屏 (1040px)',
    'readingWidth.full': '铺满',
    'readingWidth.customLabel': '自定义 {px}px',
    'readingWidth.sliderLabel': '自定义阅读宽度',
    'readingWidth.resetDefault': '复位默认',
    'readingWidth.railTitle': '拖拽调整阅读宽度（双击复位）',
    'readingWidth.railFull': '铺满',

    'tableExpand.buttonTitle': '放大查看全表',
    'tableExpand.modalTitle': '表格全屏查看',
    'tableExpand.dimensions': '{rows} 行 × {cols} 列',
    'tableExpand.copyTsv': '复制表格 (TSV)',
    'tableExpand.copied': '已复制',
    'tableExpand.close': '关闭',
  },
  en: {
    'panel.title': 'Appearance',
    'panel.flagshipGroup': 'Flagship Themes',
    'panel.classicSummary': 'Classic Presets (8)',
    'panel.classicLightGroup': 'Light (3)',
    'panel.classicDarkGroup': 'Dark (5)',
    'panel.lightGroup': 'Light Themes (4)',
    'panel.darkGroup': 'Dark Themes (6)',
    'panel.accentLabel': 'Quick Accent',
    'panel.activeBadge': 'Active',
    'panel.customBadge': 'Custom',
    'panel.resetDefault': 'Reset Default',
    'panel.save': 'Save Palette',
    'panel.saved': 'Saved',
    'panel.saveFailed': 'Failed to save settings. Please retry.',
    'panel.saveForbidden': 'Permission denied while saving appearance (403).',
    'panel.saveRejected': 'Palette rejected by validation and not saved.',
    'panel.saveLocalOnly': 'Staged locally; could not sync to host.',
    'panel.peekHold': 'Hold to preview',
    'panel.draftRevertedToast': 'Unsaved palette draft automatically reverted',
    'panel.legacyMigratedNotice': 'Legacy image skin "{id}" was removed in v0.2 and safely migrated to "{target}".',
    'panel.dismiss': 'Dismiss',

    'accent.ink-blue': 'Ink Blue',
    'accent.cyan': 'Cyan',
    'accent.pine': 'Pine Green',
    'accent.amber': 'Amber',
    'accent.violet': 'Violet',

    'bg.title': 'Background Image',
    'bg.formatsHint': 'Supports local PNG, JPEG, WebP, or GIF images (≤ 16 MiB), stored 100% offline.',
    'bg.choose': 'Choose Image…',
    'bg.change': 'Change Image',
    'bg.clear': 'Clear Background',
    'bg.uploading': 'Uploading…',
    'bg.opacity': 'Opacity',
    'bg.blur': 'Blur',
    'bg.surfaceOpacity': 'Surface Guard',
    'bg.errorTooLarge': 'Image exceeds the 16 MiB size limit',
    'bg.errorUnsupported': 'Only PNG, JPEG, WebP, or GIF images are supported',
    'bg.errorUploadFailed': 'Failed to save background image. Please try again.',
    'bg.errorClearFailed': 'Failed to clear background image. Please try again.',

    'editor.title': '4-Color OKLab Live Palette',
    'editor.basePolarity': 'Base Polarity',
    'editor.light': 'Light',
    'editor.dark': 'Dark',
    'editor.importPreset': 'Import from preset…',
    'editor.colorBg': 'Canvas Background (bg)',
    'editor.colorBgElevated': 'Sidebar & Chrome (side)',
    'editor.colorFg': 'Primary Foreground (fg)',
    'editor.colorAccent': 'Primary Accent (accent)',
    'editor.invalidHex': 'Enter a valid hex color (e.g. #2f5bd8)',
    'editor.hue': 'Hue',
    'editor.lightness': 'Lightness',
    'editor.previewTitle': 'Live Preview',
    'editor.previewUserMsg': 'Summarize my top three tasks for today',
    'editor.previewBotMsg': 'Sorted by priority — here is the key summary:',
    'editor.previewCode': 'const status = "ready"',
    'editor.previewAction': 'Send',
    'editor.derivedTitle': 'OKLab Derived Tokens (5)',
    'editor.contrastTitle': 'WCAG Contrast Check (5)',
    'editor.contrastFgBg': 'Text / Canvas (≥4.5)',
    'editor.contrastMutedBg': 'Secondary / Canvas (≥4.5)',
    'editor.contrastFg3Bg': 'Tertiary / Canvas (≥3.0)',
    'editor.contrastAccent': 'Button / Accent (≥4.5)',
    'editor.contrastAccentBg': 'Accent / Canvas (≥3.0)',
    'editor.contrastWarning': 'Some pairs are below WCAG thresholds. Increase lightness separation for readability.',
    'editor.contrastOk': 'All 5 text, button, and accent contrast pairs pass WCAG checks.',
    'editor.saveBlockedContrast': 'Required WCAG contrast gates failed — adjust colors before saving.',
    'editor.saveBlockedInvalidHex': 'Fix invalid hex color values before saving.',

    'local.summary': 'Local JSON Color Extensions ($DSH_HOME/skins/)',
    'local.loadedCount': '{count} loaded',
    'local.skippedCount': '{count} invalid skipped',
    'local.truncatedBadge': 'truncated',
    'local.truncatedNotice': 'Local JSON scan limit reached; checked up to {maxCandidates} candidate files and showing up to {maxSkipped} skipped entries.',
    'local.empty': 'No custom JSON color files found in $DSH_HOME/skins/.',
    'local.skippedTitle': 'Skipped Invalid JSON Files',

    'general.contextMeter.title': 'Context meter display',
    'general.contextMeter.description': 'Choose whether the footer context meter displays used or remaining capacity in real time.',
    'general.contextMeter.used': 'Used (default)',
    'general.contextMeter.remaining': 'Remaining',

    'general.motion.title': 'Interface motion',
    'general.motion.description': 'Control interface transitions and animations. Turn off in VDI or software-rendered environments to eliminate jank.',
    'general.motion.standard': 'Standard',
    'general.motion.off': 'Off',

    'readingWidth.title': 'Conversation reading width',
    'readingWidth.description': 'In Standard mode, wide tables expand outward; drag the conversation edges to resize, double-click to reset.',
    'readingWidth.standard': 'Standard (760px)',
    'readingWidth.wide': 'Wide (1040px)',
    'readingWidth.full': 'Full',
    'readingWidth.customLabel': 'Custom {px}px',
    'readingWidth.sliderLabel': 'Custom reading width',
    'readingWidth.resetDefault': 'Reset default',
    'readingWidth.railTitle': 'Drag to resize reading width (double-click to reset)',
    'readingWidth.railFull': 'Full',

    'tableExpand.buttonTitle': 'Expand table',
    'tableExpand.modalTitle': 'Expanded Table View',
    'tableExpand.dimensions': '{rows} rows × {cols} cols',
    'tableExpand.copyTsv': 'Copy table (TSV)',
    'tableExpand.copied': 'Copied',
    'tableExpand.close': 'Close',
  },
} as const

export type OfflineSkinsLocaleKey = keyof typeof OFFLINE_SKINS_MESSAGES.zh

export function resolveLocale(raw?: string | null): SupportedLocale {
  if (typeof raw === 'string' && raw.toLowerCase().startsWith('zh')) {
    return 'zh'
  }
  return 'en'
}

export function t(
  locale: SupportedLocale,
  key: OfflineSkinsLocaleKey,
  params?: Record<string, string | number>,
): string {
  const dict = OFFLINE_SKINS_MESSAGES[locale] ?? OFFLINE_SKINS_MESSAGES.en
  let msg: string = dict[key] ?? OFFLINE_SKINS_MESSAGES.en[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      msg = msg.replaceAll(`{${k}}`, String(v))
    }
  }
  return msg
}
