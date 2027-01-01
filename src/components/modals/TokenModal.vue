<script setup>
import { ref, computed, watch } from 'vue';
import { useApp } from '../../runtime/useApp.js';
import AppIcon from '../AppIcon.vue';
import SegmentedControl from '../SegmentedControl.vue';
import InstallGuide from '../InstallGuide.vue';
import SyncPanel from '../SyncPanel.vue';
import { fmtTime } from '../utils.js';

const app = useApp();
const tb = computed(() => app.state.tokenBox);
const m = computed(() => app.state.modal);
const dirtyAfterPreview = ref(false);

const tabs = [
  { value: 'export', label: '备份口令' },
  { value: 'import', label: '恢复账本' },
  { value: 'install', label: '装到手机' },
  { value: 'sync', label: '多端同步' },
];

watch(() => [tb.value.input, tb.value.password], () => {
  if (tb.value.preview || tb.value._decodedPayload) dirtyAfterPreview.value = true;
  app.invalidateTokenPreview();
});

watch(() => tb.value.preview, (v) => { if (v) dirtyAfterPreview.value = false; });

function setTab(k) {
  tb.value.tab = k;
  tb.value.message = '';
  m.value.error = '';
}

async function copyOut() {
  if (!tb.value.out) return;
  const ok = await app.copyText(tb.value.out);
  app.toast(ok ? 'ok' : 'info', ok ? '口令已复制' : '请手动全选下方口令复制');
}
</script>

<template>
  <div>
    <div class="modal-head">
      <div>
        <h3 class="modal-title">备份 · 换机 · 装到手机</h3>
        <p class="card-sub">账本只属于你的设备，口令和同步都由你亲自掌控</p>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭" :disabled="m.busy || tb.busy" @click="app.closeModal()"><AppIcon name="close" :size="18" /></button>
    </div>

    <div style="padding:0 24px" class="token-tabs-wrap">
      <SegmentedControl :model-value="tb.tab" :options="tabs" full aria-label="备份与同步选项" @update:model-value="setTab" />
    </div>

    <div class="modal-body">
      <template v-if="tb.tab === 'export'">
        <div class="field" style="margin-bottom:14px">
          <label>加密密码（可选，建议填写）</label>
          <input v-model="tb.password" type="password" class="input" placeholder="不填则生成普通口令；填写后使用 AES-GCM 加密" autocomplete="new-password" />
          <div class="muted xs" style="margin-top:5px">填了密码的口令，发到微信收藏或文件传输助手也更安全；恢复时需要同一密码。</div>
        </div>
        <div class="btn-row" style="margin-bottom:12px">
          <button type="button" class="btn btn-primary" :disabled="tb.busy || m.busy" @click="app.exportTokenNow()">
            <span v-if="tb.busy" class="spinner light" /> {{ tb.busy ? '正在生成…' : '生成并复制口令' }}
          </button>
        </div>
        <div class="field" v-if="tb.out">
          <label>备份口令全文</label>
          <textarea v-model="tb.out" readonly rows="4" class="textarea mono" @focus="$event.target.select()" />
          <div class="btn-row" style="margin-top:8px">
            <button type="button" class="btn btn-sm btn-soft" @click="copyOut"><AppIcon name="copy" :size="14" /> 再复制一次</button>
          </div>
        </div>
        <p v-if="tb.message" class="notice-note" style="margin-top:10px">{{ tb.message }}</p>
      </template>

      <template v-else-if="tb.tab === 'import'">
        <div class="field" style="margin-bottom:12px">
          <label>粘贴备份口令</label>
          <textarea v-model="tb.input" rows="4" class="textarea mono" placeholder="把之前保存的口令完整粘贴到这里" />
        </div>
        <div class="field" style="margin-bottom:12px">
          <label>口令密码（若生成时设了密码）</label>
          <input v-model="tb.password" type="password" class="input" placeholder="未设密码可留空" />
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-soft" :disabled="tb.busy || m.busy || !tb.input.trim()" @click="app.previewTokenNow()">
            <span v-if="tb.busy" class="spinner" /> {{ tb.busy ? '解析中…' : '先解析预览' }}
          </button>
        </div>
        <p v-if="dirtyAfterPreview && !tb.preview" class="notice-note warn-soft-note" style="margin-top:10px">
          口令或密码在预览后已修改，旧预览已失效；请重新点击「先解析预览」核对后再恢复。
        </p>

        <div v-if="tb.preview" class="preview-summary">
          <div class="strong small">解析成功，请核对以下信息：</div>
          <div class="kv-rows" style="margin-top:8px">
            <div class="kv"><span class="muted">备份导出时间</span><span>{{ fmtTime(tb.preview.exportedAt) }}</span></div>
            <div class="kv"><span class="muted">流水笔数</span><strong>{{ tb.preview.txCount }} 笔</strong></div>
            <div class="kv"><span class="muted">自选产品</span><strong>{{ tb.preview.watchCount }} 只</strong></div>
            <div class="kv"><span class="muted">提醒规则</span><strong>{{ tb.preview.ruleCount }} 条</strong></div>
            <div class="kv"><span class="muted">加密状态</span><span>{{ tb.preview.encrypted ? '已加密口令' : '普通口令' }} · 约 {{ tb.preview.sizeKb }} KB</span></div>
          </div>
          <div class="notice-note warn-soft-note" style="margin-top:10px">
            确认恢复会用这份备份<strong>替换当前账本</strong>。恢复完成后 10 秒内可点 Toast 上的「撤销恢复」找回原账本。
          </div>
          <div class="btn-row" style="margin-top:12px">
            <button type="button" class="btn btn-primary" :disabled="tb.busy || m.busy" @click="app.applyTokenNow()">
              <span v-if="tb.busy" class="spinner light" /> {{ tb.busy ? '正在恢复…' : '确认恢复此备份' }}
            </button>
          </div>
        </div>
      </template>

      <InstallGuide v-else-if="tb.tab === 'install'" />
      <SyncPanel v-else-if="tb.tab === 'sync'" />
    </div>

    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" :disabled="m.busy || tb.busy" @click="app.closeModal()">关闭</button>
    </div>
  </div>
</template>

<style scoped>
.token-tabs-wrap :deep(button) { font-size: 12.5px; padding: 7px 4px; }
.warn-soft-note { padding: 10px 12px; border-radius: 10px; background: var(--warn-soft); color: var(--warn); font-size: 12.5px; line-height: 1.6; }
.preview-summary { margin-top: 14px; }
</style>
