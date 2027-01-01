<script setup>
import { computed } from 'vue';
import { useApp } from '../../runtime/useApp.js';
import AppIcon from '../AppIcon.vue';

const app = useApp();
const s = app.state;
const m = computed(() => app.state.modal);

function matchedIndex(item) {
  if (!item.matched || !item.candidates) return -1;
  return item.candidates.findIndex((c) => c.provider_key === item.matched.provider_key);
}
function onMatchChange(item, e) {
  const idx = Number(e.target.value);
  item.matched = idx >= 0 && item.candidates ? item.candidates[idx] || null : null;
}
function bothEmpty(item) {
  return !Number(item.amountInput) && !Number(item.sharesInput);
}
</script>

<template>
  <div>
    <div class="modal-head">
      <div>
        <h3 class="modal-title">批量粘贴导入持仓</h3>
        <p class="card-sub">不用一笔一笔手敲，直接从银行 App 复制文字</p>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭" :disabled="m.busy" @click="app.closeModal()"><AppIcon name="close" :size="18" /></button>
    </div>

    <div class="modal-body">
      <div class="field">
        <label>粘贴持仓文字</label>
        <textarea
          v-model="s.pasteText"
          rows="5"
          class="textarea"
          placeholder="支持从银行 App 长按复制持仓文字，或用手机自带「实况文本 / 识屏」复制后粘贴到这里（包含产品名、代码、持有金额或份额更好匹配）"
        />
      </div>
      <div class="btn-row" style="margin-top:10px">
        <button type="button" class="btn btn-soft" :disabled="s.pasteBusy || !s.pasteText.trim()" @click="app.parsePasteNow()">
          <span v-if="s.pasteBusy" class="spinner" /> {{ s.pasteBusy ? '解析匹配中…' : '解析并匹配产品' }}
        </button>
        <span class="muted xs">解析后请逐项核对匹配产品再导入</span>
      </div>

      <div v-if="s.pasteItems && s.pasteItems.length" class="paste-list">
        <div v-for="(item, i) in s.pasteItems" :key="i" class="paste-item">
          <div class="row-between">
            <label class="check-line">
              <input v-model="item.selected" type="checkbox" />
              <strong class="small">#{{ i + 1 }} {{ item.name_hint || item.codes?.[0] || '片段' }}</strong>
            </label>
            <span class="badge" :class="item.matched ? (bothEmpty(item) ? 'b-warn' : 'b-ok') : 'b-warn'">
              {{ item.matched ? (bothEmpty(item) ? '缺金额/份额' : '待核对') : '未匹配' }}
            </span>
          </div>
          <div class="paste-raw">{{ item.raw }}</div>
          <div v-if="item.candidates && item.candidates.length" class="field" style="margin-top:8px">
            <label class="xs">匹配到的产品（请核对）</label>
            <select class="select" :value="matchedIndex(item)" @change="onMatchChange(item, $event)">
              <option :value="-1">— 暂不匹配此项 —</option>
              <option v-for="(c, ci) in item.candidates" :key="c.provider_key" :value="ci">{{ c.title }}（{{ c.code_label || c.share_code }}）</option>
            </select>
          </div>
          <div class="form-grid-3" style="margin-top:8px">
            <div class="field">
              <label class="xs">份额</label>
              <input v-model="item.sharesInput" type="number" class="input" placeholder="份额" />
            </div>
            <div class="field">
              <label class="xs">金额（元）</label>
              <input v-model="item.amountInput" type="number" class="input" placeholder="金额" />
            </div>
            <div class="field">
              <label class="xs">参考净值</label>
              <input v-model="item.navInput" type="number" class="input" placeholder="净值" />
            </div>
          </div>
          <div class="muted xs" style="margin-top:6px">{{ item.statusText }}<span v-if="item.selected && item.matched && bothEmpty(item)" class="up-text"> · 请至少填写份额或金额一项</span></div>
        </div>
      </div>
      <div v-else class="empty-mini" style="margin-top:14px">粘贴文字后点「解析并匹配产品」，识别出的每一笔会列在这里让你勾选确认。</div>
    </div>

    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" @click="app.closeModal()">取消</button>
      <button type="button" class="btn btn-primary" :disabled="!(s.pasteItems || []).some((x) => x.selected)" @click="app.importPasteItems()">导入选中项</button>
    </div>
  </div>
</template>

<style scoped>
.paste-list { margin-top: 14px; display: grid; gap: 12px; }
.paste-item { padding: 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface-2); }
.paste-raw { margin-top: 6px; font-size: 12px; color: var(--text-secondary); word-break: break-all; line-height: 1.5; }
</style>
