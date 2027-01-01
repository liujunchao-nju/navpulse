import { createApp } from 'vue';
import App from '../src/views/AppRoot.vue';
import '../src/styles/main.css';
import '../src/styles/layout.css';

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
