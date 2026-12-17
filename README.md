# 后端开发笔记

![Engineering Notes · Java、AI 应用和项目实践](./assets/readme-cover.svg)

这里收录我写 Java、做 AI 应用时的笔记。除了整理原理，也记一些项目里实际遇到的问题：怎么复现、怎么定位，以及最后怎么改。

**[打开在线博客 ↗](https://codebyggbond.dpdns.org/)** · [按主题浏览](https://codebyggbond.dpdns.org/category/) · [在本地运行](#本地运行)

## 从这几篇开始

| 方向 | 笔记 | 主要内容 |
| --- | --- | --- |
| Java 后端 | [Java SPI 机制详解与实践](https://codebyggbond.dpdns.org/blogs/java/JavaSPI%E6%9C%BA%E5%88%B6%E8%AF%A6%E8%A7%A3%E4%B8%8E%E5%AE%9E%E8%B7%B5.html) | 看接口实现如何被发现和加载 |
| AI 应用 | [Java + AI 双框架开发系列导读](https://codebyggbond.dpdns.org/blogs/AI/java-ai-framework/00-%E7%B3%BB%E5%88%97%E5%AF%BC%E8%AF%BB.html) | 从应用结构入手，了解检索、工具调用和会话 |
| 问题排查 | [FastAPI + Pydantic 2：ForwardRef 未解析](https://codebyggbond.dpdns.org/blogs/bug/FastAPI_Pydantic2_%E8%B8%A9%E5%9D%91%E8%AE%B0_ForwardRef%E6%9C%AA%E8%A7%A3%E6%9E%90%E9%97%AE%E9%A2%98.html) | 从请求体声明定位模型初始化问题 |
| 部署实践 | [OpenClaw Docker Compose 部署记录](https://codebyggbond.dpdns.org/blogs/AI/%E4%BA%91%E6%9C%8D%E5%8A%A1%E5%99%A8%E9%83%A8%E7%BD%B2openclaw.html) | 记录 Ubuntu 上的构建、启动和网络排查 |

更多内容见 [博客分类](https://codebyggbond.dpdns.org/category/)：Java、JVM、并发、Spring、MySQL、Redis、微服务、前端及计算机基础。

## 本地运行

博客使用 **VuePress Theme Hope**。需要 Node.js 20.19+，推荐使用 Node.js 22 或 24。

```bash
npm install
npm run docs:dev
```

在浏览器打开 **http://localhost:8888**。Windows 也可以从仓库根目录运行 `launcher\start-blog.bat`。

## 贡献

发现错误或有补充，欢迎提 [Issue](https://github.com/Moonlight168/blog/issues) 或发起 Pull Request。推荐附上文章链接、适用版本或可复现的例子。

采用 [MIT License](./LICENSE)。
