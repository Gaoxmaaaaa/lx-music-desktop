import registerUserApi from './userApi'
import registerWinMain, { sendEvent, sendUserApiListChanged } from './winMain'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { initWebdavSync, setWebdavNotifier } from './sync/webdav'
import registerHotKey from './hotKey'
import registerTray from './tray'
import registerAppMenu from './appMenu'
import registerWinLyric from './winLyric'
import registerCommonRenderers from './commonRenderers'

let isRegistered = false
export default () => {
  if (isRegistered) return
  registerUserApi()
  registerCommonRenderers()
  registerWinMain()
  registerHotKey()
  registerTray()
  registerAppMenu()
  registerWinLyric()
  setWebdavNotifier({
    sendStatus: (status) => {
      sendEvent(WIN_MAIN_RENDERER_EVENT_NAME.webdav_sync_status, status)
    },
    sendUserApiList: sendUserApiListChanged,
  })
  initWebdavSync()
  isRegistered = true
}
