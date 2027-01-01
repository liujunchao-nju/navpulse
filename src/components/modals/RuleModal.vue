<script setup>
import { computed } from 'vue';
import { useApp } from '../../runtime/useApp.js';
import AppIcon from '../AppIcon.vue';
import { RULE_METRICS, RULE_OPERATORS } from '../utils.js';

const app = useApp();
const d = computed(() => app.state.ruleDraft);
const m = computed(() => app.state.modal);

const instOptions = computed(() => {
  const map = new Map();
  (app.state.watchlistItems || []).forEach((w) => { if (w.provider_key) map.set(w.provider_key, w.name); });
  (app.state.positions || []).forEach((p) => { const k = p.ref || p.instrument_id; if (k) map.set(k, p.name); });
  return Array.from(map.entries()).map(([k, name]) => ({ key: k, name }));
});
</script>

<template>
  <div>
    <div class="modal-head">
      <div>
        <h3 class="modal-title">{{ d.id ? '编辑提醒规则' : '新建提醒规则' }}</h3>
        <p class="card-sub">在页面打开或定时巡检时本地判定，触发后写入下方收件箱</p>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭" @click="app.closeModal()"><AppIcon name="close" :size="18" /></button>
    </div>

    <div class="modal-body">
      <div class="field" style="margin-bottom:12px">
        <label>规则名称（留空自动命名）</label>
        <input v-model="d.name" class="input" placeholder="例如：7日年化跌破 2% 提醒我" maxlength="40" />
      </div>
      <div class="field" style="margin-bottom:12px">
        <label>监控指标</label>
        <select v-model="d.metric" class="select">
          <option v-for="mt in RULE_METRICS" :key="mt.value" :value="mt.value">{{ mt.label }}</option>
        </select>
      </div>
      <div class="form-grid-2" style="margin-bottom:12px">
        <div class="field">
          <label>触发条件</label>
          <select v-model="d.operator" class="select">
            <option v-for="op in RULE_OPERATORS" :key="op.value" :value="op.value">{{ op.label }}</option>
          </select>
        </div>
        <div class="field">
          <label>阈值数值 <span class="req">*</span></label>
          <input v-model="d.threshold" type="number" step="any" class="input" placeholder="如 2.0" />
        </div>
      </div>
      <div class="form-grid-2">
        <div class="field">
          <label>限定产品（可选）</label>
          <select v-model="d.instrument_key" class="select">
            <option value="">全部自选与持仓</option>
            <option v-for="o in instOptions" :key="o.key" :value="o.key">{{ o.name }}</option>
          </select>
        </div>
        <div class="field">
          <label>冷却分钟数（防重复打扰）</label>
          <input v-model="d.cooldown_minutes" type="number" min="5" class="input" />
        </div>
      </div>
      <label class="check-line" style="margin-top:12px">
        <input v-model="d.enabled" type="checkbox" /> <span>保存后立即启用这条规则</span>
      </label>
      <div v-if="m.error" class="inline-error" style="margin-top:10px">{{ m.error }}</div>
    </div>

    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" @click="app.closeModal()">取消</button>
      <button type="button" class="btn btn-primary" :disabled="m.busy" @click="app.submitRule()">保存规则</button>
    </div>
  </div>
</template>
