<template lang="pug">
dd
  h3#sync_webdav {{ $t('setting__sync_webdav') }}
  .p.small {{ $t('setting__sync_webdav_tip') }}
dd
  .p
    base-checkbox(id="setting_sync_webdav_enable" :model-value="appSetting['sync.webdav.enable']" :disabled="!webdavConfigured" :label="$t('setting__sync_webdav_enable')" @update:model-value="updateSetting({ 'sync.webdav.enable': $event })")
  .p.small(v-if="!webdavConfigured") {{ $t('setting__sync_webdav_enable_tip') }}
dd
  .p
    .p.small {{ $t('setting__sync_webdav_url') }}
    div
      base-input(:class="$style.input" :model-value="form.url" :placeholder="$t('setting__sync_webdav_url_tip')" @update:model-value="form.url = $event" @change="saveForm")
  .p
    .p.small {{ $t('setting__sync_webdav_path') }}
    div
      base-input(:class="$style.input" :model-value="form.path" :placeholder="$t('setting__sync_webdav_path_tip')" @update:model-value="form.path = $event" @change="saveForm")
  .p
    .p.small {{ $t('setting__sync_webdav_username') }}
    div
      base-input(:class="$style.input" :model-value="form.username" :placeholder="$t('setting__sync_webdav_username_tip')" @update:model-value="form.username = $event" @change="saveForm")
  .p
    .p.small {{ $t('setting__sync_webdav_password') }}
    div
      base-input(:class="$style.input" type="password" :model-value="form.password" :placeholder="$t('setting__sync_webdav_password_tip')" @update:model-value="form.password = $event" @change="saveForm")
dd
  .p
    base-checkbox(id="setting_sync_webdav_sync_list" :model-value="appSetting['sync.webdav.syncList']" :label="$t('setting__sync_webdav_sync_list')" @update:model-value="updateSetting({ 'sync.webdav.syncList': $event })")
    base-checkbox.gap-left(id="setting_sync_webdav_sync_sources" :model-value="appSetting['sync.webdav.syncSources']" :label="$t('setting__sync_webdav_sync_sources')" @update:model-value="updateSetting({ 'sync.webdav.syncSources': $event })")
dd
  h3#sync_webdav_conflict_mode {{ $t('setting__sync_webdav_conflict_mode') }}
  div
    base-checkbox.gap-left(id="setting_sync_webdav_mode_merge" need :model-value="appSetting['sync.webdav.conflictMode']" value="merge" :label="$t('setting__sync_webdav_mode_merge')" @update:model-value="updateSetting({ 'sync.webdav.conflictMode': $event })")
    base-checkbox.gap-left(id="setting_sync_webdav_mode_local" need :model-value="appSetting['sync.webdav.conflictMode']" value="localOverwrite" :label="$t('setting__sync_webdav_mode_local')" @update:model-value="updateSetting({ 'sync.webdav.conflictMode': $event })")
    base-checkbox.gap-left(id="setting_sync_webdav_mode_remote" need :model-value="appSetting['sync.webdav.conflictMode']" value="remoteOverwrite" :label="$t('setting__sync_webdav_mode_remote')" @update:model-value="updateSetting({ 'sync.webdav.conflictMode': $event })")
  .p.small {{ $t('setting__sync_webdav_conflict_mode_tip') }}
dd
  .p
    base-btn.btn(min :disabled="testing || status.syncing" @click="handleTest") {{ testing ? $t('setting__sync_webdav_testing') : $t('setting__sync_webdav_btn_test') }}
    base-btn.btn.gap-left(min :disabled="status.syncing || testing" @click="handleSync") {{ status.syncing ? $t('setting__sync_webdav_syncing') : $t('setting__sync_webdav_btn_sync') }}
  .p.small {{ $t('setting__sync_webdav_status', { status: statusText }) }}
  .p.small(v-if="message") {{ message }}
  .p.small(v-if="status.lastSyncAt") {{ $t('setting__sync_webdav_last_sync', { time: lastSyncTime }) }}
</template>

<script>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { appSetting, updateSetting } from '@renderer/store/setting'
import {
  getWebdavSyncStatus,
  onWebdavSyncStatus,
  runWebdavSync,
  testWebdavSync,
  updateSetting as saveSettingToMain,
} from '@renderer/utils/ipc'

export default {
  name: 'SettingSyncWebdav',
  setup() {
    const t = useI18n()
    const form = reactive({
      url: appSetting['sync.webdav.url'],
      path: appSetting['sync.webdav.path'],
      username: appSetting['sync.webdav.username'],
      password: appSetting['sync.webdav.password'],
    })
    const status = reactive({
      status: 'idle',
      message: '',
      lastSyncAt: 0,
      syncing: false,
    })
    const testing = ref(false)
    const message = ref('')
    let removeStatusListener

    const webdavConfigured = computed(() => !!form.url.trim() && !!form.username.trim())

    const buildFormSettings = () => ({
      'sync.webdav.url': form.url.trim(),
      'sync.webdav.path': form.path.trim(),
      'sync.webdav.username': form.username.trim(),
      'sync.webdav.password': form.password,
    })

    const saveForm = () => {
      updateSetting(buildFormSettings())
    }

    const flushForm = async() => {
      // 等待主进程保存完表单设置，再触发测试/同步，避免输入后立刻点击按钮时用到旧配置
      await saveSettingToMain(buildFormSettings())
    }

    const statusText = computed(() => {
      switch (status.status) {
        case 'syncing':
          return t('setting__sync_webdav_status_syncing')
        case 'success':
          return status.message || t('setting__sync_webdav_status_success')
        case 'error':
          return t('setting__sync_webdav_status_error', { msg: status.message })
        default:
          return t('setting__sync_webdav_status_idle')
      }
    })
    const lastSyncTime = computed(() => {
      return status.lastSyncAt ? new Date(status.lastSyncAt).toLocaleString() : ''
    })

    const handleTest = async() => {
      if (testing.value || status.syncing) return
      testing.value = true
      message.value = ''
      try {
        await flushForm()
        const res = await testWebdavSync()
        message.value = res.message
      } catch (err) {
        message.value = err instanceof Error ? err.message : String(err)
      } finally {
        testing.value = false
      }
    }

    const handleSync = async() => {
      if (status.syncing || testing.value) return
      message.value = ''
      try {
        await flushForm()
        const res = await runWebdavSync()
        message.value = res.message
      } catch (err) {
        message.value = err instanceof Error ? err.message : String(err)
      }
    }

    onMounted(async() => {
      removeStatusListener = onWebdavSyncStatus(({ params }) => {
        Object.assign(status, params)
      })
      try {
        Object.assign(status, await getWebdavSyncStatus())
      } catch (err) {
        console.warn(err)
      }
    })

    onBeforeUnmount(() => {
      removeStatusListener?.()
    })

    return {
      appSetting,
      updateSetting,
      form,
      status,
      testing,
      message,
      webdavConfigured,
      statusText,
      lastSyncTime,
      saveForm,
      handleTest,
      handleSync,
    }
  },
}
</script>

<style lang="less" module>
.input {
  width: 480px;
  max-width: 100%;
}
</style>
