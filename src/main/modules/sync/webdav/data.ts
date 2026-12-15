import crypto from 'node:crypto'

export const md5Hex = (data: string | Buffer): string => crypto.createHash('md5').update(data).digest('hex')

/** 稳定序列化：对象 key 排序，用于内容哈希比较（避免 key 顺序不同导致误判） */
export const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter(key => record[key] !== undefined)
    .sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

export const hashObject = (value: unknown): string => md5Hex(stableStringify(value))

/* ------------------------------ 音乐列表 ------------------------------ */

const isMusicInfo = (item: unknown): item is LX.Music.MusicInfo => {
  if (!item || typeof item !== 'object') return false
  const info = item as Record<string, unknown>
  return (typeof info.id === 'string' || typeof info.id === 'number') && typeof info.name === 'string'
}

/**
 * 规范化来自本机或云端的列表数据，统一字段顺序并过滤非法项（云端文件可能被外部修改）
 */
export const normalizeListData = (data: unknown): LX.Sync.List.ListData => {
  const raw = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
  const userList: LX.List.UserListInfoFull[] = []
  if (Array.isArray(raw.userList)) {
    for (const item of raw.userList) {
      if (!item || typeof item !== 'object') continue
      const list = item as Record<string, any>
      if (typeof list.id !== 'string' || !list.id) continue
      userList.push({
        id: list.id,
        name: typeof list.name === 'string' ? list.name : '',
        ...(typeof list.source === 'string' ? { source: list.source as LX.OnlineSource } : {}),
        ...(typeof list.sourceListId === 'string' || typeof list.sourceListId === 'number'
          ? { sourceListId: String(list.sourceListId) }
          : {}),
        locationUpdateTime: typeof list.locationUpdateTime === 'number' ? list.locationUpdateTime : null,
        list: Array.isArray(list.list) ? list.list.filter(isMusicInfo) : [],
      })
    }
  }
  return {
    defaultList: Array.isArray(raw.defaultList) ? raw.defaultList.filter(isMusicInfo) : [],
    loveList: Array.isArray(raw.loveList) ? raw.loveList.filter(isMusicInfo) : [],
    userList,
  }
}

const handleMergeList = (
  sourceList: LX.Music.MusicInfo[],
  targetList: LX.Music.MusicInfo[],
  addMusicLocationType: LX.AddMusicLocationType,
): LX.Music.MusicInfo[] => {
  const map = new Map<string | number, LX.Music.MusicInfo>()
  const ids: Array<string | number> = []
  switch (addMusicLocationType) {
    case 'top': {
      const newList = [...targetList, ...sourceList]
      for (let i = newList.length - 1; i > -1; i--) {
        const item = newList[i]
        if (map.has(item.id)) continue
        ids.unshift(item.id)
        map.set(item.id, item)
      }
      break
    }
    case 'bottom':
    default: {
      const newList = [...sourceList, ...targetList]
      for (const item of newList) {
        if (map.has(item.id)) continue
        ids.push(item.id)
        map.set(item.id, item)
      }
      break
    }
  }
  return ids.map(id => map.get(id)).filter((item): item is LX.Music.MusicInfo => item != null)
}

/**
 * 合并两边列表数据（与洛雪现有数据同步的「合并」逻辑保持一致：同 id 歌曲去重，列表合并）
 * @param localListData 本机数据（作为合并源，优先级更高）
 * @param remoteListData 云端数据
 * @param addMusicLocationType 歌曲添加到列表顶部/底部
 */
export const mergeListData = (
  localListData: LX.Sync.List.ListData,
  remoteListData: LX.Sync.List.ListData,
  addMusicLocationType: LX.AddMusicLocationType,
): LX.Sync.List.ListData => {
  const newListData: LX.Sync.List.ListData = {
    defaultList: handleMergeList(localListData.defaultList, remoteListData.defaultList, addMusicLocationType),
    loveList: handleMergeList(localListData.loveList, remoteListData.loveList, addMusicLocationType),
    userList: [],
  }
  const localUserList = localListData.userList.map(list => ({ ...list, list: [...list.list] }))
  const userListDataObj = new Map(localUserList.map(list => [list.id, list]))
  newListData.userList = [...localUserList]

  remoteListData.userList.forEach((list, index) => {
    const targetUpdateTime = list?.locationUpdateTime ?? 0
    const sourceList = userListDataObj.get(list.id)
    if (sourceList) {
      sourceList.list = handleMergeList(sourceList.list, list.list, addMusicLocationType)

      const sourceUpdateTime = sourceList?.locationUpdateTime ?? 0
      if (targetUpdateTime >= sourceUpdateTime) return
      // 调整位置
      const currentIndex = newListData.userList.findIndex(l => l.id === list.id)
      if (currentIndex < 0) return
      const [newList] = newListData.userList.splice(currentIndex, 1)
      newList.locationUpdateTime = targetUpdateTime
      newListData.userList.splice(index, 0, newList)
    } else {
      if (targetUpdateTime) {
        newListData.userList.splice(index, 0, list)
      } else {
        newListData.userList.push(list)
      }
    }
  })

  return newListData
}

