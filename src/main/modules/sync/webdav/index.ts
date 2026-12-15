import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { log } from '@common/utils'
import { getLocalListData, setLocalListData } from '@main/modules/sync/listEvent'
import { applySyncedApiList } from '@main/modules/userApi'
import { getUserApisFullData } from '@main/modules/userApi/utils'
import { WebdavClient, WebdavError, formatHttpError, normalizeRemoteDir } from './client'
import {
  getListDataHash,
  isSameUserApis,
  md5Hex,
  mergeListData,
  mergeUserApis,
  normalizeListData,
  normalizeUserApis,
} from './data'

interface MarkerFile {
  schema: number
  lastSyncAt?: number
  list?: {
    hash: string
    syncedAt: number
  }
  sources?: Record<string, string>
}

export interface WebdavNotifier {
  sendStatus: (status: LX.Sync.WebdavSyncStatus) => void
  sendUserApiList: (list: LX.UserApi.UserApiInfo[]) => void
}

const SYNC_INTERVAL = 5 * 60 * 1000
const INITIAL_SYNC_DELAY = 5000
const LIST_FILE_NAME = 'list.json'
const SOURCES_FILE_NAME = 'sources.json'
const MARKER_FILE_NAME = 'sync-webdav-state.json'

const RELATED_SETTING_KEYS: Array<keyof LX.AppSetting> = [
  'sync.webdav.enable',
  'sync.webdav.url',
  'sync.webdav.path',
  'sync.webdav.username',
  'sync.webdav.password',
  'sync.webdav.syncList',
  'sync.webdav.syncSources',
  'sync.webdav.conflictMode',
]

const state: LX.Sync.WebdavSyncStatus = {
  status: 'idle',
  message: '',
  lastSyncAt: 0,
  syncing: false,
}

let notifier: WebdavNotifier | null = null
let timer: NodeJS.Timeout | null = null
let running = false
let initialized = false

export const setWebdavNotifier = (value: WebdavNotifier | null) => {
  notifier = value
}

const getErrorMessage = (err: unknown): string => {
  return err instanceof Error ? err.message : String(err)
}

const updateState = (patch: Partial<LX.Sync.WebdavSyncStatus>) => {
  Object.assign(state, patch)
  notifier?.sendStatus({ ...state })
}

export const getWebdavSyncStatus = (): LX.Sync.WebdavSyncStatus => {
  return { ...state }
}

/* ------------------------------------------------------------------ */
/* 本地同步标记                                                         */
/* ------------------------------------------------------------------ */

const getMarkerPath = () => path.join(global.lxDataPath, MARKER_FILE_NAME)

const readMarker = (): MarkerFile | null => {
  const filePath = getMarkerPath()
  if (!fs.existsSync(filePath)) return null
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8')) as MarkerFile
    if (!data || typeof data !== 'object' || data.schema !== 1) return null
    if (data.sources != null && typeof data.sources !== 'object') delete data.sources
    if (data.list != null && typeof data.list !== 'object') delete data.list
    return data
  } catch (err) {
    log.warn('webdav sync: 读取同步标记失败，将按首次同步处理', err)
    return null
  }
}

