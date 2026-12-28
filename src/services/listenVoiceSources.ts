import type { SettingsState } from '../stores/settings'
import { cloudSignature } from './cloudTts.ts'

/**
 * What decides how a book sounds: when one of these changes while listening, the current sentence is read again.
 *
 * Watch the list itself, `watch(listenVoiceSources(…), …)`, never one getter returning an array. Vue compares the
 * sources one by one; a new array always counts as changed, and then merely refreshing the on-device model status
 * (opening Settings does that) threw away the speech that was playing (2026-12-26).
 * The speed comes first: readers debounce it, see LISTEN_RATE_SOURCE.
 */
export function listenVoiceSources(settings: SettingsState, localVoiceReady: () => boolean) {
  return [
    () => settings.ttsRate,
    () => settings.ttsEngine,
    () => settings.edgeVoice,
    () => settings.localVoiceId,
    () => settings.qwenVoice,
    // 只有本机模型引擎才依赖模型就绪状态，打开设置页刷新状态不会误触发其他引擎重读
    () => settings.ttsEngine === 'qwen' && localVoiceReady(),
    () => settings.ttsVoice,
    () => cloudSignature(settings),
    () => settings.sapiVoice,
    () => settings.minimaxApiKey,
    () => settings.doubaoApiKey,
    () => settings.doubaoAppId,
  ]
}

export const LISTEN_RATE_SOURCE = 0
