<script setup>
import { ref, computed, onBeforeUnmount } from 'vue';
import { useApp } from '../../runtime/useApp.js';
import AppIcon from '../AppIcon.vue';

const app = useApp();
const tx = computed(() => app.state.txDraft);
const m = computed(() => app.state.modal);

let debTimer = null;
const instInput = ref('');

const isDividend = computed(() => tx.value.side === 'DIVIDEND');
const isConfirmed = computed(() => tx.value.confirmedMode === 'confirmed' || isDividend.value);
const unitKindText = computed(() => (tx.value.instrument_unit_kind === 'income' ? '万份收益口径' : '单位净值口径'));

function setSide(side) {
  app.setTxDraft({ side });
}

function setMode(mode) {
  app.setTxDraft({ confirmedMode: mode });
}

function onInstInput(e) {
  const v = e.target.value;
  instInput.value = v;
  if (debTimer) clearTimeout(debTimer);
  debTimer = setTimeout(() => { app.searchTxInstrument(v); }, 220);
}

function clearInst() {
  app.setTxDraft({ instrument_id: '', instrument_title: '', instResults: [], instQuery: '', previewText: '' });
  instInput.value = '';
}

async function addAndSelect(c) {
  const pk = c.provider_key || c.ref || '';
  if (!pk || pk.indexOf(':') < 0) {
    app.toast('info', '该产品来源渠道不明确，已为你打开添加面板确认');
    app.openModal('addProduct', { query: c.title || c.code_label || '' });
    return;
  }
  if (!app.state.watchlist.includes(pk)) {
    await app.addCandidate(c, { openTxAfter: false, silent: true });
  }
  // addCandidate may have reset txDraft if openTxAfter true — we passed false, so txDraft is intact; re-select into current txDraft
  app.chooseTxCandidate(Object.assign({}, c, { provider_key: pk }));
}

onBeforeUnmount(() => { if (debTimer) clearTimeout(debTimer); });
</script>

