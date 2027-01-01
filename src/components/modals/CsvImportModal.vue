<script setup>
import { ref } from 'vue';
import { useApp } from '../../runtime/useApp.js';
import AppIcon from '../AppIcon.vue';

const app = useApp();
const m = app.state.modal;
const csvText = ref('');
const fileName = ref('');
const channel = ref('工商银行');
const busy = ref(false);
const err = ref('');
const resultNote = ref('');

function onFile(e) {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  fileName.value = f.name;
  err.value = '';
  resultNote.value = '';
  const reader = new FileReader();
  reader.onload = () => { csvText.value = String(reader.result || ''); };
  reader.onerror = () => { err.value = '读取文件失败，请重试'; };
  reader.readAsText(f, 'utf-8');
}

async function submit() {
  err.value = '';
  resultNote.value = '';
  if (!csvText.value.trim()) { err.value = '请先选择 CSV 文件'; return; }
  busy.value = true;
  app.state.modal.busy = true;
  try {
    const res = await app.importCsvText(csvText.value, channel.value.trim() || '默认渠道');
    if (res && res.imported > 0) app.closeModal(true);
    else {
      resultNote.value = `本次未导入任何记录（跳过 ${res ? res.skipped : 0} 笔，失败 ${res ? res.errors : 0} 笔）。请核对代码是否为精确份额代码后重试；已跳过项不会重复写入。`;
      app.state.modal.busy = false;
    }
  } catch (e) {
    err.value = (e && e.message) || String(e);
    app.state.modal.busy = false;
  } finally {
    busy.value = false;
    app.state.modal.busy = false;
  }
}
</script>

<template>
  <div>
    <div class="modal-head">
      <div>
        <h3 class="modal-title">CSV 表格导入</h3>
        <p class="card-sub">适合从 Excel 整理好的历史交易记录一次性导入</p>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭" :disabled="busy || m.busy" @click="app.closeModal()"><AppIcon name="close" :size="18" /></button>
    </div>

    <div class="modal-body">
      <div class="field" style="margin-bottom:12px">
        <label>选择 CSV 文件</label>
        <label class="file-drop">
          <AppIcon name="upload" :size="20" />
          <span>{{ fileName || '点击选择 .csv 文件' }}</span>
          <input type="file" accept=".csv,text/csv" style="display:none" @change="onFile" />
        </label>
      </div>
      <div class="info-strip" style="margin-bottom:12px">
        <div>期望列名（第一行表头）：<code class="mono">code,side,order_date,amount,shares,nav,fee,confirm_date</code></div>
        <div class="muted xs" style="margin-top:4px">side 填 BUY / SELL / DIVIDEND（或 买入/卖出/分红）；金额与份额至少有一列，净值确认过的记录建议带 nav。</div>
      </div>
      <div class="field">
        <label>默认购买平台 / 渠道</label>
        <input v-model="channel" class="input" placeholder="例如：工商银行" />
      </div>
      <div v-if="err" class="inline-error" style="margin-top:10px">{{ err }}</div>
      <div v-if="resultNote" class="notice-note" style="margin-top:10px">{{ resultNote }}</div>
      <div v-if="m.error" class="inline-error" style="margin-top:10px">{{ m.error }}</div>
    </div>

    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" :disabled="busy || m.busy" @click="app.closeModal()">取消</button>
      <button type="button" class="btn btn-primary" :disabled="busy || !csvText" @click="submit">{{ busy ? '导入中…' : '开始导入' }}</button>
    </div>
  </div>
</template>

<style scoped>
.file-drop { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 22px 14px; border: 1.5px dashed var(--border-strong); border-radius: 14px; cursor: pointer; color: var(--text-secondary); background: var(--surface-2); transition: border-color 170ms, background 170ms; }
.file-drop:hover { border-color: var(--accent); background: var(--primary-soft); }
</style>
