<script setup>
import { ref, onMounted } from 'vue';
import { useApp } from '../../runtime/useApp.js';

const app = useApp();
const cancelBtn = ref(null);
onMounted(() => { if (cancelBtn.value) cancelBtn.value.focus(); });
</script>

<template>
  <div>
    <div class="modal-head">
      <h3 class="modal-title">{{ app.state.dangerDraft.title || '请确认这个操作' }}</h3>
    </div>
    <div class="modal-body">
      <p class="desc-text">{{ app.state.dangerDraft.desc }}</p>
      <div v-if="app.state.modal.error" class="inline-error" style="margin-top:12px">{{ app.state.modal.error }}</div>
    </div>
    <div class="modal-foot">
      <button ref="cancelBtn" type="button" class="btn btn-soft" :disabled="app.state.modal.busy" @click="app.closeModal()">先不操作</button>
      <button type="button" class="btn btn-danger" :disabled="app.state.modal.busy" @click="app.runDanger()">
        <span v-if="app.state.modal.busy" class="spinner light" /> {{ app.state.modal.busy ? '处理中…' : (app.state.dangerDraft.confirmText || '确认执行') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.desc-text { font-size: 14px; line-height: 1.75; color: var(--text-secondary); word-break: break-word; }
</style>
