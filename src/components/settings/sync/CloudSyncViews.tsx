import clsx from 'clsx'
import { useState } from 'react'
import { useTranslate } from '../../../i18n/index.js'
import { useSettings } from '../../../services/settings.js'
import {
  getBackendDisplayLabel,
  getMaxFileBytesForKind,
  isBackendConfigured,
  persistCloudSyncConfig,
  persistCloudSyncSecrets,
  S3_PRESETS,
  setCloudSyncRuntimeState,
  updateCloudSyncConfig,
  useCloudSyncStore,
  WEBDAV_PRESETS,
} from '../../../services/sync/config.js'
import { evaluatePassphraseStrength } from '../../../services/sync/crypto.js'
import {
  changeCloudSyncPassphrase,
  disableCloudSyncE2ee,
  enableCloudSyncE2ee,
  testCloudSyncConnection,
  unlockCloudSync,
} from '../../../services/sync/engine.js'
import { triggerManualCloudSync } from '../../../services/sync/scheduler.js'
import type {
  CloudSyncConfig,
  CloudSyncSecrets,
  S3Preset,
  SyncBackendKind,
  WebDavPreset,
} from '../../../services/sync/types.js'
import { Button } from '../../base/Button.js'
import { Modal } from '../../base/Modal.js'
import { showToast } from '../../base/toastState.js'
import { SyncSwitch } from './SyncSwitch.js'
import styles from './CloudSyncViews.module.css'

export const CloudSyncIcon16 = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M4.75 12.25h6.75a2.75 2.75 0 0 0 .52-5.45A3.75 3.75 0 0 0 4.86 5.5a2.88 2.88 0 0 0-.11 6.75Z"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const ChevronRightIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M6 3.5L10.5 8L6 12.5"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const ChevronLeftIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M10 3.5L5.5 8L10 12.5"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

type SyncViewMode = 'home' | 'backend' | 'encryption'

export const CloudSyncSettings = () => {
  const [view, setView] = useState<SyncViewMode>('home')

  if (view === 'backend') {
    return (
      <CloudSyncBackendView
        onBack={() => setView('home')}
        onSaved={({ needsUnlock }) => {
          setView(needsUnlock ? 'encryption' : 'home')
        }}
      />
    )
  }

  if (view === 'encryption') {
    return <CloudSyncEncryptionView onBack={() => setView('home')} />
  }

  return (
    <CloudSyncHomeView
      onOpenBackend={() => setView('backend')}
      onOpenEncryption={() => setView('encryption')}
    />
  )
}

