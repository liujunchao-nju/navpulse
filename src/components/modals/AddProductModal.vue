<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { useApp } from '../../runtime/useApp.js';
import AppIcon from '../AppIcon.vue';

const app = useApp();
const m = computed(() => app.state.modal);
const p = computed(() => m.value.payload || (m.value.payload = {}));
const kw = ref(p.value.query || '');
const manualOpen = ref(false);
let timer = null;

function onInput(e) {
  const q = e.target.value;
  kw.value = q;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    if (q.trim()) app.searchProducts(q, { target: 'modal' });
    else if (m.value.type === 'addProduct') {
      m.value.payload = Object.assign({}, m.value.payload, { searchResults: [] });
    }
  }, 250);
}

onMounted(() => {
  if (kw.value.trim() && !(p.value.searchResults && p.value.searchResults.length)) {
    app.searchProducts(kw.value, { target: 'modal' });
  }
});
onBeforeUnmount(() => { if (timer) clearTimeout(timer); });
</script>

<template>
  <div>
    <div class="modal-head">
      <div>
        <h3 class="modal-title">添加产品</h3>
        <p class="card-sub">搜到后先确认份额代码、管理人和风险等级，再加入自选或记一笔</p>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭" :disabled="m.busy" @click="app.closeModal()"><AppIcon name="close" :size="18" /></button>
    </div>

    <div class="modal-body">
      <div class="field">
        <label>智能搜索</label>
        <div class="search-inline">
          <AppIcon name="search" :size="16" />
          <input :value="kw" class="input" style="padding-left:34px" placeholder="产品名称 / 份额代码 / 基金代码" @input="onInput" />
        </div>
        <div v-if="p.searching" class="muted small" style="margin-top:6px">正在搜索…</div>
        <div v-if="p.hint" class="muted small" style="margin-top:6px">{{ p.hint }}</div>
      </div>

      <div v-if="p.searchResults && p.searchResults.length" class="add-results">
        <div v-for="c in p.searchResults" :key="c.provider_key" class="add-result-card">
          <div class="add-result-main">
            <div class="strong">{{ c.title || c.name }}</div>
            <div class="tag-row" style="margin-top:6px">
              <span class="badge b-muted mono">{{ c.share_code || c.code_label || '—' }}</span>
              <span v-if="c.risk_level" class="badge b-blue">{{ c.risk_level }}</span>
              <span class="badge b-muted">{{ c.unit_kind === 'income' ? '万份收益型' : '单位净值型' }}</span>
            </div>
            <div class="muted xs" style="margin-top:6px">
              {{ c.manager_org || c.subtitle || '管理人见披露' }} · {{ c.unit_kind === 'income' ? '万份收益 ' + (c.wanshou ?? '—') : '净值 ' + (c.latest_nav ?? '—') }} · 归属 {{ c.nav_date || '—' }}
            </div>
          </div>
          <div class="add-result-btns">
            <button type="button" class="btn btn-sm btn-ghost" @click="app.addCandidate(c)">加入自选</button>
            <button type="button" class="btn btn-sm btn-primary" @click="app.addCandidate(c, { openTxAfter: true })">记一笔</button>
          </div>
        </div>
      </div>
      <div v-else-if="!p.searching && kw" class="empty-mini">未搜到匹配项，可换全名重试，或使用下方手工建档。</div>

      <div class="divider" />
      <button type="button" class="collapse-toggle" @click="manualOpen = !manualOpen">
        <AppIcon name="chevronDown" :size="16" :style="{ transform: manualOpen ? 'rotate(180deg)' : 'none', transition: 'transform 170ms' }" />
        没搜到？手工输入份额代码建档
      </button>

      <div class="collapse-grid" :class="{ 'is-open': manualOpen }">
        <div class="collapse-grid-inner">
      <div class="manual-box" style="margin-top:10px">
        <div class="form-grid-2">
          <div class="field">
            <label>份额代码 / 基金代码 <span class="req">*</span></label>
            <input v-model="p.manualCode" class="input mono" placeholder="如 008888 或 WFDY1D1A" />
          </div>
          <div class="field">
            <label>产品名称（可空则用代码）</label>
            <input v-model="p.manualName" class="input" placeholder="产品简称" />
          </div>
          <div class="field">
            <label>来源渠道（请如实选择）</label>
            <select v-model="p.manualProvider" class="select">
              <option value="fund">公募基金（天天基金 / 基金公司）</option>
              <option value="icbc">工商银行</option>
              <option value="cmb">招商银行</option>
              <option value="ccb">建设银行</option>
              <option value="bocwm">中银渠道（确认是中银产品才选）</option>
              <option value="other">其他手工渠道</option>
            </select>
          </div>
          <div class="field">
            <label>收益口径</label>
            <select v-model="p.manualUnitKind" class="select">
              <option value="nav">单位净值型（按净值涨跌）</option>
              <option value="income">万份收益型（现金管理类）</option>
            </select>
          </div>
        </div>
        <div class="field" style="margin-top:10px">
          <label>购买平台备注（可选）</label>
          <input v-model="p.manualChannel" class="input" placeholder="例如：手机银行 App" />
        </div>
        <div v-if="m.error" class="inline-error">{{ m.error }}</div>
        <div class="btn-row" style="margin-top:12px">
          <button type="button" class="btn btn-primary" :disabled="m.busy" @click="app.submitManualProduct()"><span v-if="m.busy" class="spinner light" /> 手工建档并加入自选</button>
        </div>
      </div>
        </div>
      </div>
    </div>
  </div>
</template>