export const getListDataHash = (data: LX.Sync.List.ListData): string => hashObject(data)

/* ------------------------------ 自定义音源 ------------------------------ */

/**
 * 规范化完整自定义源数据（带 script），过滤非法项并按 id 去重
 */
export const normalizeUserApis = (data: unknown): LX.UserApi.UserApiInfoFull[] => {
  if (!Array.isArray(data)) return []
  const result: LX.UserApi.UserApiInfoFull[] = []
  const usedIds = new Set<string>()
  for (const item of data) {
    if (!item || typeof item !== 'object') continue
    const api = item as Record<string, unknown>
    if (typeof api.id !== 'string' || !api.id || typeof api.script !== 'string' || !api.script) continue
    if (usedIds.has(api.id)) continue
    usedIds.add(api.id)
    result.push({
      id: api.id,
      name: typeof api.name === 'string' ? api.name : '',
      description: typeof api.description === 'string' ? api.description : '',
      ...(typeof api.author === 'string' && api.author ? { author: api.author } : {}),
      ...(typeof api.homepage === 'string' && api.homepage ? { homepage: api.homepage } : {}),
      ...(typeof api.version === 'string' && api.version ? { version: api.version } : {}),
      allowShowUpdateAlert: typeof api.allowShowUpdateAlert === 'boolean' ? api.allowShowUpdateAlert : true,
      script: api.script,
    })
  }
  return result
}

/** 判断两份完整音源列表是否一致（按顺序比较 id 与脚本内容） */
export const isSameUserApis = (a: LX.UserApi.UserApiInfoFull[], b: LX.UserApi.UserApiInfoFull[]): boolean => {
  if (a.length !== b.length) return false
  return a.every((api, index) => api.id === b[index].id && api.script === b[index].script)
}

/**
 * 合并本机与云端的自定义音源（三向合并）
 * - markerSources: 上次同步成功时每个音源的脚本哈希 { id: md5(script) }；为 null/undefined 表示首次同步
 * - 首次同步：两侧并集（按 id 去重），并去除脚本内容重复的条目
 * - 之后：本机删除会同步删除云端；云端删除会同步删除本机（本机未修改时）；新增/修改双向合并
 * @param local 本机完整音源
 * @param remote 云端完整音源
 * @param markerSources 上次同步标记
 */
export const mergeUserApis = (
  local: LX.UserApi.UserApiInfoFull[],
  remote: LX.UserApi.UserApiInfoFull[],
  markerSources?: Record<string, string> | null,
): LX.UserApi.UserApiInfoFull[] => {
  const localMap = new Map(local.map(api => [api.id, api]))
  const remoteMap = new Map(remote.map(api => [api.id, api]))
  const result: LX.UserApi.UserApiInfoFull[] = []
  const addedIds = new Set<string>()
  const push = (api: LX.UserApi.UserApiInfoFull) => {
    if (addedIds.has(api.id)) return
    addedIds.add(api.id)
    result.push(api)
  }

  if (!markerSources) {
    // 首次同步：并集
    for (const api of local) push(api)
    for (const api of remote) push(api)
  } else {
    for (const api of local) {
      const remoteApi = remoteMap.get(api.id)
      const inMarker = Object.prototype.hasOwnProperty.call(markerSources, api.id)
      if (remoteApi) {
        if (!inMarker) {
          // 两边都出现但上次没同步过（例如另一台设备新增后本机又导入了不同 id 的同内容源，后面按内容去重）
          push(api)
          continue
        }
        const localChanged = md5Hex(api.script) !== markerSources[api.id]
        const remoteChanged = md5Hex(remoteApi.script) !== markerSources[api.id]
        // 本机没改而云端改了 → 采用云端；否则本机优先
        push(!localChanged && remoteChanged ? remoteApi : api)
      } else if (!inMarker) {
        // 本机新增
        push(api)
      } else if (md5Hex(api.script) !== markerSources[api.id]) {
        // 云端已删但本机改过 → 保留本机并重新上传
        push(api)
      }
      // 其余情况：云端已删除且本机未改 → 跟随删除
    }
    for (const api of remote) {
      if (localMap.has(api.id)) continue
      const inMarker = Object.prototype.hasOwnProperty.call(markerSources, api.id)
      if (!inMarker) push(api) // 云端新增
      // 标记中存在但本机没有 → 本机已删除，不复活
    }
  }

  // 脚本内容相同的条目只保留一个（两台设备各自导入同一脚本会得到不同 id）
  const usedHashes = new Set<string>()
  return result.filter(api => {
    const hash = md5Hex(api.script)
    if (usedHashes.has(hash)) return false
    usedHashes.add(hash)
    return true
  })
}
