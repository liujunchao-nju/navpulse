import { createApp } from 'vue';
import App from '../src/views/AppRoot.vue';
import '../src/styles/main.css';
import '../src/styles/layout.css';
import '../src/styles/motion.css';

if (typeof window !== 'undefined' && !Array.isArray(window.__APP_ERRORS__)) {
  window.__APP_ERRORS__ = [];
}

const app = createApp(App);

app.config.errorHandler = (err, instance, info) => {
  const msg = (err && (err.stack || err.message)) || String(err);
  try {
    if (typeof window !== 'undefined') {
      window.__APP_ERRORS__ = window.__APP_ERRORS__ || [];
      window.__APP_ERRORS__.push({ message: String(err && err.message ? err.message : err), info: String(info || ''), stack: String(msg), at: Date.now() });
    }
  } catch (e) {}
  console.error('[NavPulse UI error]', info, err);
};

window.addEventListener('unhandledrejection', (ev) => {
  try {
    window.__APP_ERRORS__ = window.__APP_ERRORS__ || [];
    const reason = ev.reason;
    // 网络分片不可达等运行时内部已处理的拒绝不重复记为 UI 崩溃，仅记录未捕获拒绝供排查
    window.__APP_ERRORS__.push({ message: String((reason && reason.message) || reason || 'unhandledrejection'), info: 'unhandledrejection', at: Date.now() });
  } catch (e) {}
});

app.mount('#app');

// 尽早注册 Service Worker（相对路径 ./sw.js 自动适配 GitHub Pages 子路径 /navpulse/ 与本地根路径），
// 保障离线外壳缓存、桌面快捷方式自动升级与 Web Push 订阅通道可用。
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  try {
    const doReg = () => navigator.serviceWorker.register('./sw.js').catch(() => {});
    if (document.readyState === 'complete') doReg();
    else window.addEventListener('load', doReg, { once: true });
    // 后台懒加载，不阻塞首屏挂载
    setTimeout(doReg, 1500);
  } catch (e) {}
}
