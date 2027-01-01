<script setup>
import { useApp } from '../runtime/useApp.js';
import AppIcon from './AppIcon.vue';

const app = useApp();
</script>

<template>
  <div class="toast-stack" aria-live="polite">
    <transition-group name="toast">
      <div
        v-for="t in app.state.toasts"
        :key="t.id"
        class="toast-item"
        :class="'toast-' + (t.type || 'info')"
        @mouseenter="t.pause && t.pause()"
        @mouseleave="t.resume && t.resume()"
      >
        <span class="toast-dot" />
        <div class="toast-text">{{ t.text }}</div>
        <button v-if="t.actionLabel" type="button" class="toast-action" @click="app.runToastAction(t.id)">{{ t.actionLabel }}</button>
        <button type="button" class="toast-close" aria-label="关闭提示" @click="app.dismissToast(t.id)">
          <AppIcon name="close" :size="14" />
        </button>
      </div>
    </transition-group>
  </div>
</template>

<style scoped>
.toast-enter-active { transition: opacity 200ms var(--ease-out), transform 220ms var(--ease-out); }
.toast-leave-active { transition: opacity 160ms var(--ease-exit, var(--ease-out)), transform 170ms var(--ease-in-out); }
.toast-enter-from { opacity: 0; transform: translateY(10px) scale(0.98); }
.toast-leave-to { opacity: 0; transform: translateY(-6px) scale(0.98); }
.toast-move { transition: transform 220ms var(--ease-out); }
@media (prefers-reduced-motion: reduce) {
  .toast-enter-active, .toast-leave-active, .toast-move { transition: opacity 0.001ms; }
  .toast-enter-from, .toast-leave-to { transform: none; }
}
</style>