<template>
  <div>
    <div class="modal-head">
      <div>
        <h3 class="modal-title">记一笔</h3>
        <p class="card-sub">只填当前需要的几项，在途申购会自动等净值确认</p>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭" :disabled="m.busy" @click="app.closeModal()"><AppIcon name="close" :size="18" /></button>
    </div>

    <div class="modal-body">
      <!-- Instrument selector -->
      <div v-if="!tx.instrument_id" class="field">
        <label>选择产品 <span class="req">*</span></label>
        <input
          :value="instInput || tx.instQuery"
          class="input"
          placeholder="输入产品名称、份额代码或基金代码搜索"
          data-testid="tx-inst-input"
          @input="onInstInput"
        />
        <div v-if="tx.instSearching" class="muted small" style="margin-top:6px">正在搜索…</div>
        <div v-if="tx.instResults && tx.instResults.length" class="inst-cand-list">
          <div v-for="c in tx.instResults" :key="c.provider_key" class="inst-cand-row">
            <div style="min-width:0">
              <div class="strong small ellipsis">{{ c.title }}</div>
              <div class="muted xs">{{ c.code_label || c.share_code }} · {{ c.manager_org || c.subtitle || '' }} {{ c.risk_level || '' }}</div>
            </div>
            <div class="btn-row" style="gap:6px">
              <button type="button" class="btn btn-sm btn-soft" @click="app.chooseTxCandidate(c)">选中</button>
              <button v-if="!(c.provider_key || '').startsWith('fund:')" type="button" class="btn btn-sm btn-ghost" title="先加入自选并选中" @click="addAndSelect(c)">加自选并选</button>
            </div>
          </div>
        </div>
        <div class="row-between" style="margin-top:10px">
          <span class="muted xs">搜不到？检查代码或直接手工建档</span>
          <button type="button" class="btn btn-sm btn-ghost" @click="app.openModal('addProduct', { query: instInput || tx.instQuery })">没找到？添加新产品</button>
        </div>
      </div>

      <!-- Selected instrument card -->
      <div v-else class="tx-selected-card">
        <div style="min-width:0">
          <div class="strong ellipsis">{{ tx.instrument_title || tx.instrument_id }}</div>
          <div class="muted xs mono">{{ tx.instrument_id }} · {{ unitKindText }}</div>
        </div>
        <button type="button" class="btn btn-sm btn-ghost" :disabled="m.busy" @click="clearInst">更换</button>
      </div>

      <!-- Side -->
      <div class="field">
        <label>方向</label>
        <div class="seg seg-full">
          <button type="button" :class="{ active: tx.side === 'BUY' }" @click="setSide('BUY')">买入 / 申购</button>
          <button type="button" :class="{ active: tx.side === 'SELL' }" @click="setSide('SELL')">卖出 / 赎回</button>
          <button type="button" :class="{ active: tx.side === 'DIVIDEND' }" @click="setSide('DIVIDEND')">现金分红</button>
        </div>
      </div>

      <!-- Confirmed mode toggle (hidden for dividend) -->
      <div v-if="!isDividend" class="field">
        <label>净值确认方式</label>
        <div class="seg seg-full">
          <button type="button" :class="{ active: tx.confirmedMode === 'pending' }" @click="setMode('pending')">按在途申购（净值未出）</button>
          <button type="button" :class="{ active: tx.confirmedMode === 'confirmed' }" @click="setMode('confirmed')">已知确认净值（直接入账）</button>
        </div>
      </div>

      <!-- PENDING fields -->
      <template v-if="!isConfirmed">
        <div class="form-grid-2">
          <div class="field">
            <label>{{ tx.side === 'SELL' ? '卖出金额（元，可填份额代替）' : '买入金额（元）' }} <span v-if="tx.side !== 'SELL'" class="req">*</span></label>
            <input :value="tx.amount" type="number" inputmode="decimal" min="0" step="0.01" class="input" placeholder="如 10000" data-testid="tx-amount" @input="app.setTxDraft({ amount: $event.target.value })" />
          </div>
          <div v-if="tx.side === 'SELL'" class="field">
            <label>卖出份额（可选）</label>
            <input :value="tx.shares" type="number" inputmode="decimal" min="0" step="0.01" class="input" placeholder="与金额二选一" @input="app.setTxDraft({ shares: $event.target.value })" />
          </div>
          <div class="field" :class="{ 'span-2-mobile': false }">
            <label>手续费（元）</label>
            <input :value="tx.fee" type="number" inputmode="decimal" min="0" step="0.01" class="input" placeholder="0.00" data-testid="tx-fee" @input="app.setTxDraft({ fee: $event.target.value })" />
          </div>
        </div>
        <div class="info-strip">
          在途单只记金额与手续费；等确认日净值披露后，可在「持仓 → 在途待确认」点「确认净值」，系统也会自动尝试确认。
        </div>
      </template>

      <!-- CONFIRMED / DIVIDEND fields -->
      <template v-else>
        <div v-if="isDividend" class="form-grid-2">
          <div class="field">
            <label>分红金额（元） <span class="req">*</span></label>
            <input :value="tx.amount" type="number" inputmode="decimal" min="0" step="0.01" class="input" placeholder="实际到账现金" data-testid="tx-amount" @input="app.setTxDraft({ amount: $event.target.value })" />
          </div>
          <div class="field">
            <label>手续费（元，可选）</label>
            <input :value="tx.fee" type="number" inputmode="decimal" min="0" step="0.01" class="input" placeholder="0.00" @input="app.setTxDraft({ fee: $event.target.value })" />
          </div>
        </div>
        <div v-else class="form-grid-2">
          <div class="field">
            <label>确认单位净值 <span class="req">*</span></label>
            <input :value="tx.nav" type="number" inputmode="decimal" min="0" step="0.0001" class="input" placeholder="如 1.0234" data-testid="tx-nav" @input="app.setTxDraft({ nav: $event.target.value })" />
          </div>
          <div class="field">
            <label>确认金额（元）</label>
            <input :value="tx.amount" type="number" inputmode="decimal" min="0" step="0.01" class="input" placeholder="填金额自动算份额" data-testid="tx-amount" @input="app.setTxDraft({ amount: $event.target.value })" />
          </div>
          <div class="field">
            <label>确认份额（份）</label>
            <input :value="tx.shares" type="number" inputmode="decimal" min="0" step="0.01" class="input" placeholder="填份额自动算金额" @input="app.setTxDraft({ shares: $event.target.value })" />
          </div>
          <div class="field">
            <label>手续费（元）</label>
            <input :value="tx.fee" type="number" inputmode="decimal" min="0" step="0.01" class="input" placeholder="0.00" @input="app.setTxDraft({ fee: $event.target.value })" />
          </div>
        </div>
        <div v-if="tx.previewText" class="preview-bar" data-testid="tx-preview">{{ tx.previewText }}</div>
      </template>

      <!-- Date / Channel / Note -->
      <div class="form-grid-2">
        <div class="field">
          <label>{{ isDividend ? '分红到账日' : '交易日期' }}</label>
          <input :value="tx.order_date" type="date" class="input" @input="app.setTxDraft({ order_date: $event.target.value })" />
        </div>
        <div class="field">
          <label>购买平台 / 渠道</label>
          <input :value="tx.channel_org" list="tx-channel-list" class="input" placeholder="工商银行 / 招商银行…" @input="app.setTxDraft({ channel_org: $event.target.value })" />
          <datalist id="tx-channel-list">
            <option value="工商银行" /><option value="建设银行" /><option value="招商银行" /><option value="中银" /><option value="微众银行" /><option value="天天基金" />
          </datalist>
        </div>
      </div>
      <div class="field">
        <label>备注（可选）</label>
        <input :value="tx.note" class="input" placeholder="写一句备注方便以后回忆，例如：年终奖加仓" @input="app.setTxDraft({ note: $event.target.value })" />
      </div>

      <div v-if="m.error" class="inline-error" role="alert">{{ m.error }}</div>
    </div>

    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" :disabled="m.busy" @click="app.closeModal()">先不记</button>
      <button type="button" class="btn btn-primary" :disabled="m.busy" data-testid="tx-submit" @click="app.submitTx()">
        <span v-if="m.busy" class="spinner light" /> {{ m.busy ? '保存中…' : '保存这一笔' }}
      </button>
    </div>
  </div>
</template>
