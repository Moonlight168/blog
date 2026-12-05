import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  server: {
    host: "127.0.0.1",
    port: 5174,
    proxy: { "/api": "http://127.0.0.1:8890" },
    // 内置语音识别在 Chrome 走 Google 服务器（国内不通），统一用 Edge 打开
    open: "msedge",
  },
});
