<script setup lang="ts">
import { NConfigProvider, NMessageProvider, zhCN, dateZhCN, type GlobalThemeOverrides } from "naive-ui";

/**
 * naive-ui 默认主色是绿色 #18a058，与应用配色（深青 + 金 + 墨）不符。
 * 主色会决定：输入光标、primary 按钮、输入框聚焦边框、下拉选中项等。
 */
const INK_TEAL = "#173f36";
const themeOverrides: GlobalThemeOverrides = {
  common: {
    primaryColor: INK_TEAL,
    primaryColorHover: "#1f5548",
    primaryColorPressed: "#0f2d27",
    primaryColorSuppl: "#1f5548",
  },
  // 光标默认取主色，这里显式写一遍，避免将来换主题时又偏色
  Input: { caretColor: INK_TEAL },
  // tooltip 默认白底，浮在稿子上看不清边界。换成主色深青 + 米白字，
  // 和聊天里那个 assistant 徽标同一套配色。里面的文字颜色见 styles.css 的 .si-tip*
  Tooltip: { color: INK_TEAL, textColor: "#f1efe7" },
};
</script>

<template>
  <n-config-provider :locale="zhCN" :date-locale="dateZhCN" :theme-overrides="themeOverrides">
    <n-message-provider>
      <div class="shell">
        <header class="topbar">
          <router-link class="brand" to="/">
            <img class="brand-mark" src="/icons/icon-192.png" width="36" height="36" alt="" />
            <span><strong>剑指Offer</strong><small>面试演练</small></span>
          </router-link>
          <nav><router-link to="/">开始面试</router-link><router-link to="/resume">我的简历</router-link><router-link to="/self-intro">自我介绍</router-link><router-link to="/history">面试历史</router-link><router-link to="/projects">我的项目</router-link><router-link to="/hourly-wage">时薪计算器</router-link><router-link to="/tips">面试技巧</router-link><router-link to="/review">复习</router-link><router-link to="/retrieval">检索预览</router-link></nav>
        </header>
        <main><router-view /></main>
      </div>
    </n-message-provider>
  </n-config-provider>
</template>
