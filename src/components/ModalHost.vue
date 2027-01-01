<script setup>
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useApp } from '../runtime/useApp.js';
import { useDismissGesture } from '../composables/useDismissGesture.js';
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
const cardRef = ref(null);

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

const isMobileViewport = ref(typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 640px)').matches : false);
let mqMobile = null;
function syncMobile(e) { isMobileViewport.value = e && e.matches !== undefined ? e.matches : window.innerWidth <= 640; }

const gestureBlocked = computed(() => {
  const m = app.state.modal;
  if (m.busy || m.type === 'danger') return true;
  if (m.type === 'compare') return false;
  return false;
});

function requestClose() {
  const m = app.state.modal;
  if (m.busy || m.type === 'danger') return;
  if (isCompare.value || m.type === 'compare') app.closeCompareView();
  app.closeModal();
}

useDismissGesture({
  target: cardRef,
  panel: cardRef,
  handleSelector: '.modal-head, .modal-grabber',
  busy: gestureBlocked,
  enabled: isMobileViewport,
  onClose: requestClose,
});

function onMaskClick() {
  requestClose();
}

function onKeydown(e) {
  if (e.key !== 'Escape') return;
  if (app.state.modal.type) {
    if (!app.state.modal.busy && app.state.modal.type !== 'danger') {
      e.stopPropagation();
      if (isCompare.value) app.closeCompareView();
      app.closeModal();
    }
  }
}

watch(type, (nv, ov) => {
  if (typeof document !== 'undefined') {
    document.body.style.overflow = nv ? 'hidden' : '';
  }
});

onMounted(() => {
  window.addEventListener('keydown', onKeydown, true);
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mqMobile = window.matchMedia('(max-width: 640px)');
    if (mqMobile.addEventListener) mqMobile.addEventListener('change', syncMobile);
    else if (mqMobile.addListener) mqMobile.addListener(syncMobile);
  }
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true);
  if (mqMobile) {
    if (mqMobile.removeEventListener) mqMobile.removeEventListener('change', syncMobile);
    else if (mqMobile.removeListener) mqMobile.removeListener(syncMobile);
    mqMobile = null;
  }
  if (typeof document !== 'undefined') document.body.style.overflow = '';
});
</script>

<template>
  <teleport to="body">
    <transition name="modal">
      <div v-if="activeComp" class="modal-mask" role="presentation" @click.self="onMaskClick">
        <div ref="cardRef" class="modal-card" :class="{ 'modal-wide': isCompare }" role="dialog" aria-modal="true">
          <div class="modal-grabber" aria-hidden="true"><span /></div>
          <component :is="activeComp" :key="type" />
        </div>
      </div>
    </transition>
  </teleport>
</template>