export const CloudSyncHomeView = ({
  onOpenBackend,
  onOpenEncryption,
}: {
  onOpenBackend: () => void
  onOpenEncryption: () => void
}) => {
  const t = useTranslate()
  const locale = useSettings((s) => s.locale)
  const {
    config,
    secrets,
    syncing,
    needsUnlock,
    lastSyncedAt,
    lastError,
    lastSummary,
    syncedSessionCount,
  } = useCloudSyncStore()

  const configured = isBackendConfigured(config, secrets)
  const maxFileMb = Math.round(getMaxFileBytesForKind(config.backendKind) / (1024 * 1024))
  const backendLabel = getBackendDisplayLabel(config, secrets, locale)

  const formatStatusText = (): string => {
    if (syncing) {
      return t('cloudSyncSyncing')
    }
    if (needsUnlock) {
      return t('cloudSyncStatusNeedsUnlock')
    }
    if (lastError) {
      return t('cloudSyncStatusError')
    }
    if (lastSyncedAt === null) {
      return t('cloudSyncStatusNotSynced')
    }
    const diffMin = Math.floor((Date.now() - lastSyncedAt) / 60_000)
    if (diffMin < 1) {
      return t('cloudSyncStatusJustSynced')
    }
    if (diffMin < 60) {
      return t('cloudSyncStatusMinutesAgo', { count: diffMin })
    }
    return t('cloudSyncStatusHoursAgo', { count: Math.floor(diffMin / 60) })
  }

  const dotClass = syncing
    ? styles.dotBlue
    : needsUnlock
      ? styles.dotAmber
      : lastError
        ? styles.dotRed
        : lastSyncedAt !== null
          ? styles.dotGreen
          : undefined

  const onToggleEnabled = (next: boolean) => {
    if (next && !configured) {
      onOpenBackend()
      return
    }
    updateCloudSyncConfig({ enabled: next })
    if (next && !needsUnlock) {
      void triggerManualCloudSync()
    }
  }

  const onPrimarySyncClick = () => {
    if (needsUnlock) {
      onOpenEncryption()
      return
    }
    if (!configured) {
      onOpenBackend()
      return
    }
    void triggerManualCloudSync().then((res) => {
      if (res.status === 'needs_unlock') {
        onOpenEncryption()
      }
    })
  }

  return (
    <div className={styles.root}>
      {/* 卡片 1：总开关、状态栏与立即同步 */}
      <div className={styles.card}>
        <div className={styles.cardBody}>
          <div className={styles.rowCompact}>
            <span className={styles.rowTitle}>{t('cloudSyncEnable')}</span>
            <SyncSwitch
              checked={config.enabled}
              ariaLabel={t('cloudSyncEnable')}
              onChange={onToggleEnabled}
            />
          </div>

          {config.enabled ? (
            <>
              <div className={styles.statusBar}>
                <div className={styles.statusLeft}>
                  <span className={clsx(styles.dot, dotClass)} />
                  <span>{formatStatusText()}</span>
                </div>
                {syncedSessionCount !== null ? (
                  <span className={styles.statusRight}>
                    {t('cloudSyncStatusSessionCount', { count: syncedSessionCount })}
                  </span>
                ) : null}
              </div>

              {lastError ? <div className={styles.noticeRed}>{lastError}</div> : null}

              {lastSummary && lastSummary.oversizedFiles > 0 ? (
                <div className={styles.noticeAmber}>
                  {t('cloudSyncOversizedNotice', { count: lastSummary.oversizedFiles })}
                </div>
              ) : null}

              <Button
                variant={needsUnlock ? 'primary' : 'outlined'}
                size="m"
                className={styles.primaryAction}
                disabled={syncing}
                onClick={onPrimarySyncClick}
              >
                {syncing
                  ? t('cloudSyncSyncing')
                  : needsUnlock
                    ? t('cloudSyncUnlockAction')
                    : t('cloudSyncSyncNow')}
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* 卡片 2：自动同步、存储服务、端到端加密 */}
      <div className={styles.card}>
        <div className={styles.row}>
          <div className={styles.rowText}>
            <div className={styles.rowTitle}>{t('cloudSyncAutoSync')}</div>
            <div className={styles.rowDesc}>{t('cloudSyncAutoSyncDesc')}</div>
          </div>
          <SyncSwitch
            checked={config.autoSync}
            ariaLabel={t('cloudSyncAutoSync')}
            onChange={(checked) => updateCloudSyncConfig({ autoSync: checked })}
          />
        </div>

        <button
          type="button"
          className={clsx(styles.row, styles.rowDivider, styles.rowButton)}
          onClick={onOpenBackend}
        >
          <span className={styles.rowTitle}>{t('cloudSyncStorageService')}</span>
          <span className={styles.rowRight}>
            <span>{backendLabel}</span>
            <ChevronRightIcon />
          </span>
        </button>

        <button
          type="button"
          className={clsx(styles.row, styles.rowDivider, styles.rowButton)}
          onClick={onOpenEncryption}
        >
          <span className={styles.rowTitle}>{t('cloudSyncE2ee')}</span>
          <span
            className={clsx(
              styles.rowRight,
              needsUnlock
                ? styles.rowRightWarning
                : config.e2eeEnabled
                  ? styles.rowRightSuccess
                  : undefined
            )}
          >
            <span>
              {needsUnlock
                ? t('cloudSyncE2eeNeedsUnlock')
                : config.e2eeEnabled
                  ? t('cloudSyncE2eeOn')
                  : t('cloudSyncE2eeOff')}
            </span>
            <ChevronRightIcon />
          </span>
        </button>
      </div>

      {/* 卡片 3：同步内容 */}
      <div className={styles.sectionHeading}>{t('cloudSyncContentSection')}</div>
      <div className={styles.card}>
        <div className={styles.row}>
          <div className={styles.rowText}>
            <div className={styles.rowTitle}>{t('cloudSyncChats')}</div>
            <div className={styles.rowDesc}>{t('cloudSyncChatsDesc')}</div>
          </div>
          <SyncSwitch
            checked={config.syncChats}
            ariaLabel={t('cloudSyncChats')}
            onChange={(checked) =>
              updateCloudSyncConfig({
                syncChats: checked,
                syncAttachments: checked ? config.syncAttachments : false,
              })
            }
          />
        </div>

        <div className={clsx(styles.row, styles.rowDivider)}>
          <div className={styles.rowText}>
            <div className={styles.rowTitle}>{t('cloudSyncAttachments')}</div>
            <div className={styles.rowDesc}>
              {config.syncChats
                ? t('cloudSyncAttachmentsDesc', { limit: maxFileMb })
                : t('cloudSyncAttachmentsRequiresChats')}
            </div>
          </div>
          <SyncSwitch
            checked={config.syncChats && config.syncAttachments}
            disabled={!config.syncChats}
            ariaLabel={t('cloudSyncAttachments')}
            onChange={(checked) => updateCloudSyncConfig({ syncAttachments: checked })}
          />
        </div>

        <div className={clsx(styles.row, styles.rowDivider)}>
          <div className={styles.rowText}>
            <div className={styles.rowTitle}>{t('cloudSyncSettings')}</div>
            <div className={styles.rowDesc}>
              {config.e2eeEnabled
                ? t('cloudSyncSettingsDescEncrypted')
                : t('cloudSyncSettingsDescPlain')}
            </div>
          </div>
          <SyncSwitch
            checked={config.syncSettings}
            ariaLabel={t('cloudSyncSettings')}
            onChange={(checked) => updateCloudSyncConfig({ syncSettings: checked })}
          />
        </div>
      </div>
    </div>
  )
}

export const CloudSyncBackendView = ({
  onBack,
  onSaved,
  hideBack = false,
}: {
  onBack?: () => void
  onSaved: (info: { needsUnlock: boolean }) => void
  hideBack?: boolean
}) => {
  const t = useTranslate()
  const locale = useSettings((s) => s.locale)
  const initialConfig = useCloudSyncStore.getState().config
  const initialSecrets = useCloudSyncStore.getState().secrets

  const [draftConfig, setDraftConfig] = useState<CloudSyncConfig>(() => structuredClone(initialConfig))
  const [draftSecrets, setDraftSecrets] = useState<CloudSyncSecrets>(() => ({ ...initialSecrets }))
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  const setKind = (backendKind: SyncBackendKind) => {
    setFeedback(null)
    setDraftConfig((prev) => ({ ...prev, backendKind }))
  }

  const selectWebDavPreset = (preset: WebDavPreset) => {
    setFeedback(null)
    const info = WEBDAV_PRESETS[preset]
    setDraftConfig((prev) => ({
      ...prev,
      webdav: {
        ...prev.webdav,
        preset,
        serverUrl: info.serverUrl,
        dir: prev.webdav.dir || info.dir,
      },
    }))
  }

  const selectS3Preset = (preset: S3Preset) => {
    setFeedback(null)
    const info = S3_PRESETS[preset]
    setDraftConfig((prev) => ({
      ...prev,
      s3: {
        ...prev.s3,
        preset,
        region: info.region,
        pathStyle: info.pathStyle,
        prefix: prev.s3.prefix || info.prefix,
      },
    }))
  }

  const onTest = async () => {
    if (!isBackendConfigured(draftConfig, draftSecrets)) {
      setFeedback({ kind: 'error', text: t('cloudSyncFieldRequired') })
      return
    }
    setTesting(true)
    setFeedback(null)
    try {
      const res = await testCloudSyncConnection(draftConfig, draftSecrets)
      setFeedback({ kind: 'success', text: t('cloudSyncTestSuccess', { detail: res.detail }) })
    } catch (error) {
      setFeedback({
        kind: 'error',
        text: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setTesting(false)
    }
  }

  const onSave = async () => {
    if (!isBackendConfigured(draftConfig, draftSecrets)) {
      setFeedback({ kind: 'error', text: t('cloudSyncFieldRequired') })
      return
    }
    setSaving(true)
    setFeedback(null)
    try {
      const res = await testCloudSyncConnection(draftConfig, draftSecrets)
      const remoteVaultKey = res.remoteVaultKey
      const hasMatchingLocalDek = Boolean(
        remoteVaultKey &&
          draftSecrets.vaultId === remoteVaultKey.vaultId &&
          draftSecrets.vaultDekBase64
      )
      const needsUnlock = Boolean(remoteVaultKey && !hasMatchingLocalDek)

      persistCloudSyncSecrets(draftSecrets)
      persistCloudSyncConfig({
        ...draftConfig,
        enabled: true,
        e2eeEnabled: remoteVaultKey ? true : draftConfig.e2eeEnabled,
      })
      setCloudSyncRuntimeState({
        needsUnlock,
        remoteVaultKey,
        phase: needsUnlock ? 'needs_unlock' : 'idle',
        lastError: null,
      })
      onSaved({ needsUnlock })
    } catch (error) {
      setFeedback({
        kind: 'error',
        text: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setSaving(false)
    }
  }

  const busy = testing || saving

  return (
    <div className={styles.root}>
      {!hideBack ? (
        <div className={styles.subHeader}>
          <button type="button" className={styles.backButton} onClick={onBack}>
            <ChevronLeftIcon />
            <span>{t('cloudSyncBack')}</span>
          </button>
          <span className={styles.subTitle}>{t('cloudSyncStorageService')}</span>
        </div>
      ) : null}

      <div className={styles.segmented} role="tablist" aria-label={t('cloudSyncStorageService')}>
        {(
          [
            { kind: 's3', label: t('cloudSyncTabS3') },
            { kind: 'webdav', label: t('cloudSyncTabWebDav') },
            { kind: 'github', label: t('cloudSyncTabGithub') },
          ] as const
        ).map((tab) => (
          <button
            key={tab.kind}
            type="button"
            role="tab"
            aria-selected={draftConfig.backendKind === tab.kind}
            className={clsx(
              styles.segmentTab,
              draftConfig.backendKind === tab.kind && styles.segmentTabActive
            )}
            onClick={() => setKind(tab.kind)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className={styles.card}>
        <div className={styles.cardBody}>
          {draftConfig.backendKind === 'webdav' ? (
            <>
              <div className={styles.pills}>
                {(['jianguoyun', 'nas', 'custom'] as const).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={clsx(
                      styles.pill,
                      draftConfig.webdav.preset === preset && styles.pillActive
                    )}
                    onClick={() => selectWebDavPreset(preset)}
                  >
                    {locale === 'zh-CN'
                      ? WEBDAV_PRESETS[preset].labelZh
                      : WEBDAV_PRESETS[preset].labelEn}
                  </button>
                ))}
              </div>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncWebDavServerUrl')}</span>
                <input
                  className={styles.input}
                  type="url"
                  placeholder="https://dav.jianguoyun.com/dav/"
                  value={draftConfig.webdav.serverUrl}
                  onChange={(e) =>
                    setDraftConfig((prev) => ({
                      ...prev,
                      webdav: { ...prev.webdav, serverUrl: e.target.value },
                    }))
                  }
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncWebDavUsername')}</span>
                <input
                  className={styles.input}
                  type="text"
                  autoComplete="username"
                  placeholder="user@example.com"
                  value={draftConfig.webdav.username}
                  onChange={(e) =>
                    setDraftConfig((prev) => ({
                      ...prev,
                      webdav: { ...prev.webdav, username: e.target.value },
                    }))
                  }
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncWebDavPassword')}</span>
                <input
                  className={styles.input}
                  type="password"
                  autoComplete="current-password"
                  placeholder="••••••••••••••••"
                  value={draftSecrets.webdavPassword}
                  onChange={(e) =>
                    setDraftSecrets((prev) => ({ ...prev, webdavPassword: e.target.value }))
                  }
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncWebDavDir')}</span>
                <input
                  className={styles.input}
                  type="text"
                  placeholder="/ChatDemo"
                  value={draftConfig.webdav.dir}
                  onChange={(e) =>
                    setDraftConfig((prev) => ({
                      ...prev,
                      webdav: { ...prev.webdav, dir: e.target.value },
                    }))
                  }
                />
              </label>
            </>
          ) : draftConfig.backendKind === 's3' ? (
            <>
              <div className={styles.pills}>
                {(['r2', 'oss', 'custom'] as const).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={clsx(
                      styles.pill,
                      draftConfig.s3.preset === preset && styles.pillActive
                    )}
                    onClick={() => selectS3Preset(preset)}
                  >
                    {locale === 'zh-CN' ? S3_PRESETS[preset].labelZh : S3_PRESETS[preset].labelEn}
                  </button>
                ))}
              </div>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncS3Endpoint')}</span>
                <input
                  className={styles.input}
                  type="url"
                  placeholder="https://<account>.r2.cloudflarestorage.com"
                  value={draftConfig.s3.endpoint}
                  onChange={(e) =>
                    setDraftConfig((prev) => ({
                      ...prev,
                      s3: { ...prev.s3, endpoint: e.target.value },
                    }))
                  }
                />
              </label>

              <div className={styles.fieldRow}>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>{t('cloudSyncS3Bucket')}</span>
                  <input
                    className={styles.input}
                    type="text"
                    placeholder="my-chat-sync"
                    value={draftConfig.s3.bucket}
                    onChange={(e) =>
                      setDraftConfig((prev) => ({
                        ...prev,
                        s3: { ...prev.s3, bucket: e.target.value },
                      }))
                    }
                  />
                </label>

                <label className={styles.field}>
                  <span className={styles.fieldLabel}>{t('cloudSyncS3Region')}</span>
                  <input
                    className={styles.input}
                    type="text"
                    placeholder="auto"
                    value={draftConfig.s3.region}
                    onChange={(e) =>
                      setDraftConfig((prev) => ({
                        ...prev,
                        s3: { ...prev.s3, region: e.target.value },
                      }))
                    }
                  />
                </label>
              </div>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncS3AccessKeyId')}</span>
                <input
                  className={styles.input}
                  type="text"
                  autoComplete="off"
                  value={draftSecrets.s3AccessKeyId}
                  onChange={(e) =>
                    setDraftSecrets((prev) => ({ ...prev, s3AccessKeyId: e.target.value }))
                  }
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncS3SecretAccessKey')}</span>
                <input
                  className={styles.input}
                  type="password"
                  autoComplete="off"
                  value={draftSecrets.s3SecretAccessKey}
                  onChange={(e) =>
                    setDraftSecrets((prev) => ({ ...prev, s3SecretAccessKey: e.target.value }))
                  }
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncS3Prefix')}</span>
                <input
                  className={styles.input}
                  type="text"
                  placeholder="chat-demo/"
                  value={draftConfig.s3.prefix}
                  onChange={(e) =>
                    setDraftConfig((prev) => ({
                      ...prev,
                      s3: { ...prev.s3, prefix: e.target.value },
                    }))
                  }
                />
              </label>

              <div className={styles.rowCompact}>
                <span className={styles.fieldLabel}>{t('cloudSyncS3PathStyle')}</span>
                <SyncSwitch
                  checked={draftConfig.s3.pathStyle}
                  ariaLabel={t('cloudSyncS3PathStyle')}
                  onChange={(checked) =>
                    setDraftConfig((prev) => ({ ...prev, s3: { ...prev.s3, pathStyle: checked } }))
                  }
                />
              </div>

              <div className={styles.rowCompact}>
                <span className={styles.fieldLabel}>{t('cloudSyncS3UseProxy')}</span>
                <SyncSwitch
                  checked={Boolean(draftConfig.s3.useProxy)}
                  ariaLabel={t('cloudSyncS3UseProxy')}
                  onChange={(checked) =>
                    setDraftConfig((prev) => ({ ...prev, s3: { ...prev.s3, useProxy: checked } }))
                  }
                />
              </div>
            </>
          ) : (
            <>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncGithubRepo')}</span>
                <input
                  className={styles.input}
                  type="text"
                  placeholder="owner/chat-demo-sync"
                  value={draftConfig.github.repo}
                  onChange={(e) =>
                    setDraftConfig((prev) => ({
                      ...prev,
                      github: { ...prev.github, repo: e.target.value },
                    }))
                  }
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncGithubBranch')}</span>
                <input
                  className={styles.input}
                  type="text"
                  placeholder="main"
                  value={draftConfig.github.branch}
                  onChange={(e) =>
                    setDraftConfig((prev) => ({
                      ...prev,
                      github: { ...prev.github, branch: e.target.value },
                    }))
                  }
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncGithubToken')}</span>
                <input
                  className={styles.input}
                  type="password"
                  autoComplete="off"
                  placeholder="github_pat_..."
                  value={draftSecrets.githubToken}
                  onChange={(e) =>
                    setDraftSecrets((prev) => ({ ...prev, githubToken: e.target.value }))
                  }
                />
              </label>

              <div className={styles.noticeAmber}>{t('cloudSyncGithubHint')}</div>
            </>
          )}
        </div>
      </div>

      {feedback ? (
        <div className={feedback.kind === 'success' ? styles.noticeGreen : styles.noticeRed}>
          {feedback.text}
        </div>
      ) : null}

      <div className={styles.buttonPair}>
        <Button variant="outlined" size="m" disabled={busy} onClick={() => void onTest()}>
          {testing ? t('cloudSyncTesting') : t('cloudSyncTestConnection')}
        </Button>
        <Button variant="primary" size="m" disabled={busy} onClick={() => void onSave()}>
          {saving ? t('cloudSyncSaving') : t('cloudSyncSave')}
        </Button>
      </div>
    </div>
  )
}

export const CloudSyncEncryptionView = ({
  onBack,
  onUnlocked,
  hideBack = false,
}: {
  onBack?: () => void
  onUnlocked?: () => void
  hideBack?: boolean
}) => {
  const t = useTranslate()
  const { config, needsUnlock } = useCloudSyncStore()

  const [passphrase, setPassphrase] = useState('')
  const [confirmPassphrase, setConfirmPassphrase] = useState('')
  const [currentPassphrase, setCurrentPassphrase] = useState('')
  const [newPassphrase, setNewPassphrase] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [successMsg, setSuccessMsg] = useState<string | null>(null)
  const [confirmDisable, setConfirmDisable] = useState(false)

  const strength = evaluatePassphraseStrength(passphrase)
  const strengthText =
    strength.label === 'weak'
      ? t('cloudSyncStrengthWeak')
      : strength.label === 'medium'
        ? t('cloudSyncStrengthMedium')
        : strength.label === 'strong'
          ? t('cloudSyncStrengthStrong')
          : ''

  const handleEnable = async () => {
    setError(null)
    if (passphrase.length < 8) {
      setError(t('cloudSyncPassphraseTooShort'))
      return
    }
    if (passphrase !== confirmPassphrase) {
      setError(t('cloudSyncPassphraseMismatch'))
      return
    }
    setBusy(true)
    try {
      await enableCloudSyncE2ee(passphrase)
      setPassphrase('')
      setConfirmPassphrase('')
      onBack?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleUnlock = async () => {
    setError(null)
    if (!passphrase) {
      setError(t('cloudSyncFieldRequired'))
      return
    }
    setBusy(true)
    try {
      const res = await unlockCloudSync(passphrase)
      if (res.status === 'error') {
        throw res.error
      }
      setPassphrase('')
      if (onUnlocked) {
        onUnlocked()
      } else {
        onBack?.()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleChangePassphrase = async () => {
    setError(null)
    setSuccessMsg(null)
    if (!currentPassphrase || newPassphrase.length < 8) {
      setError(t('cloudSyncPassphraseTooShort'))
      return
    }
    setBusy(true)
    try {
      await changeCloudSyncPassphrase(currentPassphrase, newPassphrase)
      setCurrentPassphrase('')
      setNewPassphrase('')
      setSuccessMsg(t('cloudSyncPassphraseUpdated'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDisable = async () => {
    setError(null)
    setBusy(true)
    try {
      await disableCloudSyncE2ee()
      setConfirmDisable(false)
      onBack?.()
    } catch (err) {
      setConfirmDisable(false)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.root}>
      {!hideBack ? (
        <div className={styles.subHeader}>
          <button type="button" className={styles.backButton} onClick={onBack}>
            <ChevronLeftIcon />
            <span>{t('cloudSyncBack')}</span>
          </button>
          <span className={styles.subTitle}>
            {needsUnlock ? t('cloudSyncUnlockAction') : t('cloudSyncE2ee')}
          </span>
        </div>
      ) : null}

      {needsUnlock ? (
        <div className={styles.card}>
          <div className={styles.cardBody}>
            <div className={styles.rowTitle}>{t('cloudSyncUnlockTitle')}</div>
            <div className={styles.rowDesc}>{t('cloudSyncUnlockDesc')}</div>

            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('cloudSyncPassphraseInputLabel')}</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="current-password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    void handleUnlock()
                  }
                }}
              />
            </label>

            {error ? <div className={styles.noticeRed}>{error}</div> : null}

            <Button
              variant="primary"
              size="m"
              className={styles.primaryAction}
              disabled={busy}
              onClick={() => void handleUnlock()}
            >
              {busy ? t('cloudSyncUnlocking') : t('cloudSyncUnlockAndSync')}
            </Button>
          </div>
        </div>
      ) : config.e2eeEnabled ? (
        <>
          <div className={styles.noticeGreen}>✓ {t('cloudSyncE2eeActiveBanner')}</div>

          <div className={styles.card}>
            <div className={styles.cardBody}>
              <div className={styles.rowTitle}>{t('cloudSyncChangePassphraseTitle')}</div>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncCurrentPassphrase')}</span>
                <input
                  className={styles.input}
                  type="password"
                  autoComplete="current-password"
                  value={currentPassphrase}
                  onChange={(e) => setCurrentPassphrase(e.target.value)}
                />
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('cloudSyncNewPassphrase')}</span>
                <input
                  className={styles.input}
                  type="password"
                  autoComplete="new-password"
                  value={newPassphrase}
                  onChange={(e) => setNewPassphrase(e.target.value)}
                />
              </label>

              {error ? <div className={styles.noticeRed}>{error}</div> : null}
              {successMsg ? <div className={styles.noticeGreen}>{successMsg}</div> : null}

              <Button
                variant="primary"
                size="m"
                className={styles.primaryAction}
                disabled={busy}
                onClick={() => void handleChangePassphrase()}
              >
                {busy ? t('cloudSyncUpdatingPassphrase') : t('cloudSyncUpdatePassphraseButton')}
              </Button>
            </div>
          </div>

          <Button
            variant="dangerOutlined"
            size="m"
            className={styles.primaryAction}
            disabled={busy}
            onClick={() => setConfirmDisable(true)}
          >
            {t('cloudSyncDisableE2eeButton')}
          </Button>

          {confirmDisable ? (
            <Modal
              title={t('cloudSyncDisableE2eeConfirmTitle')}
              onClose={() => {
                if (!busy) {
                  setConfirmDisable(false)
                }
              }}
              footer={
                <>
                  <Button
                    variant="outlined"
                    size="m"
                    disabled={busy}
                    onClick={() => setConfirmDisable(false)}
                  >
                    {t('cancel')}
                  </Button>
                  <Button
                    variant="danger"
                    size="m"
                    disabled={busy}
                    onClick={() => void handleDisable()}
                  >
                    {busy ? t('cloudSyncDisablingE2ee') : t('cloudSyncDisableE2eeButton')}
                  </Button>
                </>
              }
            >
              <div>{t('cloudSyncDisableE2eeConfirmDesc')}</div>
            </Modal>
          ) : null}
        </>
      ) : (
        <div className={styles.card}>
          <div className={styles.cardBody}>
            <div className={styles.rowTitle}>{t('cloudSyncSetPassphraseTitle')}</div>
            <div className={styles.rowDesc}>{t('cloudSyncSetPassphraseDesc')}</div>

            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('cloudSyncPassphraseLabel')}</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="new-password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
              />
            </label>

            {strength.level > 0 ? (
              <div className={styles.strengthWrap} aria-live="polite">
                <div className={styles.strengthBars}>
                  {[1, 2, 3].map((step) => (
                    <span
                      key={step}
                      className={clsx(
                        styles.strengthSeg,
                        strength.level >= step &&
                          (strength.level === 1
                            ? styles.strengthWeak
                            : strength.level === 2
                              ? styles.strengthMedium
                              : styles.strengthStrong)
                      )}
                    />
                  ))}
                </div>
                <span className={styles.strengthLabel}>{strengthText}</span>
              </div>
            ) : null}

            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('cloudSyncConfirmPassphraseLabel')}</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="new-password"
                value={confirmPassphrase}
                onChange={(e) => setConfirmPassphrase(e.target.value)}
              />
            </label>

            <div className={styles.noticeAmber}>{t('cloudSyncPassphraseWarning')}</div>

            {error ? <div className={styles.noticeRed}>{error}</div> : null}

            <Button
              variant="primary"
              size="m"
              className={styles.primaryAction}
              disabled={busy}
              onClick={() => void handleEnable()}
            >
              {busy ? t('cloudSyncEnablingE2ee') : t('cloudSyncEnableE2eeButton')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

export const CloudSyncRestoreDialog = ({
  onClose,
  onRestored,
}: {
  onClose: () => void
  onRestored: () => void
}) => {
  const t = useTranslate()
  const [step, setStep] = useState<'backend' | 'unlock'>('backend')

  const finishRestore = () => {
    showToast({ key: 'cloudSyncRestoreSuccess' })
    onRestored()
    onClose()
  }

  return (
    <Modal
      title={t('cloudSyncRestoreTitle')}
      closable
      className={styles.restoreModal}
      onClose={onClose}
    >
      {step === 'backend' ? (
        <CloudSyncBackendView
          hideBack
          onSaved={({ needsUnlock }) => {
            if (needsUnlock) {
              setStep('unlock')
              return
            }
            void triggerManualCloudSync().then((res) => {
              if (res.status === 'needs_unlock') {
                setStep('unlock')
              } else if (res.status === 'ok') {
                finishRestore()
              }
            })
          }}
        />
      ) : (
        <CloudSyncEncryptionView
          onBack={() => setStep('backend')}
          onUnlocked={finishRestore}
        />
      )}
    </Modal>
  )
}
