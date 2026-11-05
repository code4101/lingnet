<script setup lang="ts">
/** 设置项旁的问号：鼠标悬停显示这一项是什么意思（手机上点一下）。text 里换行照原样分段。 */
defineProps<{ text: string }>()
</script>

<template>
  <el-popover trigger="hover" :show-after="150" placement="bottom-start" :width="320" popper-class="help-mark-pop">
    <template #reference>
      <button type="button" class="help-mark" aria-label="说明">?</button>
    </template>
    <div class="help-text">{{ text }}</div>
  </el-popover>
</template>

<style scoped>
.help-mark { flex: none; width: 16px; height: 16px; margin-left: 2px; padding: 0; border: 1px solid #c0c4cc; border-radius: 50%; background: none; color: #909399; font-size: 11px; line-height: 14px; cursor: pointer; }
.help-mark:hover { border-color: #409eff; color: #409eff; }
.help-text { white-space: pre-line; color: #606266; font-size: 13px; line-height: 1.6; }
</style>
