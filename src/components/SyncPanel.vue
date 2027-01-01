<script setup>
import { ref, computed } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from './AppIcon.vue';
import SegmentedControl from './SegmentedControl.vue';
import { fmtTime } from './utils.js';

const app = useApp();
const mode = ref('join'); // 'join' (recommended for 2nd+ device) | 'create'
const pairText = ref('');
const newPw = ref('');
const newLabel = ref('');
const pairResult = ref(null);
const localMsg = ref('');

const sync = computed(() => app.state.sync);
const modeOptions = [
  { value: 'join', label: '新设备加入已有同步（推荐）' },
  { value: 'create', label: '第一台主设备：新建同步' },
];

async function doJoin() {
  localMsg.value = '';
  if (!pairText.value.trim()) { localMsg.value = '请先粘贴主设备发给你的配对链接或配对码'; return; }
  const ok = await app.joinSyncWithPairText(pairText.value.trim());
  if (ok) pairText.value = '';
}

async function doCreate() {
  localMsg.value = '';
  if (!newPw.value || newPw.value.length < 8) { localMsg.value = '同步口令至少 8 位（建议字母 + 数字组合）'; return; }
  const ok = await app.enableNewSync(newPw.value, newLabel.value.trim() || '我的主设备');
  if (ok) newPw.value = '';
}

async function doPairBundle() {
  localMsg.value = '';
  const r = await app.createPairBundleForAnotherDevice();
  if (r) pairResult.value = r;
}

async function copyWithFeedback(text, label) {
  const ok = await app.copyText(text || '');
  app.toast(ok ? 'ok' : 'info', ok ? label + '已复制，可直接去微信粘贴发送' : '自动复制未成功，请长按文本手动全选复制');
}

function askDisable() {
  app.dangerConfirm('关闭本机自动同步？', '关闭后本设备不再上传或拉取云端账本，但已记账的数据完整保留在本机，其他设备不受影响。', '关闭本机同步', () => app.disableSyncHere());
}
</script>

