<script setup>
import { computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from '../components/AppIcon.vue';
import GlobalSearch from '../components/GlobalSearch.vue';
import ModalHost from '../components/ModalHost.vue';
import DetailDrawer from '../components/DetailDrawer.vue';
import CompareTray from '../components/CompareTray.vue';
import ToastStack from '../components/ToastStack.vue';
import TodayView from './TodayView.vue';
import LedgerView from './LedgerView.vue';
import PickerView from './PickerView.vue';
import MineView from './MineView.vue';

const app = useApp();
if (typeof window !== 'undefined') {
  window.__NAV_APP__ = app;
}

const s = computed(() => app.state);

const navItems = [
  { route: 'today', label: '今日', icon: 'today' },
  { route: 'ledger', label: '持仓', icon: 'ledger' },
  { route: 'picker', label: '选品', icon: 'picker' },
  { route: 'mine', label: '我的', icon: 'mine' },
];

const viewMap = { today: TodayView, ledger: LedgerView, picker: PickerView, mine: MineView };
const activeView = computed(() => viewMap[s.value.route] || TodayView);

let inited = false;
onMounted(() => {
  if (!inited) {
    inited = true;
    if (!app.state.ready && !app.state.bootError) app.rt.init().catch(() => {});
  }
  window.addEventListener('keydown', onGlobalKey);
});

onBeforeUnmount(() => { window.removeEventListener('keydown', onGlobalKey); });

function reloadPage() { window.location.reload(); }

function onGlobalKey(e) {
  if (e.key !== 'Escape') return;
  if (!app.state.modal.type && app.state.detail.open) app.closeDetail();
}

watch(() => app.state.compare.open, (v) => {
  if (v && app.state.modal.type !== 'compare') app.openModal('compare');
});
watch(() => app.state.modal.type, (nv) => {
  if (nv === 'compare') app.state.compare.open = true;
  else if (app.state.compare.open) app.closeCompareView();
});
</script>

<template>
  <!-- Boot splash -->
  <div v-if="!s.ready" class="boot-screen">
    <div class="boot-card">
      <div class="brand-logo">NP</div>
      <h1 class="brand-name">份额观测台</h1>
      <p class="brand-sub">NavPulse</p>
      <template v-if="s.bootError">
        <div class="boot-error">
          <p>本地账本启动遇到问题：{{ s.bootError }}</p>
          <p class="muted small">你的本地账本数据不会被自动清除。可以尝试重新加载页面。</p>
          <button type="button" class="btn btn-primary" @click="reloadPage">重新加载</button>
        </div>
      </template>
      <div v-else class="boot-loading">
        <div class="sk sk-line" /><div class="sk sk-line short" />
        <p class="muted small">正在打开本地账本与公开净值…</p>
      </div>
    </div>
  </div>

  <div v-else class="app-shell">
    <!-- Desktop sidebar -->
    <aside class="sidebar desktop-sidebar">
      <div class="brand-block" @click="app.go('today')">
        <div class="brand-logo">NP</div>
        <div>
          <div class="brand-name-sm">份额观测台</div>
          <div class="brand-sub-sm">NavPulse</div>
        </div>
      </div>

      <nav class="side-nav" aria-label="主导航">
        <button v-for="n in navItems" :key="n.route" type="button" class="side-nav-item" :class="{ active: s.route === n.route }" @click="app.go(n.route)">
          <AppIcon :name="n.icon" :size="18" />
          <span>{{ n.label }}</span>
          <span v-if="n.route === 'ledger' && s.pendingTxs.length" class="side-pill">{{ s.pendingTxs.length }}</span>
        </button>
      </nav>

      <div class="side-foot">
        <div class="side-time" v-if="s.marketStatus.generated_at">
          <span class="muted">公开行情时点</span>
          <div class="side-time-val">{{ s.marketStatus.generated_at }}</div>
        </div>
        <div class="side-toggle-row">
          <button type="button" class="side-mini-btn" title="深浅色切换" @click="app.toggleTheme()">
            <span class="icon-slot"><transition name="icon-swap" mode="out-in"><AppIcon :key="'t' + s.theme" :name="s.theme === 'dark' ? 'sun' : 'moon'" :size="15" /></transition></span> {{ s.theme === 'dark' ? '浅色' : '深色' }}
          </button>
          <button type="button" class="side-mini-btn" :title="s.hideAmounts ? '显示金额' : '隐藏金额'" @click="app.toggleHideAmounts()">
            <span class="icon-slot"><transition name="icon-swap" mode="out-in"><AppIcon :key="'h' + s.hideAmounts" :name="s.hideAmounts ? 'eyeOff' : 'eye'" :size="15" /></transition></span> {{ s.hideAmounts ? '显金额' : '防窥' }}
          </button>
        </div>
        <div class="side-legal">本地账本 · 加密同步可选</div>
      </div>
    </aside>

    <div class="app-main">
      <!-- Update available banner -->
      <div v-if="s.updateAvailable" class="update-banner">
        <span>新版本界面已就绪，点击立即升级（不影响账本数据）</span>
        <button type="button" class="btn btn-xs btn-primary" @click="app.applyUpdateNow()">立即升级</button>
      </div>

      <!-- Desktop topbar -->
      <header class="topbar desktop-only">
        <GlobalSearch />
        <div class="topbar-actions">
          <button type="button" class="icon-btn" :title="s.hideAmounts ? '显示金额' : '隐藏金额（防窥）'" :aria-label="s.hideAmounts ? '显示金额' : '隐藏金额'" @click="app.toggleHideAmounts()">
            <span class="icon-slot"><transition name="icon-swap" mode="out-in"><AppIcon :key="'h' + s.hideAmounts" :name="s.hideAmounts ? 'eyeOff' : 'eye'" :size="18" /></transition></span>
          </button>
          <button type="button" class="icon-btn" title="切换深浅色" aria-label="切换深浅色" @click="app.toggleTheme()">
            <span class="icon-slot"><transition name="icon-swap" mode="out-in"><AppIcon :key="'t' + s.theme" :name="s.theme === 'dark' ? 'sun' : 'moon'" :size="18" /></transition></span>
          </button>
          <button type="button" class="btn btn-soft btn-sm" @click="app.openModal('pasteImport')">导入持仓</button>
        </div>
      </header>

      <!-- Mobile topbar + always-visible search bar -->
      <div class="mobile-top-area mobile-only">
        <div class="mobile-brand-bar">
          <div class="mobile-brand-left" @click="app.go('today')">
            <div class="brand-logo sm">NP</div>
            <div>
              <div class="mobile-brand-title">份额观测台</div>
              <div class="brand-sub-sm">NavPulse</div>
            </div>
          </div>
          <div class="mobile-brand-actions">
            <button type="button" class="icon-btn" :aria-label="s.hideAmounts ? '显示金额' : '隐藏金额'" @click="app.toggleHideAmounts()">
              <span class="icon-slot"><transition name="icon-swap" mode="out-in"><AppIcon :key="'h' + s.hideAmounts" :name="s.hideAmounts ? 'eyeOff' : 'eye'" :size="18" /></transition></span>
            </button>
            <button type="button" class="icon-btn" aria-label="切换深浅色" @click="app.toggleTheme()">
              <span class="icon-slot"><transition name="icon-swap" mode="out-in"><AppIcon :key="'t' + s.theme" :name="s.theme === 'dark' ? 'sun' : 'moon'" :size="18" /></transition></span>
            </button>
          </div>
        </div>
        <div class="mobile-search-sticky" data-testid="mobile-search-bar">
          <GlobalSearch />
        </div>
      </div>

      <main class="page-content">
        <div class="view-wrap">
          <transition name="view" mode="out-in">
            <component :is="activeView" :key="s.route" />
          </transition>
        </div>
      </main>
    </div>

    <!-- Mobile bottom nav -->
    <nav class="mobile-bottom-nav mobile-only" aria-label="底部主导航">
      <button v-for="n in navItems" :key="n.route" type="button" class="mnav-item" :class="{ active: s.route === n.route }" @click="app.go(n.route)">
        <span class="mnav-icon-wrap">
          <AppIcon :name="n.icon" :size="20" />
          <span v-if="n.route === 'ledger' && s.pendingTxs.length" class="mnav-dot">{{ s.pendingTxs.length }}</span>
        </span>
        <span class="mnav-label">{{ n.label }}</span>
      </button>
    </nav>

    <CompareTray />
    <ModalHost />
    <DetailDrawer />
    <ToastStack />
  </div>
</template>

<style scoped>
.boot-screen { min-height: 100dvh; display: flex; align-items: center; justify-content: center; background: var(--bg); padding: 24px; }
.boot-card { max-width: 360px; width: 100%; text-align: center; padding: 36px 28px; background: var(--surface); border-radius: 24px; box-shadow: var(--shadow-md); }
.boot-card .brand-logo { margin: 0 auto 14px; }
.boot-card .brand-name { font-size: 22px; margin-bottom: 4px; }
.boot-card .brand-sub { color: var(--text-tertiary); font-size: 13px; margin-bottom: 22px; }
.boot-loading .sk { height: 12px; border-radius: 6px; background: var(--skeleton-bg); margin: 0 auto 10px; width: 72%; }
.boot-loading .sk.short { width: 48%; margin-bottom: 18px; }
.boot-error { display: grid; gap: 12px; justify-items: center; font-size: 13px; line-height: 1.6; color: var(--risk); }
.icon-slot { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; flex-shrink: 0; }
.side-mini-btn .icon-slot { width: 15px; height: 15px; }
</style>
