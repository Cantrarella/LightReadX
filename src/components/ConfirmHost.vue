<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import AppModal from './AppModal.vue'
import {
  confirmation,
  duplicateImportPrompt,
  settleConfirmation,
  settleDuplicateImport,
  type DuplicateImportAction,
} from '../services/confirm'
import { t } from '../i18n'
const route = useRoute()
const applyDuplicateAll = ref(false)
watch(duplicateImportPrompt, () => { applyDuplicateAll.value = false })
watch(() => route.fullPath, () => {
  settleConfirmation(false)
  settleDuplicateImport('skip', false)
})
onBeforeUnmount(() => {
  settleConfirmation(false)
  settleDuplicateImport('skip', false)
})
function pickDuplicate(action: DuplicateImportAction) {
  settleDuplicateImport(action, applyDuplicateAll.value)
}
function duplicateReasonText(reason: 'content' | 'fileName' | 'title') {
  if (reason === 'content') return '文件内容完全相同'
  if (reason === 'fileName') return '文件名相同'
  return '书名相同'
}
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
  <AppModal
    v-else-if="duplicateImportPrompt"
    :title="duplicateImportPrompt.isComic ? '检测到重复漫画' : '检测到重复书籍'"
    initial-focus=".dup-replace"
    @close="settleDuplicateImport('skip', false)"
  >
    <div class="dup-body">
      <div class="dup-badge">{{ duplicateReasonText(duplicateImportPrompt.reason) }}</div>
      <div class="dup-rows">
        <div class="dup-row">
          <span class="dup-label">新导入文件</span>
          <span class="dup-val">{{ duplicateImportPrompt.fileName }}</span>
        </div>
        <div class="dup-row">
          <span class="dup-label">书库中已有</span>
          <span class="dup-val">《{{ duplicateImportPrompt.existingTitle }}》<small class="dup-sub">（{{ duplicateImportPrompt.existingFileName }}）</small></span>
        </div>
      </div>
      <p class="dup-hint">选择「覆盖替换」将更新原文件与封面，同时保留原有阅读进度、标签与置顶状态。</p>
      <label v-if="duplicateImportPrompt.hasMore" class="dup-all">
        <input v-model="applyDuplicateAll" type="checkbox" />
        <span>对本次其余重复项应用相同选择</span>
      </label>
    </div>
    <template #footer>
      <div class="confirm-actions">
        <button type="button" class="btn btn-ghost" @click="pickDuplicate('skip')">跳过</button>
        <button type="button" class="btn" @click="pickDuplicate('keep')">保留两本</button>
        <button type="button" class="btn btn-primary dup-replace" @click="pickDuplicate('replace')">覆盖替换</button>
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
.dup-body {
  padding: 14px 18px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dup-badge {
  align-self: flex-start;
  padding: 2px 9px;
  border-radius: var(--radius-pill);
  background: var(--brand-soft);
  color: var(--brand);
  font-size: var(--fs-xs);
  font-weight: var(--fw-semibold);
}
.dup-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--radius);
  background: var(--surface-1);
  border: 1px solid var(--border);
}
.dup-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-size: var(--fs-sm);
}
.dup-label {
  flex: none;
  color: var(--text-3);
  font-size: var(--fs-xs);
  min-width: 66px;
}
.dup-val {
  color: var(--text);
  overflow-wrap: anywhere;
  line-height: 1.45;
}
.dup-sub {
  color: var(--text-3);
  font-size: var(--fs-xs);
}
.dup-hint {
  margin: 0;
  font-size: var(--fs-xs);
  color: var(--text-2);
  line-height: 1.55;
}
.dup-all {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-xs);
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
}
.dup-all input {
  accent-color: var(--brand);
}
</style>
