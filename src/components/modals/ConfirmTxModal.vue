<script setup>
import { computed } from 'vue';
import { useApp } from '../../runtime/useApp.js';
import AppIcon from '../AppIcon.vue';

const app = useApp();
const c = computed(() => app.state.confirmDraft);
const m = computed(() => app.state.modal);
</script>

<template>
  <div>
    <div class="modal-head">
      <div>
        <h3 class="modal-title">在途确认入账</h3>
        <p class="card-sub">填写银行 App 里显示的实际确认净值，份额会自动换算</p>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭" :disabled="m.busy" @click="app.closeModal()"><AppIcon name="close" :size="18" /></button>
    </div>

    <div class="modal-body">
      <div class="tx-selected-card" style="margin-bottom:14px">
        <div>
          <div class="strong">{{ c._title || '在途交易' }}</div>
          <div class="muted xs">{{ c._side === 'SELL' ? '卖出确认' : '买入确认' }}</div>
        </div>
      </div>
      <div class="form-grid-2">
        <div class="field">
          <label>确认日期</label>
          <input v-model="c.confirm_date" type="date" class="input" />
        </div>
        <div class="field">
          <label>确认净值 <span class="req">*</span></label>
          <input :value="c.nav" type="number" inputmode="decimal" step="0.0001" class="input" placeholder="如 1.0234" data-testid="confirm-nav" @input="app.setConfirmDraft({ nav: $event.target.value })" />
        </div>
        <div class="field">
          <label>确认金额（元）</label>
          <input :value="c.amount" type="number" inputmode="decimal" step="0.01" class="input" @input="app.setConfirmDraft({ amount: $event.target.value })" />
        </div>
        <div class="field">
          <label>确认份额（份）</label>
          <input :value="c.shares" type="number" inputmode="decimal" step="0.01" class="input" @input="app.setConfirmDraft({ shares: $event.target.value })" />
        </div>
      </div>
      <div class="field" style="margin-top:10px">
        <label>手续费（元）</label>
        <input v-model="c.fee" type="number" inputmode="decimal" step="0.01" class="input" />
      </div>
      <div v-if="m.error" class="inline-error" style="margin-top:10px">{{ m.error }}</div>
    </div>

    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" :disabled="m.busy" @click="app.closeModal()">稍后再填</button>
      <button type="button" class="btn btn-primary" :disabled="m.busy" @click="app.submitConfirm()">
        <span v-if="m.busy" class="spinner light" /> {{ m.busy ? '处理中…' : '确认入账' }}
      </button>
    </div>
  </div>
</template>
