// src/main.ts
import { createApp } from 'vue';
import App from './App.vue';
// 全局样式统一收敛在 App.vue 非 scoped <style>（主题变量/移动端基底层），无独立全局 css 文件

const app = createApp(App);

// ✅ 添加错误处理，方便调试
app.config.errorHandler = (err, instance, info) => {
  console.error('Vue error:', err, info);
};

// ✅ 确保挂载点存在
const el = document.getElementById('app');
if (!el) {
  console.error('❌ #app element not found!');
} else {
  app.mount('#app');
}