<script setup>
import { ref, computed } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from '../components/AppIcon.vue';
import AnimatedMoney from '../components/AnimatedMoney.vue';
import SegmentedControl from '../components/SegmentedControl.vue';
import { fmtMoney, fmtNum, sideInfo, txStatusInfo, openStatusInfo, shortMd } from '../components/utils.js';

const app = useApp();
const s = computed(() => app.state);
const tab = ref('current');

const tabs = computed(() => [
  { key: 'current', label: '当前持仓', count: s.value.positions.length },
  { key: 'pending', label: '在途待确认', count: s.value.pendingTxs.length },
  { key: 'all', label: '全部流水', count: s.value.transactions.length },
  { key: 'closed', label: '已清仓 / 复盘', count: s.value.closedPositions.length },
]);

const hide = computed(() => s.value.hideAmounts);
function money(v) { return hide.value ? '••••' : '¥' + fmtMoney(v); }
function pctText(v, withBrackets = false) {
  if (hide.value) return withBrackets ? '(••••)' : '••••';
  if (v === null || v === undefined || Number.isNaN(Number(v))) return withBrackets ? '(—)' : '—';
  const n = Number(v);
  return (withBrackets ? '(' : '') + (n > 0 ? '+' : '') + n.toFixed(2) + (withBrackets ? '%)' : '%');
}

const segTabs = computed(() => tabs.value.map((t) => ({ value: t.key, label: t.label, badge: t.count || undefined })));

function isCompared(p) { return app.state.compare.keys.indexOf(p.ref || p.instrument_id) >= 0; }
function toggleCmpPos(p) { app.toggleCompare(p.ref || p.instrument_id); }
function manualNav(p) {
  app.openManualNavModal(p);
  if (p.unit_kind) app.state.manualNavDraft._unitKind = p.unit_kind;
  app.state.manualNavDraft._name = p.name || p.ref;
}
function posCode(p) { return p.share_code || p.code_label || String(p.ref || p.instrument_id || '').split(':')[1] || p.ref; }
</script>

