<script setup>
import { computed } from 'vue';
import { useApp } from '../../runtime/useApp.js';
import AppIcon from '../AppIcon.vue';

const app = useApp();
const d = computed(() => app.state.manualNavDraft);
const m = computed(() => app.state.modal);
</script>

<template>
  <div>
    <div class="modal-head">
      <div>
        <h3 class="modal-title">补录净值 / 万份收益</h3>
        <p class="card-sub">手动补录会与公开数据合并，并按日期计算收益归属</p>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭" :disabled="m.busy" @click="app.closeModal()"><AppIcon name="close" :size="18" /></button>
    </div>

    <div class="modal-body">
      <div class="tx-selected-card" style="margin-bottom:14px">
        <div>
          <div class="strong">{{ d._name || d.provider_key }}</div>
          <div class="muted xs mono">{{ d.provider_key }} · {{ d._unitKind === 'income' ? '万份收益口径' : '单位净值口径' }}</div>
        </div>
      </div>

      <div class="field" style="margin-bottom:12px">
        <label>净值归属日期 <span class="req">*</span></label>
        <input v-model="d.date" type="date" class="input" />
      </div>

      <template v-if="d._unitKind === 'income'">
        <div class="form-grid-2">
          <div class="field">
            <label>万份收益（元） <span class="req">*</span></label>
            <input v-model="d.wanshou" type="number" inputmode="decimal" step="0.0001" class="input" placeholder="如 0.6821" />
          </div>
          <div class="field">
            <label>7 日年化（%，可选）</label>
            <input v-model="d.yield7d_pct" type="number" inputmode="decimal" step="0.01" class="input" placeholder="如 2.45" />
          </div>
        </div>
      </template>
      <div v-else class="field">
        <label>单位净值 <span class="req">*</span></label>
        <input v-model="d.unit_nav" type="number" inputmode="decimal" step="0.0001" class="input" placeholder="如 1.0234" />
      </div>

      <div v-if="m.error" class="inline-error" style="margin-top:12px">{{ m.error }}</div>
    </div>

    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" :disabled="m.busy" @click="app.closeModal()">取消</button>
      <button type="button" class="btn btn-primary" :disabled="m.busy" @click="app.submitManualNav()"><span v-if="m.busy" class="spinner light" /> {{ m.busy ? '保存中…' : '保存净值' }}</button>
    </div>
  </div>
</template>
