<script setup>
import { ref, computed } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from '../components/AppIcon.vue';
import SyncPanel from '../components/SyncPanel.vue';
import InstallGuide from '../components/InstallGuide.vue';
import SegmentedControl from '../components/SegmentedControl.vue';
import { metricLabel, operatorLabel, fmtTime } from '../components/utils.js';

const app = useApp();
const s = computed(() => app.state);

const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent || '') || (/Macintosh/i.test(navigator.userAgent || '') && navigator.maxTouchPoints > 1);
const pushNeedsStandalone = computed(() => isIOS && !s.value.push.standalone);

const calcOpen = ref(false);
const calcTab = ref(1);
const calcTabs = [
  { value: 1, label: '① 净值年化' },
  { value: 2, label: '② 金额×万份' },
  { value: 3, label: '③ 万份↔年化' },
  { value: 4, label: '④ 定期/逆回购' },
];

// 1. NAV annualized
const c1s = ref('1.0000'), c1e = ref('1.0245'), c1d = ref('30');
const calc1 = computed(() => {
  const st = Number(c1s.value), en = Number(c1e.value), d = Number(c1d.value);
  if (!(d > 0)) return { err: '持有天数必须大于 0' };
  if (!(st > 0) || !(en > 0)) return { err: '起止净值都必须大于 0' };
  const rate = (Math.pow(en / st, 365 / d) - 1) * 100;
  return { val: rate.toFixed(2) + '%', sub: `区间净值增长率 ${((en / st - 1) * 100).toFixed(2)}%（几何复利年化）` };
});
// 2. Principal + wanshou
const c2p = ref('100000'), c2w = ref('0.68');
const calc2 = computed(() => {
  const p = Number(c2p.value), w = Number(c2w.value);
  if (!(p > 0)) return { err: '本金必须大于 0' };
  const daily = (p / 10000) * w;
  return { val: `每天约 ¥${daily.toFixed(2)}`, sub: `按当前万份收益折算，单利年化参考约 ${(w * 365 / 10000 * 100).toFixed(2)}%，一年利息约 ¥${(daily * 365).toFixed(0)}` };
});
// 3. Wanshou <-> 7d yield
const c3w = ref('0.68'), c3y = ref('2.45');
const calc3 = computed(() => {
  const w = Number(c3w.value), y = Number(c3y.value);
  const simpleFromW = (w * 365 / 10000) * 100;
  const compFromW = (Math.pow(1 + w / 10000, 365) - 1) * 100;
  const wSimpleFromY = y / 3.65;
  const wCompFromY = (Math.pow(1 + y / 100, 1 / 365) - 1) * 10000;
  return [
    { label: `万份收益 ${w} → 年化参考`, val: `单利 ${simpleFromW.toFixed(2)}% · 日复利 ${compFromW.toFixed(2)}%` },
    { label: `7 日年化 ${y}% → 万份收益折算`, val: `按单利约 ${wSimpleFromY.toFixed(4)} 元 · 按日复利约 ${wCompFromY.toFixed(4)} 元` },
  ];
});
// 4. Fixed / reverse repo interest
const c4p = ref('100000'), c4r = ref('2.35'), c4d = ref('28');
const calc4 = computed(() => {
  const p = Number(c4p.value), r = Number(c4r.value), d = Number(c4d.value);
  if (!(p > 0) || !(d > 0)) return { err: '本金与天数都必须大于 0' };
  const interest = p * (r / 100) * (d / 365);
  return { val: `利息约 ¥${interest.toFixed(2)}`, sub: `到期本息合计约 ¥${(p + interest).toFixed(2)}（按 365 天、未扣佣金费率估算）` };
});

function pushToggle() {
  if (s.value.push.subscribed) app.unsubscribePushNotifications();
  else app.subscribePushNotifications();
}

function ruleScope(r) {
  if (!r.instrument_id) return '全部产品';
  const w = s.value.watchlistItems.find((x) => x.provider_key === r.instrument_id);
  return w ? w.name : r.instrument_id;
}
</script>

