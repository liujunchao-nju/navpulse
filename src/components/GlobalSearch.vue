<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from './AppIcon.vue';

const props = defineProps({ placeholder: { type: String, default: '搜产品名或份额代码' } });
const app = useApp();
const openLocal = ref(false);
const inputRef = ref(null);
const rootRef = ref(null);
let debTimer = null;

const s = computed(() => app.state.search);

function onInput(e) {
  const q = e.target.value;
  s.value.query = q;
  openLocal.value = true;
  if (debTimer) clearTimeout(debTimer);
  debTimer = setTimeout(() => {
    if (q.trim()) app.searchProducts(q, { target: 'search' });
    else { s.value.results = []; s.value.open = false; }
  }, 250);
}

function onFocus() {
  if (s.value.query && s.value.results.length) openLocal.value = true;
}

async function onEnter() {
  if (debTimer) clearTimeout(debTimer);
  const q = s.value.query.trim();
  if (!q) return;
  const ok = await app.quickAddFromText(q);
  if (ok) {
    openLocal.value = false;
    if (inputRef.value) inputRef.value.blur();
  } else {
    // 模糊词不直接添加，保持候选展开供用户核对点选
    openLocal.value = true;
    s.value.open = true;
  }
}

function closeDrop() {
  openLocal.value = false;
  app.state.search.open = false;
}

function addItem(item, openTx) {
  openLocal.value = false;
  app.state.search.open = false;
  app.addCandidate(item, { openTxAfter: openTx });
}

function onDocPointerDown(e) {
  const root = rootRef.value;
  // 隐藏的桌面/移动镜像实例绝不干扰可见实例的下拉框
  if (!root || root.offsetParent === null) return;
  if (!(openLocal.value || s.value.open)) return;
  if (e.target && root.contains(e.target)) return;
  closeDrop();
}

onMounted(() => {
  if (typeof document !== 'undefined') document.addEventListener('pointerdown', onDocPointerDown, true);
});

onBeforeUnmount(() => {
  if (debTimer) clearTimeout(debTimer);
  if (typeof document !== 'undefined') document.removeEventListener('pointerdown', onDocPointerDown, true);
});
</script>

<template>
  <div ref="rootRef" class="gsearch">
    <div class="gsearch-bar">
      <div class="gsearch-input-wrap">
        <AppIcon name="search" :size="16" class="gsearch-icon" />
        <input
          ref="inputRef"
          :value="s.query"
          class="gsearch-input"
          :placeholder="placeholder"
          aria-label="全局搜索产品"
          @input="onInput"
          @focus="onFocus"
          @keydown.enter.prevent="onEnter"
          @keydown.esc.stop.prevent="closeDrop"
        />
        <span v-if="s.searching" class="spinner gsearch-spin" />
        <button v-else-if="s.query" type="button" class="gsearch-clear" aria-label="清空搜索" @click="s.query = ''; app.searchProducts('', { target: 'search' }); closeDrop()">
          <AppIcon name="close" :size="13" />
        </button>
      </div>
      <button type="button" class="btn btn-primary gsearch-add" title="添加新产品" @click="app.openAddModal(s.query)">
        <AppIcon name="plus" :size="15" /> <span>快速添加</span>
      </button>
    </div>

    <transition name="drop">
      <div v-if="openLocal && s.open" class="gsearch-drop card-elevated">
        <div class="gsearch-drop-head">
          <span class="muted small">{{ s.searching ? '正在搜索公开产品库…' : `找到 ${s.results.length} 个相关份额` }}</span>
          <button type="button" class="link-btn" @click="closeDrop">收起</button>
        </div>
        <div v-if="s.hint" class="gsearch-hint">{{ s.hint }}</div>
        <div v-if="!s.results.length && !s.searching" class="gsearch-empty">
          <p>没找到「{{ s.query }}」？可以换产品全名或份额代码再试。</p>
          <button type="button" class="btn btn-soft btn-sm" @click="closeDrop(); app.openAddModal(s.query)">打开添加面板手工确认</button>
        </div>
        <div v-else class="gsearch-list">
          <div v-for="item in s.results.slice(0, 10)" :key="item.provider_key || item.ref" class="gsearch-row">
            <div class="gsearch-info">
              <div class="gsearch-title">{{ item.title || item.name }}</div>
              <div class="gsearch-sub">
                <span class="mono">{{ item.share_code || item.code_label || '—' }}</span>
                <span v-if="item.manager_org || item.subtitle"> · {{ item.manager_org || item.subtitle }}</span>
                <span v-if="item.risk_level"> · {{ item.risk_level }}</span>
              </div>
            </div>
            <div class="gsearch-btns">
              <button type="button" class="btn btn-sm btn-ghost" @click="addItem(item, false)">添加</button>
              <button type="button" class="btn btn-sm btn-soft" @click="addItem(item, true)">记一笔</button>
            </div>
          </div>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.drop-enter-active { transition: opacity 170ms var(--ease-out), transform 170ms var(--ease-out); }
.drop-leave-active { transition: opacity 120ms var(--ease-in-out), transform 120ms var(--ease-in-out); }
.drop-enter-from, .drop-leave-to { opacity: 0; transform: translateY(-6px); }
</style>