const saveMarker = (marker: MarkerFile) => {
  const filePath = getMarkerPath()
  const tempPath = `${filePath}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tempPath, JSON.stringify(marker, null, 2), 'utf8')
    fs.renameSync(tempPath, filePath)
  } catch (err) {
    log.error('webdav sync: 写入同步标记失败', err)
    try {
      fs.rmSync(tempPath, { force: true })
    } catch {}
  }
}

/* ------------------------------------------------------------------ */
/* WebDAV 客户端                                                        */
/* ------------------------------------------------------------------ */

const createClient = (): WebdavClient => {
  const setting = global.lx.appSetting
  if (!setting['sync.webdav.url'].trim()) {
    throw new WebdavError('请先填写 WebDAV 服务地址（坚果云：https://dav.jianguoyun.com/dav/）')
  }
  if (!setting['sync.webdav.username'].trim()) {
    throw new WebdavError('请先填写 WebDAV 账号（坚果云为注册邮箱）')
  }
  return new WebdavClient({
    url: setting['sync.webdav.url'],
    username: setting['sync.webdav.username'].trim(),
    password: setting['sync.webdav.password'],
  })
}

const getBaseDir = () => normalizeRemoteDir(global.lx.appSetting['sync.webdav.path'] || '/lx-music')

/* ------------------------------------------------------------------ */
/* 音乐列表同步                                                         */
/* ------------------------------------------------------------------ */

const syncLists = async(client: WebdavClient, baseDir: string): Promise<{ localUpdated: boolean; remoteUpdated: boolean; hash: string }> => {
  const local = normalizeListData(await getLocalListData())

  const remoteBuf = await client.get(`${baseDir}/${LIST_FILE_NAME}`)
  let remote: LX.Sync.List.ListData | null = null
  if (remoteBuf) {
    let parsed: any
    try {
      parsed = JSON.parse(remoteBuf.toString('utf8'))
    } catch {
      throw new WebdavError(`云端 ${LIST_FILE_NAME} 不是有效的 JSON，已停止同步以免覆盖云端数据`)
    }
    remote = normalizeListData(parsed && typeof parsed === 'object' && 'data' in parsed ? parsed.data : parsed)
  }

  const mode = global.lx.appSetting['sync.webdav.conflictMode'] || 'merge'
  let merged: LX.Sync.List.ListData
  if (!remote || mode === 'localOverwrite') {
    merged = local
  } else if (mode === 'remoteOverwrite') {
    merged = remote
  } else {
    merged = mergeListData(local, remote, global.lx.appSetting['list.addMusicLocationType'] ?? 'bottom')
  }

  const mergedHash = getListDataHash(merged)
  const localUpdated = getListDataHash(local) !== mergedHash
  const remoteUpdated = !remote || getListDataHash(remote) !== mergedHash

  if (localUpdated) {
    await setLocalListData(merged)
  }
  if (remoteUpdated) {
    await client.put(`${baseDir}/${LIST_FILE_NAME}`, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      updatedBy: os.hostname(),
      data: merged,
    }))
  }

  return { localUpdated, remoteUpdated, hash: mergedHash }
}

/* ------------------------------------------------------------------ */
/* 自定义音源同步                                                       */
/* ------------------------------------------------------------------ */

const syncSources = async(client: WebdavClient, baseDir: string, marker: MarkerFile): Promise<{ localUpdated: boolean; remoteUpdated: boolean }> => {
  const local = normalizeUserApis(getUserApisFullData())

  const remoteBuf = await client.get(`${baseDir}/${SOURCES_FILE_NAME}`)
  const remoteExists = remoteBuf != null
  let remote: LX.UserApi.UserApiInfoFull[] = []
  if (remoteBuf) {
    let parsed: any
    try {
      parsed = JSON.parse(remoteBuf.toString('utf8'))
    } catch {
      throw new WebdavError(`云端 ${SOURCES_FILE_NAME} 不是有效的 JSON，已停止同步以免覆盖云端数据`)
    }
    remote = normalizeUserApis(parsed?.userApis ?? parsed?.data?.userApis ?? [])
  }

  // 云端文件不存在（首次同步或云端被清空）时忽略旧标记，按并集处理，避免把本机音源误删
  const markerSources = remoteExists ? marker.sources ?? null : null
  const merged = mergeUserApis(local, remote, markerSources)

  const localUpdated = !isSameUserApis(local, merged)
  const remoteUpdated = !remoteExists || !isSameUserApis(remote, merged)

  if (localUpdated) {
    const apiList = await applySyncedApiList(merged)
    notifier?.sendUserApiList(apiList)
  }
  if (remoteUpdated) {
    await client.put(`${baseDir}/${SOURCES_FILE_NAME}`, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      updatedBy: os.hostname(),
      userApis: merged,
    }))
  }

  marker.sources = Object.fromEntries(merged.map(api => [api.id, md5Hex(api.script)]))
  return { localUpdated, remoteUpdated }
}

/* ------------------------------------------------------------------ */
/* 同步入口                                                             */
/* ------------------------------------------------------------------ */

/**
 * 执行一次 WebDAV 同步（手动触发或定时触发）
 */
export const runWebdavSync = async(): Promise<LX.Sync.WebdavSyncResult> => {
  if (running) return { ok: false, message: '正在同步中，请稍候' }

  const setting = global.lx.appSetting
  const wantList = !!setting['sync.webdav.syncList']
  const wantSources = !!setting['sync.webdav.syncSources']
  if (!wantList && !wantSources) return { ok: false, message: '请至少勾选「同步音乐列表」或「同步自定义音源」之一' }

  running = true
  updateState({ status: 'syncing', message: '', syncing: true })

  try {
    const client = createClient()
    const baseDir = getBaseDir()
    await client.ensureDir(baseDir)

    const marker: MarkerFile = readMarker() ?? { schema: 1 }
    const messages: string[] = []
    const result: LX.Sync.WebdavSyncResult = { ok: true, message: '' }

    if (wantList) {
      try {
        const res = await syncLists(client, baseDir)
        result.listUpdated = res.localUpdated
        result.remoteListUpdated = res.remoteUpdated
        marker.list = { hash: res.hash, syncedAt: Date.now() }
        saveMarker(marker)
        if (res.localUpdated) messages.push('已从云端更新音乐列表')
        if (res.remoteUpdated) messages.push('已上传音乐列表到云端')
      } catch (err) {
        throw new Error(`同步音乐列表失败：${getErrorMessage(err)}`)
      }
    }

    if (wantSources) {
      try {
        const res = await syncSources(client, baseDir, marker)
        result.sourcesUpdated = res.localUpdated
        result.remoteSourcesUpdated = res.remoteUpdated
        saveMarker(marker)
        if (res.localUpdated) messages.push('已从云端更新自定义音源')
        if (res.remoteUpdated) messages.push('已上传自定义音源到云端')
      } catch (err) {
        throw new Error(`同步自定义音源失败：${getErrorMessage(err)}`)
      }
    }

    marker.lastSyncAt = Date.now()
    saveMarker(marker)

    const message = messages.length ? messages.join('；') : '数据已是最新'
    result.message = message
    updateState({ status: 'success', message, lastSyncAt: marker.lastSyncAt, syncing: false })
    return result
  } catch (err) {
    const message = getErrorMessage(err)
    log.warn('webdav sync failed:', message)
    const result: LX.Sync.WebdavSyncResult = { ok: false, message }
    updateState({ status: 'error', message, syncing: false })
    return result
  } finally {
    running = false
  }
}

/**
 * 测试 WebDAV 连接（校验地址/账号/应用密码，不会创建目录、不会修改数据）
 */
export const testWebdavConnection = async(): Promise<LX.Sync.WebdavActionResult> => {
  try {
    const client = createClient()
    await client.checkConnection()
    const res = await client.propfind(getBaseDir(), '0')
    if (res.status === 207 || res.status === 200) return { ok: true, message: '连接成功，远程目录已存在' }
    if (res.status === 404) return { ok: true, message: '连接成功（远程目录尚不存在，首次同步会自动创建）' }
    if (res.status === 401) throw formatHttpError('连接 WebDAV 服务', res)
    return { ok: true, message: `连接成功（远程目录检查返回 HTTP ${res.status}，首次同步时会尝试自动创建）` }
  } catch (err) {
    return { ok: false, message: getErrorMessage(err) }
  }
}

/* ------------------------------------------------------------------ */
/* 定时调度                                                             */
/* ------------------------------------------------------------------ */

const clearTimer = () => {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
}

const canAutoSync = () => {
  const setting = global.lx.appSetting
  return !!setting['sync.webdav.enable'] &&
    !!setting['sync.webdav.url'].trim() &&
    !!(setting['sync.webdav.syncList'] || setting['sync.webdav.syncSources'])
}

const scheduleNext = (delay: number = SYNC_INTERVAL) => {
  clearTimer()
  if (!canAutoSync()) return
  timer = setTimeout(() => {
    timer = null
    void autoSyncTick()
  }, delay)
  timer.unref?.()
}

const autoSyncTick = async() => {
  try {
    if (canAutoSync() && !running) {
      // 未填写账号时不触发自动同步，避免定时产生无意义的错误状态（手动同步仍会给出明确提示）
      if (global.lx.appSetting['sync.webdav.username'].trim()) await runWebdavSync()
    }
  } finally {
    scheduleNext()
  }
}

/**
 * 初始化 WebDAV 同步：监听设置变化并启动定时同步
 */
export const initWebdavSync = () => {
  if (initialized) return
  initialized = true

  global.lx.event_app.on('updated_config', (keys) => {
    if (!keys.some(key => (RELATED_SETTING_KEYS as string[]).includes(key))) return
    if (keys.includes('sync.webdav.enable')) {
      scheduleNext(2000)
    } else if (global.lx.appSetting['sync.webdav.enable']) {
      // 其它 WebDAV 设置变化后重新计时，避免立即重复触发
      scheduleNext()
    }
  })

  global.lx.event_app.on('main_window_inited', () => {
    scheduleNext(INITIAL_SYNC_DELAY)
  })
}

/** 供调试/测试使用：取消定时器 */
export const stopWebdavSync = () => {
  clearTimer()
}
