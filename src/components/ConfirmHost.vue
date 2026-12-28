<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue'
import { useRoute } from 'vue-router'
import AppModal from './AppModal.vue'
import { confirmation, settleConfirmation } from '../services/confirm'
import { t } from '../i18n'
const route = useRoute()
watch(() => route.fullPath, () => settleConfirmation(false))
onBeforeUnmount(() => settleConfirmation(false))
</script>
<template>
  <AppModal v-if="confirmation" :title="confirmation.title || t('common.confirm')" initial-focus=".confirm-cancel" @close="settleConfirmation(false)">
    <p class="confirm-message">{{ confirmation.message }}</p>
    <template #footer>
      <div class="confirm-actions">
        <button type="button" class="btn confirm-cancel" @click="settleConfirmation(false)">{{ t('common.cancel') }}</button>
        <button type="button" class="btn confirm-accept" :class="confirmation.danger ? 'btn-danger' : 'btn-primary'" @click="settleConfirmation(true)">{{ confirmation.confirmLabel || t('common.confirm') }}</button>
      </div>
    </template>
  </AppModal>
</template>
<style scoped>
.confirm-message {
  margin: 0;
  padding: 16px 18px;
  font-size: var(--fs-sm);
  color: var(--text-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.6;
}
.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}
.confirm-actions .btn {
  min-width: 72px;
}
</style>