<template>
  <div class="view-page" data-testid="view-mine">
    <section class="page-head-row">
      <div>
        <h1 class="page-title">我的 · 数据与偏好</h1>
        <p class="page-sub">同步、备份、提醒和常用小工具都集中在这里。账本始终先存在你自己的设备上。</p>
      </div>
      <div class="btn-row">
        <button type="button" class="btn btn-ghost" @click="app.toggleHideAmounts()"><AppIcon :name="s.hideAmounts ? 'eyeOff' : 'eye'" :size="16" /> {{ s.hideAmounts ? '显示金额' : '隐藏金额' }}</button>
        <button type="button" class="btn btn-ghost" @click="app.toggleTheme()"><AppIcon :name="s.theme === 'dark' ? 'sun' : 'moon'" :size="16" /> {{ s.theme === 'dark' ? '浅色模式' : '深色模式' }}</button>
      </div>
    </section>

    <!-- Sync -->
    <section class="card mine-card" data-testid="mine-sync-card">
      <div class="card-head">
        <div class="mine-title-with-icon">
          <span class="mine-ic"><AppIcon name="cloud" :size="18" /></span>
          <div><h2 class="card-title">多端自动同步</h2><p class="card-sub">端到端加密同步到手机 / iPad / 电脑，云端看不到你的金额</p></div>
        </div>
      </div>
      <SyncPanel />
    </section>

    <!-- Backup -->
    <section class="card mine-card">
      <div class="card-head">
        <div class="mine-title-with-icon">
          <span class="mine-ic"><AppIcon name="shield" :size="18" /></span>
          <div><h2 class="card-title">备份与恢复</h2><p class="card-sub">不依赖同步也能换机：口令发到微信收藏，换手机粘贴回来即可</p></div>
        </div>
      </div>
      <div class="backup-grid">
        <button type="button" class="backup-btn" @click="app.openTokenModal('export')">
          <strong>生成加密账本口令</strong><span>可设密码，防丢防误看</span>
        </button>
        <button type="button" class="backup-btn" @click="app.openTokenModal('import')">
          <strong>粘贴口令恢复账本</strong><span>先预览笔数再恢复，可撤销</span>
        </button>
        <button type="button" class="backup-btn" @click="app.downloadBackupJson()">
          <strong>下载 JSON 备份文件</strong><span>存到电脑文件夹长期保存</span>
        </button>
      </div>
    </section>

    <!-- Push -->
    <section class="card mine-card">
      <div class="card-head">
        <div class="mine-title-with-icon">
          <span class="mine-ic"><AppIcon name="bell" :size="18" /></span>
          <div><h2 class="card-title">净值更新推送</h2><p class="card-sub">晚间披露高峰有净值更新时发一条系统通知（不含金额）</p></div>
        </div>
      </div>
      <div v-if="pushNeedsStandalone" class="notice-banner notice-info" style="margin-bottom:12px">
        <AppIcon name="info" :size="16" /><span>请先添加到主屏幕，再从桌面图标进入后开启推送（iPhone/iPad 在 Safari 网页内不支持网页推送）。</span>
      </div>
      <div class="push-row">
        <div>
          <div class="small">本设备状态：<span class="badge" :class="s.push.subscribed ? 'b-ok' : s.push.supported ? 'b-blue' : 'b-muted'">{{ s.push.subscribed ? '已开启推送' : s.push.supported ? '支持推送，未订阅' : '当前环境不支持 Web Push' }}</span></div>
          <div v-if="s.push.message" class="muted xs" style="margin-top:5px">{{ s.push.message }}</div>
        </div>
        <div class="btn-row">
          <button type="button" class="btn" :class="s.push.subscribed ? 'btn-ghost' : 'btn-primary'" :disabled="s.push.busy || (pushNeedsStandalone && !s.push.subscribed)" @click="pushToggle">
            {{ s.push.busy ? '处理中…' : s.push.subscribed ? '关闭推送' : '开启推送' }}
          </button>
          <button v-if="s.push.subscribed || (s.push.supported && s.push.standalone)" type="button" class="btn btn-soft" @click="app.sendTestPush()">发一条测试推送</button>
        </div>
      </div>
    </section>

    <!-- Rules & Inbox -->
    <section class="card mine-card">
      <div class="card-head wrap-head">
        <div class="mine-title-with-icon">
          <span class="mine-ic"><AppIcon name="bell" :size="18" /></span>
          <div><h2 class="card-title">提醒规则与收件箱 <span v-if="s.unreadAlerts > 0" class="badge b-up">{{ s.unreadAlerts }} 未读</span></h2><p class="card-sub">规则在本地判定，页面打开时会自动巡检</p></div>
        </div>
        <button type="button" class="btn btn-primary btn-sm" @click="app.openRuleModal()"><AppIcon name="plus" :size="14" /> 新建规则</button>
      </div>

      <div class="sub-title-row">我的规则（{{ s.rules.length }}）</div>
      <div v-if="!s.rules.length" class="empty-mini">还没有提醒规则。可以建一条「7日年化低于 2% 提醒我」，或「净值超过 3 天未更新提醒我」。</div>
      <transition-group v-else name="list-fade" tag="div" class="rules-list">
        <div v-for="r in s.rules" :key="r.id || r.uid" class="rule-row">
          <div style="min-width:0; flex:1">
            <div class="strong small">{{ r.name || '未命名规则' }}</div>
            <div class="muted xs" style="margin-top:3px">{{ metricLabel(r.metric) }} · {{ operatorLabel(r.operator) }} · 阈值 {{ r.threshold }} · {{ ruleScope(r) }} · 冷却 {{ r.cooldown_minutes }} 分钟</div>
          </div>
          <div class="rule-ops">
            <button type="button" class="switch-btn" role="switch" :aria-checked="r.enabled !== false" :class="{ on: r.enabled !== false }" :aria-label="r.enabled !== false ? '停用规则' : '启用规则'" @click="app.toggleRule(r.id, !(r.enabled !== false))"><span /></button>
            <button type="button" class="btn btn-xs btn-ghost" @click="app.openRuleModal(r)">编辑</button>
            <button type="button" class="btn btn-xs btn-ghost danger-text" @click="app.deleteRule(r.id)">删除</button>
          </div>
        </div>
      </transition-group>

      <div class="divider" />
      <div class="row-between sub-title-row" style="flex-wrap:wrap; gap:8px">
        <span>消息收件箱（最近 {{ Math.min(20, s.alerts.length) }} 条）</span>
        <div class="btn-row" style="gap:6px">
          <button v-if="s.unreadAlerts > 0" type="button" class="btn btn-xs btn-soft" @click="app.markAllAlertsRead()">全部标为已读</button>
          <button type="button" class="btn btn-xs btn-ghost" @click="app.evaluateRulesNow()">立即检查规则</button>
        </div>
      </div>
      <div v-if="!s.alerts.length" class="empty-mini">暂无提醒消息。一切正常时不会打扰你。</div>
      <transition-group v-else name="list-fade" tag="div" class="alerts-list">
        <div v-for="a in s.alerts.slice(0, 20)" :key="a.id || a.uid || a.triggered_at" class="alert-item" :class="{ unread: !a.ack }">
          <div class="alert-head">
            <span class="strong small">{{ a.title || '提醒' }}</span>
            <span class="muted xs">{{ fmtTime(a.triggered_at) }}</span>
          </div>
          <div class="small muted" style="margin-top:3px">{{ a.message }}</div>
        </div>
      </transition-group>
    </section>

    <!-- Calculator -->
    <section class="card mine-card">
      <button type="button" class="collapse-head" @click="calcOpen = !calcOpen">
        <div class="mine-title-with-icon">
          <span class="mine-ic"><AppIcon name="calculator" :size="18" /></span>
          <div style="text-align:left"><h2 class="card-title">收益速算小工具（4 合 1）</h2><p class="card-sub">纯本地计算不上传任何数字：净值年化、万份收益、利息换算</p></div>
        </div>
        <AppIcon name="chevronDown" :size="18" :style="{ transform: calcOpen ? 'rotate(180deg)' : 'none', transition: 'transform 170ms' }" />
      </button>

      <div class="collapse-grid" :class="{ 'is-open': calcOpen }">
        <div class="collapse-grid-inner">
          <div style="padding-top:16px">
            <div class="calc-seg-wrap">
              <SegmentedControl :model-value="calcTab" :options="calcTabs" full aria-label="速算类型" @update:model-value="calcTab = Number($event)" />
            </div>

            <transition name="fade" mode="out-in">
              <div v-if="calcTab === 1" key="c1" class="calc-panel">
                <div class="form-grid-3">
                  <div class="field"><label>起始单位净值</label><input v-model="c1s" type="number" step="0.0001" class="input" /></div>
                  <div class="field"><label>期末单位净值</label><input v-model="c1e" type="number" step="0.0001" class="input" /></div>
                  <div class="field"><label>持有天数</label><input v-model="c1d" type="number" class="input" /></div>
                </div>
                <div v-if="calc1.err" class="inline-error">{{ calc1.err }}</div>
                <div v-else class="calc-result"><strong class="calc-big">{{ calc1.val }}</strong><p class="muted small">{{ calc1.sub }}</p></div>
                <p class="muted xs">公式：年化 = ((期末净值 ÷ 起始净值)^(365 ÷ 天数) − 1) × 100%，为复利年化口径。</p>
              </div>

              <div v-else-if="calcTab === 2" key="c2" class="calc-panel">
                <div class="form-grid-2">
                  <div class="field"><label>本金（元）</label><input v-model="c2p" type="number" class="input" /></div>
                  <div class="field"><label>每万份收益（元）</label><input v-model="c2w" type="number" step="0.0001" class="input" /></div>
                </div>
                <div v-if="calc2.err" class="inline-error">{{ calc2.err }}</div>
                <div v-else class="calc-result"><strong class="calc-big">{{ calc2.val }}</strong><p class="muted small">{{ calc2.sub }}</p></div>
              </div>

              <div v-else-if="calcTab === 3" key="c3" class="calc-panel">
                <div class="form-grid-2">
                  <div class="field"><label>每万份收益（元）</label><input v-model="c3w" type="number" step="0.0001" class="input" /></div>
                  <div class="field"><label>7 日年化（%）</label><input v-model="c3y" type="number" step="0.01" class="input" /></div>
                </div>
                <div class="calc-result">
                  <div v-for="(r, i) in calc3" :key="i" style="margin-bottom:8px"><div class="muted xs">{{ r.label }}</div><strong>{{ r.val }}</strong></div>
                  <p class="muted xs" style="margin-top:6px">单利假设每天收益不再产生收益；复利（万份收益每日结转）把每天收益并入本金继续计息，所以长期复利年化会略高。</p>
                </div>
              </div>

              <div v-else key="c4" class="calc-panel">
                <div class="form-grid-3">
                  <div class="field"><label>本金（元）</label><input v-model="c4p" type="number" class="input" /></div>
                  <div class="field"><label>年化利率（%）</label><input v-model="c4r" type="number" step="0.01" class="input" /></div>
                  <div class="field"><label>计息天数</label><input v-model="c4d" type="number" class="input" /></div>
                </div>
                <div v-if="calc4.err" class="inline-error">{{ calc4.err }}</div>
                <div v-else class="calc-result"><strong class="calc-big">{{ calc4.val }}</strong><p class="muted small">{{ calc4.sub }}</p></div>
                <p class="muted xs">公式：利息 = 本金 × (年利率% ÷ 100) × (天数 ÷ 365)。</p>
              </div>
            </transition>
          </div>
        </div>
      </div>
    </section>

    <!-- Install -->
    <section class="card mine-card">
      <div class="card-head">
        <div class="mine-title-with-icon">
          <span class="mine-ic"><AppIcon name="phone" :size="18" /></span>
          <div><h2 class="card-title">安装到手机桌面</h2><p class="card-sub">已按你的当前设备自动匹配对应步骤</p></div>
        </div>
      </div>
      <InstallGuide />
    </section>

    <footer class="app-footer-note">
      数据来自公开渠道，仅供参考，不构成投资建议；实际净值与购买状态以银行 App 及管理人公告为准。<br />
      <span class="mono">份额观测台 · NavPulse v{{ s.appVersion }}</span>
    </footer>
  </div>
</template>

<style scoped>
.calc-seg-wrap :deep(button) { font-size: 12px; padding: 7px 6px; }
.calc-result { margin: 14px 0 10px; padding: 14px; border-radius: 12px; background: var(--surface-2); }
.calc-big { font-size: 24px; color: var(--accent); font-variant-numeric: tabular-nums; }
</style>
