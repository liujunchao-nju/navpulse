<script setup>
import { computed } from 'vue';
import { useApp } from '../../runtime/useApp.js';
import AppIcon from '../AppIcon.vue';

const app = useApp();
const cmp = computed(() => app.state.compare);

function close() {
  app.closeCompareView();
  app.closeModal();
}
function openTx(it) {
  app.openTxModal({ provider_key: it.key, title: it.name, unit_kind: it.unit_kind });
}
</script>

<template>
  <div>
    <div class="modal-head">
      <div>
        <h3 class="modal-title">产品并排对比</h3>
        <p class="card-sub">最多同时对比 4 只，不同收益口径分开标明，避免拿苹果比橘子</p>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭对比" @click="close"><AppIcon name="close" :size="18" /></button>
    </div>

    <div class="modal-body">
      <div v-if="!cmp.items.length" class="empty-mini">对比列表为空，回到「选品」或「持仓」点「对比」加入产品。</div>
      <div v-else class="compare-scroll">
        <table class="compare-table">
          <thead>
            <tr>
              <th class="sticky-col cmp-label-head">对比项目</th>
              <th v-for="it in cmp.items" :key="it.key" class="cmp-prod-head">
                <div class="cmp-prod-top">
                  <span class="cmp-prod-name">{{ it.name }}</span>
                  <button type="button" class="chip-x" aria-label="移出对比" @click="app.toggleCompare(it.key)"><AppIcon name="close" :size="13" /></button>
                </div>
                <button type="button" class="btn btn-sm btn-soft" style="margin-top:8px" @click="openTx(it)">记一笔</button>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in cmp.matrix" :key="row.key || row.label">
              <td class="sticky-col cmp-label">{{ row.label }}</td>
              <td v-for="(cell, ci) in row.cells" :key="cmp.items[ci] ? cmp.items[ci].key : ci" class="cmp-cell">{{ cell }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="muted xs" style="margin-top:10px">手机端可左右滑动表格查看各产品列。数据均来自公开渠道，仅供参考。</p>
    </div>

    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" @click="app.clearCompare()">清空对比</button>
      <button type="button" class="btn btn-primary" @click="close">看完了</button>
    </div>
  </div>
</template>

<style scoped>
.compare-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--border); border-radius: 14px; }
.compare-table { border-collapse: separate; border-spacing: 0; min-width: 640px; width: 100%; font-size: 13px; }
.compare-table th, .compare-table td { padding: 10px 12px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
.compare-table tbody tr:last-child td { border-bottom: none; }
.sticky-col { position: sticky; left: 0; z-index: 2; background: var(--surface); min-width: 108px; box-shadow: 1px 0 0 var(--border); }
.cmp-label { font-weight: 600; color: var(--text-secondary); white-space: nowrap; }
.cmp-cell { color: var(--text); min-width: 130px; }
.cmp-prod-head { background: var(--surface-2); min-width: 150px; vertical-align: top; }
.cmp-prod-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; }
.cmp-prod-name { font-weight: 600; font-size: 13px; line-height: 1.45; word-break: break-word; }
@media (max-width: 640px) {
  .compare-table { min-width: 500px; }
  .sticky-col { min-width: 108px; white-space: nowrap; line-height: 1.35; font-size: 12px; }
  .cmp-prod-head { min-width: 128px; }
  .cmp-cell { min-width: 126px; font-size: 12.5px; }
}
</style>
