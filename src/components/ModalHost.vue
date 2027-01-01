<script setup>
import { computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue';
import { useApp } from '../runtime/useApp.js';
import TxModal from './modals/TxModal.vue';
import AddProductModal from './modals/AddProductModal.vue';
import ConfirmTxModal from './modals/ConfirmTxModal.vue';
import ManualNavModal from './modals/ManualNavModal.vue';
import RuleModal from './modals/RuleModal.vue';
import TokenModal from './modals/TokenModal.vue';
import PasteImportModal from './modals/PasteImportModal.vue';
import CsvImportModal from './modals/CsvImportModal.vue';
import DangerModal from './modals/DangerModal.vue';
import CompareModal from './modals/CompareModal.vue';

const app = useApp();
const type = computed(() => app.state.modal.type);
const isCompare = computed(() => type.value === 'compare');

const compMap = {
  tx: TxModal,
  addProduct: AddProductModal,
  confirmTx: ConfirmTxModal,
  manualNav: ManualNavModal,
  rule: RuleModal,
  token: TokenModal,
  pasteImport: PasteImportModal,
  csvImport: CsvImportModal,
  danger: DangerModal,
  compare: CompareModal,
};
const activeComp = computed(() => compMap[type.value] || null);

function onMaskClick() {
  if (!app.state.modal.busy) {
    if (isCompare.value) app.closeCompareView();
    app.closeModal();
  }
}

function onKeydown(e) {
  if (e.key !== 'Escape') return;
  if (app.state.modal.type) {
    if (!app.state.modal.busy) {
      e.stopPropagation();
      if (isCompare.value) app.closeCompareView();
      app.closeModal();
    }
  }
}

watch(type, (nv) => {
  if (typeof document !== 'undefined') {
    document.body.style.overflow = nv ? 'hidden' : '';
  }
});

onMounted(() => window.addEventListener('keydown', onKeydown, true));
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true);
  if (typeof document !== 'undefined') document.body.style.overflow = '';
});
</script>

<template>
  <teleport to="body">
    <transition name="modal">
      <div v-if="activeComp" class="modal-mask" role="presentation" @click.self="onMaskClick">
        <div class="modal-card" :class="{ 'modal-wide': isCompare }" role="dialog" aria-modal="true">
          <component :is="activeComp" :key="type" />
        </div>
      </div>
    </transition>
  </teleport>
</template>

<style>
@media (max-width: 640px) {
  .modal-enter-from .modal-card, .modal-leave-to .modal-card {
    transform: translateY(100%);
    opacity: 1;
  }
  .modal-enter-active .modal-card { transition: transform 260ms var(--ease-out); }
  .modal-leave-active .modal-card { transition: transform 200ms cubic-bezier(0.4, 0, 1, 1); }
}
</style>
