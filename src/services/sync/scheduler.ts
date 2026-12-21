import { registerAttachmentDownloader } from './attachmentLoader.js'
import { isNetworkLikeError } from './backends/errors.js'
import { isBackendConfigured, useCloudSyncStore } from './config.js'
import {
  downloadRemoteAttachmentById,
  runCloudSync,
  setCloudSyncPullNotifier,
} from './engine.js'
import { onSyncLocalChange } from './events.js'
import type { SyncRunResult } from './types.js'

const LOCAL_CHANGE_DEBOUNCE_MS = 3_000
const STARTUP_SYNC_DELAY_MS = 1_800
const BATCH_CONTINUATION_DELAY_MS = 1_200
const FOREGROUND_COOLDOWN_MS = 60_000
const BACKOFF_DELAYS_MS = [15_000, 60_000, 180_000, 600_000]

let initialized = false
let chatReady = false
let dirty = false
let running = false
let pendingRerun = false
let lastAutoSuccessAt = 0
let backoffAttempt = 0
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let backoffTimer: ReturnType<typeof setTimeout> | null = null
let startupTimer: ReturnType<typeof setTimeout> | null = null

const canAutoSync = (): boolean => {
  const state = useCloudSyncStore.getState()
  return (
    state.config.enabled &&
    state.config.autoSync &&
    !state.needsUnlock &&
    isBackendConfigured(state.config, state.secrets)
  )
}

const clearDebounceTimer = (): void => {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
}

const clearBackoffTimer = (): void => {
  if (backoffTimer !== null) {
    clearTimeout(backoffTimer)
    backoffTimer = null
  }
}

const clearStartupTimer = (): void => {
  if (startupTimer !== null) {
    clearTimeout(startupTimer)
    startupTimer = null
  }
}

const scheduleBackoffRetry = (): void => {
  clearBackoffTimer()
  const idx = Math.min(backoffAttempt, BACKOFF_DELAYS_MS.length - 1)
  const delay = BACKOFF_DELAYS_MS[idx]
  backoffAttempt += 1
  backoffTimer = setTimeout(() => {
    backoffTimer = null
    if (canAutoSync()) {
      void executeAutoSync()
    }
  }, delay)
}

const executeAutoSync = async (): Promise<void> => {
  if (!canAutoSync()) {
    return
  }
  if (running) {
    pendingRerun = true
    return
  }
  clearDebounceTimer()
  clearBackoffTimer()
  clearStartupTimer()
  running = true
  dirty = false
  let continueBatch = false
  try {
    const result = await runCloudSync()
    if (result.status === 'ok') {
      backoffAttempt = 0
      lastAutoSuccessAt = Date.now()
      if (result.summary.hasMoreChanges) {
        continueBatch = true
      } else if (result.summary.deferredSessions > 0) {
        pendingRerun = true
      }
    } else if (result.status === 'error' && isNetworkLikeError(result.error)) {
      dirty = true
      scheduleBackoffRetry()
    }
  } finally {
    running = false
    if (continueBatch && canAutoSync()) {
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        void executeAutoSync()
      }, BATCH_CONTINUATION_DELAY_MS)
    } else if (pendingRerun) {
      pendingRerun = false
      if (canAutoSync()) {
        scheduleDebouncedSync()
      }
    }
  }
}

const scheduleDebouncedSync = (): void => {
  if (!canAutoSync()) {
    return
  }
  clearDebounceTimer()
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void executeAutoSync()
  }, LOCAL_CHANGE_DEBOUNCE_MS)
}

/** 用户手动点击「立即同步」：清零退避计时器并立即执行（若有分批剩余会话则平滑续跑） */
export const triggerManualCloudSync = async (): Promise<SyncRunResult> => {
  clearDebounceTimer()
  clearBackoffTimer()
  clearStartupTimer()
  backoffAttempt = 0
  running = true
  dirty = false
  let continueBatch = false
  try {
    const result = await runCloudSync({ force: true })
    if (result.status === 'ok') {
      lastAutoSuccessAt = Date.now()
      if (result.summary.hasMoreChanges) {
        continueBatch = true
      }
    }
    return result
  } finally {
    running = false
    if (continueBatch) {
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        void triggerManualCloudSync()
      }, BATCH_CONTINUATION_DELAY_MS)
    } else if (pendingRerun) {
      pendingRerun = false
      if (canAutoSync()) {
        scheduleDebouncedSync()
      }
    }
  }
}

export const notifyAppChatReady = (): void => {
  if (chatReady) {
    return
  }
  chatReady = true
  if (canAutoSync()) {
    // 延迟冷启动后台同步，确保开屏 UI、点击与侧边栏动画完全流畅不卡顿
    clearStartupTimer()
    startupTimer = setTimeout(() => {
      startupTimer = null
      if (canAutoSync()) {
        void executeAutoSync()
      }
    }, STARTUP_SYNC_DELAY_MS)
  }
}

export const initCloudSync = (options?: {
  onSessionsPulled?: (count: number) => void
}): (() => void) => {
  setCloudSyncPullNotifier(options?.onSessionsPulled)
  registerAttachmentDownloader(downloadRemoteAttachmentById)

  if (initialized) {
    return () => {}
  }
  initialized = true

  const unsubLocal = onSyncLocalChange((domain) => {
    const { config } = useCloudSyncStore.getState()
    if (domain === 'chats' && !config.syncChats) {
      return
    }
    if (domain === 'settings' && !config.syncSettings) {
      return
    }
    dirty = true
    if (running) {
      pendingRerun = true
      return
    }
    scheduleDebouncedSync()
  })

  const onForeground = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return
    }
    if (!canAutoSync()) {
      return
    }
    if (Date.now() - lastAutoSuccessAt >= FOREGROUND_COOLDOWN_MS) {
      void executeAutoSync()
    }
  }

  const onOnline = () => {
    const { lastError } = useCloudSyncStore.getState()
    if ((dirty || lastError !== null) && canAutoSync()) {
      backoffAttempt = 0
      clearBackoffTimer()
      void executeAutoSync()
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onForeground)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onForeground)
    window.addEventListener('online', onOnline)
  }

  return () => {
    unsubLocal()
    clearDebounceTimer()
    clearBackoffTimer()
    clearStartupTimer()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onForeground)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', onForeground)
      window.removeEventListener('online', onOnline)
    }
    registerAttachmentDownloader(null)
    initialized = false
  }
}