<template>
  <div class="view-page" data-testid="view-ledger">
    <section class="page-head-row">
      <div>
        <h1 class="page-title">我的持仓与账本</h1>
        <p class="page-sub">每一分钱都有记录。在途申购确认后自动折算份额，删除与取消都支持撤销。</p>
      </div>
      <button type="button" class="btn btn-primary" data-testid="ledger-add-tx" @click="app.openTxModal()">
        <AppIcon name="plus" :size="16" /> 记一笔
      </button>
    </section>

    <SegmentedControl v-model="tab" class="ledger-seg" :options="segTabs" full aria-label="持仓分类" />

    <!-- Current positions -->
    <transition name="fade" mode="out-in">
      <div :key="tab">
        <section v-if="tab === 'current'" class="card">
          <div v-if="!s.positions.length" class="empty-state">
            <p class="strong">当前还没有确认持仓</p>
            <p class="muted small">买完后点右上角「记一笔」，或先用「在途待确认」查看刚买入的单子。</p>
            <div class="btn-row" style="justify-content:center; margin-top:12px">
              <button type="button" class="btn btn-primary" @click="app.openTxModal()">记一笔买入</button>
              <button type="button" class="btn btn-soft" @click="app.openModal('pasteImport')">批量粘贴导入</button>
            </div>
          </div>

          <!-- Desktop table -->
          <div v-else class="table-wrap desktop-only">
            <table class="data-table">
              <thead>
                <tr>
                  <th>产品名称 / 代码</th>
                  <th class="num-r">持有市值</th>
                  <th class="num-r">最近一期收益</th>
                  <th class="num-r">持有浮动盈亏</th>
                  <th class="num-r">最新净值 / 归属日</th>
                  <th class="ops-col">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="p in s.positions" :key="p.key || p.ref">
                  <td>
                    <div class="strong table-prod-name">{{ p.name }}</div>
                    <div class="tag-row" style="margin-top:4px">
                      <span class="badge b-muted mono">{{ posCode(p) }}</span>
                      <span v-if="p.channel_org" class="badge b-muted">{{ p.channel_org }}</span>
                      <span v-if="p.asset_label" class="badge b-blue">{{ p.asset_label }}</span>
                    </div>
                  </td>
                  <td class="num-r"><div class="money-main"><AnimatedMoney :value="Number(p.market_value || 0)" :colored="false" :hide="hide" /></div><div class="muted xs">成本 {{ money(p.cost_total) }}</div></td>
                  <td class="num-r"><div class="strong num"><AnimatedMoney :value="Number(p.latest_gain || 0)" signed :hide="hide" /></div><div class="muted xs">{{ p.latest_gain_date || p.price_date || '—' }}</div></td>
                  <td class="num-r">
                    <div class="strong num"><AnimatedMoney :value="Number(p.float_pnl || 0)" signed :hide="hide" /></div>
                    <div class="nowrap small" :class="hide ? 'muted' : (Number(p.float_pnl) > 0 ? 'up-text' : Number(p.float_pnl) < 0 ? 'down-text' : 'muted')">{{ pctText(p.float_pnl_pct) }}</div>
                  </td>
                  <td class="num-r"><div class="num strong">{{ p.current_price ? Number(p.current_price).toFixed(4) : '—' }}</div><div class="muted xs">{{ p.price_date || '—' }}</div></td>
                  <td class="ops-col">
                    <div class="row-ops">
                      <button type="button" class="btn btn-xs btn-soft" @click="app.openTxModalForPosition(p)">记一笔</button>
                      <button type="button" class="btn btn-xs btn-ghost" @click="app.openDetail(p)">详情</button>
                      <button type="button" class="btn btn-xs" :class="isCompared(p) ? 'btn-soft active-cmp' : 'btn-ghost'" @click="toggleCmpPos(p)">{{ isCompared(p) ? '已对比' : '对比' }}</button>
                      <button type="button" class="btn btn-xs btn-ghost" @click="manualNav(p)">补净值</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- Mobile cards -->
          <div class="mobile-pos-list">
            <article v-for="p in s.positions" :key="'m-' + (p.key || p.ref)" class="pos-mcard">
              <div class="pos-mcard-head">
                <div style="min-width:0">
                  <div class="pos-mcard-name">{{ p.name }}</div>
                  <div class="tag-row" style="margin-top:5px">
                    <span class="badge b-muted mono">{{ posCode(p) }}</span>
                    <span v-if="p.channel_org" class="badge b-muted">{{ p.channel_org }}</span>
                    <span v-if="p.asset_label" class="badge b-blue">{{ p.asset_label }}</span>
                  </div>
                </div>
              </div>
              <div class="pos-mcard-grid">
                <div>
                  <div class="muted xs">持有市值</div>
                  <div class="pos-mv"><AnimatedMoney :value="Number(p.market_value || 0)" :colored="false" :hide="hide" /></div>
                </div>
                <div class="text-r">
                  <div class="muted xs">最近收益（{{ shortMd(p.latest_gain_date || p.price_date) }}）</div>
                  <div class="strong num"><AnimatedMoney :value="Number(p.latest_gain || 0)" signed :hide="hide" /></div>
                </div>
                <div>
                  <div class="muted xs">持有浮盈</div>
                  <div class="nowrap"><AnimatedMoney :value="Number(p.float_pnl || 0)" signed :hide="hide" /> <span class="xs nowrap" :class="hide ? 'muted' : (Number(p.float_pnl_pct) > 0 ? 'up-text' : Number(p.float_pnl_pct) < 0 ? 'down-text' : 'muted')">{{ pctText(p.float_pnl_pct, true) }}</span></div>
                </div>
                <div class="text-r">
                  <div class="muted xs">最新净值 / 归属日</div>
                  <div class="num strong nowrap">{{ p.current_price ? Number(p.current_price).toFixed(4) : '—' }} <span class="muted xs">{{ shortMd(p.price_date) }}</span></div>
                </div>
              </div>
              <div class="pos-mcard-ops">
                <button type="button" class="btn btn-xs btn-soft" @click="app.openTxModalForPosition(p)"><AppIcon name="edit" :size="13" /> 记一笔</button>
                <button type="button" class="btn btn-xs btn-ghost" @click="app.openDetail(p)">详情</button>
                <button type="button" class="btn btn-xs" :class="isCompared(p) ? 'btn-soft' : 'btn-ghost'" @click="toggleCmpPos(p)">{{ isCompared(p) ? '已对比' : '对比' }}</button>
                <button type="button" class="btn btn-xs btn-ghost" @click="manualNav(p)">补净值</button>
              </div>
            </article>
          </div>
        </section>

        <!-- Pending -->
        <section v-else-if="tab === 'pending'" class="card">
          <div class="card-head">
            <div><h2 class="card-title">在途待确认（{{ s.pendingTxs.length }}）</h2><p class="card-sub">银行确认净值后份额才会入账；也可在下方手动确认</p></div>
          </div>
          <div v-if="!s.pendingTxs.length" class="empty-mini">没有在途交易。刚提交的申购如果在晚上 20 点后买入，通常会顺延到下一交易日确认。</div>
          <div v-else class="pending-list">
            <div v-for="t in s.pendingTxs" :key="t.id" class="pending-row">
              <div style="min-width:0; flex:1">
                <div class="row-between">
                  <strong>{{ t.instrument_name }}</strong>
                  <span class="badge b-warn">待确认</span>
                </div>
                <div class="muted small" style="margin-top:5px">
                  {{ t.side === 'SELL' ? '卖出' : '买入' }} · 金额 {{ money(t.amount) }}<span v-if="t.shares"> · 份额 {{ hide ? '••••' : fmtNum(t.shares, 2) }}</span> · 下单 {{ t.order_date }}
                </div>
                <div class="muted xs" style="margin-top:4px">预计确认日：{{ t.expected_confirm_date || '随产品规则顺延' }} · 平台：{{ t.channel_org || t.account_name || '默认' }}</div>
              </div>
              <div class="row-ops">
                <button type="button" class="btn btn-sm btn-soft" @click="app.openConfirmModal(t)">确认净值</button>
                <button type="button" class="btn btn-sm btn-ghost" @click="app.cancelPendingTx(t.id)">取消</button>
              </div>
            </div>
          </div>
        </section>

        <!-- All transactions -->
        <section v-else-if="tab === 'all'" class="card">
          <div class="card-head">
            <div><h2 class="card-title">全部流水（{{ s.transactions.length }}）</h2><p class="card-sub">删除会立即重算持仓，并弹出「撤销」按钮</p></div>
          </div>
          <div v-if="!s.transactions.length" class="empty-mini">还没有记账流水。点右上角「记一笔」开始。</div>
          <div v-else class="table-wrap tx-table-wrap">
            <table class="data-table tx-table">
              <thead>
                <tr>
                  <th>方向 / 状态</th><th>产品</th><th class="num-r">金额</th><th class="num-r">份额 / 净值</th><th class="num-r">手续费</th><th>日期</th><th>操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="t in s.transactions.slice(0, 200)" :key="t.id" :class="{ 'row-cancelled': t.status === 'cancelled' }">
                  <td class="nowrap">
                    <span class="badge" :class="sideInfo(t.side).cls">{{ sideInfo(t.side).label }}</span>
                    <span class="badge" :class="txStatusInfo(t.status).cls" style="margin-top:4px; display:inline-flex">{{ txStatusInfo(t.status).label }}</span>
                  </td>
                  <td><div class="strong tx-prod-cell">{{ t.instrument_name }}</div><div class="muted xs">{{ t.channel_org || t.account_name || '' }}<span v-if="t.note"> · {{ t.note }}</span></div></td>
                  <td class="num-r num nowrap">{{ money(t.amount) }}</td>
                  <td class="num-r num nowrap"><div>{{ t.shares ? (hide ? '••••' : fmtNum(t.shares, 2)) : '—' }}</div><div class="muted xs">{{ t.nav ? Number(t.nav).toFixed(4) : '' }}</div></td>
                  <td class="num-r num nowrap">{{ hide ? '••••' : (t.fee ? fmtMoney(t.fee) : '0.00') }}</td>
                  <td class="nowrap small"><div>申 {{ t.order_date || '—' }}</div><div class="muted xs" v-if="t.confirm_date">确 {{ t.confirm_date }}</div></td>
                  <td><button type="button" class="btn btn-xs btn-ghost danger-text" :disabled="t.status === 'cancelled'" @click="app.deleteTx(t.id)">删除</button></td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- Closed -->
        <section v-else class="card">
          <div class="card-head">
            <div><h2 class="card-title">已清仓 / 复盘（{{ s.closedPositions.length }}）</h2><p class="card-sub">已经卖完的产品，留着做收益复盘参考</p></div>
          </div>
          <div v-if="!s.closedPositions.length" class="empty-mini">还没有清仓记录。卖出全部份额后，历史产品会自动归到这里。</div>
          <div v-else class="pending-list">
            <div v-for="p in s.closedPositions" :key="p.key || p.ref" class="pending-row">
              <div>
                <div class="strong">{{ p.name }}</div>
                <div class="muted xs">累计总盈亏：<span :class="Number(p.total_pnl || 0) >= 0 ? 'up-text' : 'down-text'">{{ hide ? '••••' : '¥' + fmtMoney(p.total_pnl) }}</span> · 代码 {{ posCode(p) }}</div>
              </div>
              <div class="row-ops">
                <button type="button" class="btn btn-sm btn-ghost" @click="app.openDetail(p)">详情</button>
                <button type="button" class="btn btn-sm btn-soft" @click="app.openTxModalForPosition(p)">再买一笔</button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </transition>

    <footer class="app-footer-note">数据来自公开渠道，仅供参考，不构成投资建议；实际净值与购买状态以银行 App 及管理人公告为准。</footer>
  </div>
</template>
