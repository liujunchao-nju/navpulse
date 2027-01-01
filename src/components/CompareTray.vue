<script setup>
import { computed } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from './AppIcon.vue';

const app = useApp();
const visible = computed(() => app.state.compare.keys.length > 0 && app.state.modal.type !== 'compare' && !app.state.compare.open);

function openCompare() {
  app.openCompareView();
  app.openModal('compare');
}
</script>

<template>
  <transition name="tray">
    <div v-if="visible" class="compare-tray" role="region" aria-label="产品对比托盘">
      <div class="tray-left">
        <span class="tray-count">已选 {{ app.state.compare.keys.length }}/4</span>
        <transition-group name="chip" tag="div" class="tray-chips">
          <span v-for="it in app.state.compare.items" :key="it.key" class="tray-chip">
            <span class="tray-chip-name">{{ it.name }}</span>
            <button type="button" class="chip-x" :aria-label="'移除 ' + it.name" @click="app.toggleCompare(it.key)"><AppIcon name="close" :size="12" /></button>
          </span>
          <span v-if="app.state.compare.items.length < app.state.compare.keys.length" key="__loading" class="muted small">加载中…</span>
        </transition-group>
      </div>
      <div class="tray-actions">
        <button type="button" class="btn btn-ghost btn-sm" @click="app.clearCompare()">清空</button>
        <button type="button" class="btn btn-primary" @click="openCompare">
          <AppIcon name="compare" :size="15" /> 并排对比（{{ app.state.compare.keys.length }}）
        </button>
      </div>
    </div>
  </transition>
</template>

<style scoped>
.tray-enter-active, .tray-leave-active { transition: opacity 200ms var(--ease-out), transform 200ms var(--ease-out); }
.tray-enter-from, .tray-leave-to { opacity: 0; transform: translateY(14px); }
.tray-enter-to, .tray-leave-from { transform: translateY(0); }
</style>