<template>
  <div class="sync-panel">
    <div v-if="sync.legacyDetected" class="notice-bar b-warn" style="margin-bottom:12px">
      检测到旧版明文口令配置，已为你安全清除，请用下方加密同步重新开启。
    </div>

    <!-- Enabled state -->
    <div v-if="sync.enabled">
      <div class="sync-status-row">
        <span class="badge b-ok"><span class="dot" />自动同步已开启</span>
        <span class="muted small" v-if="sync.deviceLabel">本机备注：{{ sync.deviceLabel }}</span>
      </div>
      <div class="kv-rows" style="margin:12px 0">
        <div class="kv"><span class="muted">最近同步</span><strong>{{ sync.lastSyncAt ? fmtTime(sync.lastSyncAt) : '尚未完成首次同步' }}</strong></div>
        <div class="kv"><span class="muted">当前状态</span><span>{{ sync.statusText || '—' }}</span></div>
        <div class="kv" v-if="sync.vaultId"><span class="muted">空间编号</span><span class="mono small">{{ sync.vaultId.slice(0, 8) }}…</span></div>
      </div>
      <div v-if="sync.error" class="inline-error" style="margin-bottom:10px">{{ sync.error }}</div>
      <div class="btn-row">
        <button type="button" class="btn btn-primary" :disabled="sync.busy" @click="app.syncNow({ silent: false })">
          <AppIcon name="refresh" :size="15" /> {{ sync.busy ? '同步中…' : '立即同步' }}
        </button>
        <button type="button" class="btn btn-soft" :disabled="sync.busy" @click="doPairBundle">
          <AppIcon name="phone" :size="15" /> 邀请其他设备加入
        </button>
      </div>

      <div v-if="pairResult" class="pair-result">
        <div class="field">
          <label>① 一键配对链接（推荐，最省事）</label>
          <div class="copy-line">
            <input class="input mono" readonly :value="pairResult.url" @focus="$event.target.select()" />
            <button type="button" class="btn btn-soft" @click="copyWithFeedback(pairResult.url, '配对链接')"><AppIcon name="copy" :size="14" /> 复制</button>
          </div>
        </div>
        <div class="field">
          <label>② 配对码（对方粘贴进 App 即可）</label>
          <div class="copy-line">
            <input class="input mono" readonly :value="pairResult.text" @focus="$event.target.select()" />
            <button type="button" class="btn btn-soft" @click="copyWithFeedback(pairResult.text, '配对码')"><AppIcon name="copy" :size="14" /> 复制</button>
          </div>
        </div>
        <p class="muted small">{{ pairResult.note }}</p>
        <p class="muted small">对方手机/iPad 在浏览器直接点开「配对链接」就会自动配对导入；网址井号（#）后面的密钥内容只留在浏览器本地，不会发送到服务器。</p>
      </div>

      <div v-if="sync.conflicts && sync.conflicts.length" class="conflicts-box">
        <div class="strong small" style="margin-bottom:8px">有 {{ sync.conflicts.length }} 条记录两端同时改过，请选择保留哪一边：</div>
        <div v-for="(c, i) in sync.conflicts" :key="i" class="conflict-item">
          <div class="small">记录编号：{{ (c.entity_id || '').slice(0, 10) || i + 1 }}</div>
          <div class="btn-row" style="margin-top:6px">
            <button type="button" class="btn btn-sm btn-soft" @click="app.resolveSyncConflict(i, 'local')">保留本机确认结果</button>
            <button type="button" class="btn btn-sm btn-ghost" @click="app.resolveSyncConflict(i, 'remote')">采用另一台的结果</button>
          </div>
        </div>
      </div>

      <div class="divider" />
      <button type="button" class="btn btn-ghost btn-sm" :disabled="sync.busy" @click="askDisable">在此设备关闭自动同步</button>
    </div>

    <!-- Not enabled -->
    <div v-else>
      <div style="margin-bottom:14px">
        <SegmentedControl v-model="mode" :options="modeOptions" full aria-label="同步方式" />
      </div>

      <div v-if="mode === 'join'">
        <p class="muted small" style="margin-bottom:10px">
          只要在一台主设备上开过一次同步，其他手机 / iPad / 电脑都点这里粘贴配对即可，<strong>无需再设密码</strong>。
        </p>
        <div class="field">
          <label>粘贴配对链接或配对码</label>
          <textarea v-model="pairText" class="textarea mono" rows="3" placeholder="粘贴以 http…#np_pair= 开头的链接，或 np2. 开头的配对码" />
        </div>
        <div v-if="localMsg" class="inline-error">{{ localMsg }}</div>
        <div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn btn-primary" :disabled="sync.busy" @click="doJoin">
            <span v-if="sync.busy" class="spinner light" /> {{ sync.busy ? '正在加入…' : '配对并加入同步' }}
          </button>
        </div>
      </div>

      <div v-else>
        <div class="form-grid-2">
          <div class="field">
            <label>同步口令（解锁密钥的唯一密码）</label>
            <input v-model="newPw" type="password" class="input" placeholder="至少 8 位字母 + 数字，忘记无法找回" autocomplete="new-password" />
          </div>
          <div class="field">
            <label>这台设备的备注名</label>
            <input v-model="newLabel" type="text" class="input" placeholder="例如：思雨电脑 / 我的 iPhone" maxlength="24" />
          </div>
        </div>
        <div v-if="localMsg" class="inline-error">{{ localMsg }}</div>
        <div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn btn-primary" :disabled="sync.busy" @click="doCreate">
            <span v-if="sync.busy" class="spinner light" /> {{ sync.busy ? '正在创建…' : '新建加密同步' }}
          </button>
        </div>
      </div>

      <div class="security-note">
        <AppIcon name="shield" :size="16" />
        <span>账本在你本机用密码加密后才上传，云端只存密文、看不到你的金额；同步口令不会明文保存在浏览器里。</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sync-status-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.pair-result { margin-top: 14px; padding: 14px; border-radius: 14px; background: var(--surface-2); border: 1px solid var(--border); display: grid; gap: 10px; }
.conflicts-box { margin-top: 14px; padding: 12px; border-radius: 12px; background: var(--warn-soft); }
.conflict-item { padding: 8px 0; border-top: 1px solid var(--border); }
.security-note { margin-top: 14px; display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border-radius: 12px; background: var(--primary-soft); color: var(--text-secondary); font-size: 12.5px; line-height: 1.6; }
.security-note svg { flex-shrink: 0; margin-top: 2px; color: var(--accent); }
</style>
