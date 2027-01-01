<script setup>
import { computed } from 'vue';

const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
const platform = computed(() => {
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'desktop';
});
const isStandalone = typeof window !== 'undefined' && ((window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true);
</script>

<template>
  <div class="install-guide">
    <div v-if="isStandalone" class="install-done">
      ✓ 当前已经在桌面独立 App 窗口中运行，每次从这里打开即可稳定记账。
    </div>

    <ol v-if="platform === 'ios'" class="steps-list">
      <li><strong>用 Safari 打开本网址</strong>：如果正在微信里看，点右上角「···」→「在 Safari 打开」。</li>
      <li>点 Safari 底部工具栏的<strong>「分享」图标</strong>（方框带向上箭头）。</li>
      <li>下滑找到并点击<strong>「添加到主屏幕」</strong>，再点右上角「添加」。</li>
      <li>以后<strong>固定从桌面图标</strong>「份额观测」进入使用。</li>
    </ol>
    <div v-if="platform === 'ios'" class="notice-note warn-soft-note">
      重要提醒：iOS 的「桌面 App 窗口」与 Safari 浏览器的本地存储空间相互独立。请务必固定从同一个入口记账；换入口前请用「备份口令」迁移账本。
    </div>

    <ol v-else-if="platform === 'android'" class="steps-list">
      <li>推荐使用 <strong>Chrome 浏览器</strong>打开本网站。</li>
      <li>点右上角<strong>「⋮」菜单</strong> → 选择<strong>「添加到主屏幕」</strong>或<strong>「安装应用」</strong>。</li>
      <li>确认名称「份额观测台」后点添加，桌面会出现图标。</li>
      <li>以后从桌面图标打开，界面更清爽、加载更快。</li>
    </ol>

    <ol v-else class="steps-list">
      <li>使用 <strong>Chrome / Edge 浏览器</strong>打开本网站。</li>
      <li>点地址栏右侧的<strong>「安装」小图标</strong>（小屏幕带向下箭头），或右上角菜单 →「投放、保存和分享」→「安装页面为应用」。</li>
      <li>安装后会像桌面软件一样在独立窗口打开，也可以固定到任务栏。</li>
    </ol>

    <p class="muted small" style="margin-top:10px">
      应用装到桌面后，网站功能更新会在下次空闲时自动生效；你的持仓始终保存在本机与加密同步中，不会因页面刷新丢失。
    </p>
  </div>
</template>

<style scoped>
.install-done { padding: 10px 12px; border-radius: 10px; background: var(--ok-soft); color: var(--ok-text); font-size: 13px; margin-bottom: 12px; }
.steps-list { margin: 0; padding-left: 20px; display: grid; gap: 8px; line-height: 1.65; font-size: 13.5px; color: var(--text); }
.warn-soft-note { margin-top: 12px; padding: 10px 12px; border-radius: 10px; background: var(--warn-soft); color: var(--warn); font-size: 12.5px; line-height: 1.6; }
</style>
