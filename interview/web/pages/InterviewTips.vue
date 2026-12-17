<script setup lang="ts">
import { ref } from "vue";

/**
 * 纯静态内容 + 本地交互（切换框架、对照、自检勾选），不请求接口，不保存数据。
 * 页面按一条链路排：救场 → 选框架 → 开口 → 展开 → 对照 → 练习，每节结尾接下一节的动作。
 */

type FrameworkId = "conclusion" | "process" | "star" | "tradeoff";

interface Framework {
  id: FrameworkId;
  name: string;
  fit: string;
  what: string;
  template: string;
  example: string;
  pitfall: string;
}

const FRAMEWORKS: Framework[] = [
  {
    id: "tradeoff",
    name: "问题-方案-取舍",
    fit: "设计题、踩坑题、「你会怎么做」",
    what: "先说矛盾，再给方案，最后讲代价和兜底。",
    template: "核心矛盾是【冲突点】。我的方案是【做法】，因为它解决了【X】。代价是【取舍】，所以用【兜底】补上。",
    example:
      "缓存和一致性是矛盾的两头。我选先更新数据库再删缓存，因为实现简单、出错概率低；代价是可能短暂脏读，所以给缓存加过期时间兜底。",
    pitfall: "只讲方案不讲代价，一定会被追问。",
  },
  {
    id: "process",
    name: "按步骤讲",
    fit: "问「它怎么实现、分哪几步」的通用实现或流程题",
    what: "讲机制本身：第一句给整体链路，再依次说每步和关键控制点，全程说「它」。",
    template: "整体分【N】步：第一，【做什么】；第二，【做什么】。关键是【控制点】，最后【结果或兜底】。",
    example:
      "先导出这批数据的快照，再按主键分批更新，每批 500 行提交一次；关键是每批记下处理到哪，失败只重跑这一批；最后比对行数和抽样字段，确认没有漏改。",
    pitfall: "别把顺序讲成流水账，要说清中间那个控制点为什么放在这。",
  },
  {
    id: "star",
    name: "讲经历（STAR）",
    fit: "问「你做过什么、你负责哪块、结果如何」的经历题",
    what: "讲你做过的一件事：第一句交代场景和你的角色，再说你的判断与动作，最后落到结果，全程说「我」。",
    template: "S 背景【一句话】→ T 任务【你负责哪块、约束】→ A 动作【为什么选这个实现、排除了什么】→ R 结果【可验证的变化】。",
    example:
      "S 客户资料导入靠人工整理 Excel，单次 20 分钟。T 我负责做成批量任务。A 没直接加线程池——失败重跑会重复写库，所以按批写、每批记 offset，失败行单独回滚，重试只补失败批。R 单次降到 2 分钟，出错能定位到具体行。",
    pitfall: "别只报指标，要说清为什么选这个实现、排除了什么。",
  },
  {
    id: "conclusion",
    name: "结论先行",
    fit: "选型、优缺点、「你怎么理解 X」",
    what: "先给判断，再列两条依据，最后落到做法。",
    template: "我的看法是【结论】。原因有两点：第一【依据】，第二【依据】。所以在这个场景我会选【做法】。",
    example:
      "我会选 Redis 做缓存。一是这块读多写少，命中率能到 90% 以上；二是团队已有现成集群，接入成本低。所以先上 Redis，热点数据再考虑本地缓存。",
    pitfall: "别从「这个问题要分情况看」开场。",
  },
];

interface Sample {
  label: string;
  tone: "bad" | "good";
  text: string;
  notes: string[];
}

const SAMPLES: Sample[] = [
  {
    label: "卡顿版",
    tone: "bad",
    text:
      "嗯……这个，然后就是要考虑一下，因为历史数据可能有问题，然后我们就……加个字段吧，然后那个接口那边也要改一下，就是看情况，然后可能要测一下。",
    notes: ["40 秒没给结论", "「然后」出现 5 次", "「看情况」等于没答"],
  },
  {
    label: "流畅版",
    tone: "good",
    text:
      "我的做法是先看调用方，再加字段，用默认值兜底。第一，历史数据不刷：新增列允许为空并给默认值，读取为空时走原来的默认逻辑，历史数据算出来的结果不变。第二，接口只做增量：返回体加字段，写入设为非必填，老调用方不传也不报错。所以取舍是，先保证存量稳定，业务确实要补录时再单独评估刷数据。",
    notes: ["第一句是结论", "两条依据分别回应「历史数据」和「老接口」", "最后一句收口"],
  },
];

interface Step {
  title: string;
  detail: string;
}

/** 第二节：定结构前先做的两件事 */
const FRAMING_STEPS: Step[] = [
  {
    title: "先听题型",
    detail: "「怎么设计」方案题，「做过什么」经历题，「优缺点 / 为什么」判断题。",
  },
  {
    title: "抓 2 个关键词",
    detail: "数据量、并发、历史兼容这类限定词，答案必须正面回应。",
  },
];

/** 第三节：结构定好后，怎么把第一句说出口 */
const OPENING_STEPS: Step[] = [
  {
    title: "先说第一句",
    detail: "结论或确认：「您问的是 X 这种情况怎么处理，对吗？」",
  },
  {
    title: "边想边说",
    detail: "用「第一……第二……」占住下一句的位置。",
  },
];

interface TopicSignal {
  type: string;
  signal: string;
  framework: string;
}

const TOPIC_SIGNALS: TopicSignal[] = [
  { type: "方案 / 设计", signal: "怎么设计、如何实现、你会怎么做", framework: "问题-方案-取舍" },
  { type: "通用实现 / 流程", signal: "它怎么实现、分哪几步、怎么保证", framework: "按步骤讲" },
  { type: "项目 / 经历", signal: "你在项目里怎么做的、你负责什么、结果如何", framework: "讲经历（STAR）" },
  { type: "判断 / 原理", signal: "优缺点、选哪个、为什么", framework: "结论先行" },
];

interface FillerWord {
  from: string;
  to: string;
}

const FILLER_WORDS: FillerWord[] = [
  { from: "嗯、啊、这个", to: "停 1 秒" },
  { from: "然后、就是", to: "换句话说 / 具体来说" },
  { from: "怎么说呢", to: "我分两点说" },
  { from: "反正、差不多", to: "精确到数字或边界" },
];

interface PracticeStep {
  title: string;
  detail: string;
}

const PRACTICE_STEPS: PracticeStep[] = [
  { title: "第 1 遍：直接开口", detail: "不看稿、不查资料，录音找卡点。" },
  { title: "第 2 遍：只写 3 个关键词", detail: "写结论和两条依据，只看关键词再答一遍。" },
  { title: "第 3 遍：回听补卡点", detail: "标出 3 个卡住的地方，重答这 3 处。" },
];

const CHECK_ITEMS: string[] = [
  "第一句是结论，不是背景",
  "有 2~3 个能数出来的点",
  "每个点都有原因或例子",
  "口头禅不超过 5 次",
  "结尾回到问题",
];

const activeFramework = ref<FrameworkId>("tradeoff");
const activeSample = ref<"bad" | "good">("good");
const checkedItems = ref<string[]>([]);

const frameworkOf = (id: FrameworkId): Framework =>
  FRAMEWORKS.find((item) => item.id === id) ?? FRAMEWORKS[0];

const sampleOf = (tone: "bad" | "good"): Sample =>
  SAMPLES.find((item) => item.tone === tone) ?? SAMPLES[0];

function toggleCheck(item: string) {
  checkedItems.value = checkedItems.value.includes(item)
    ? checkedItems.value.filter((current) => current !== item)
    : [...checkedItems.value, item];
}

/** 页面在 .page 容器里滚动，锚点跳转用 scrollIntoView 才稳 */
function jumpTo(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

const JUMP_ITEMS = [
  { id: "tips-project", label: "项目题" },
  { id: "tips-aid", label: "现场救场" },
  { id: "tips-framework", label: "选框架" },
  { id: "tips-thinking", label: "开口" },
  { id: "tips-speaking", label: "展开" },
  { id: "tips-sample", label: "对照" },
  { id: "tips-practice", label: "练习" },
];
</script>

<template>
  <section class="page tips-page">
    <div class="page-title">
      <div>
        <div class="eyebrow">ANSWER PLAYBOOK</div>
        <h1>面试技巧</h1>
        <p class="muted">一题从卡住到答顺，六步依次走：救场 → 选框架 → 开口 → 展开 → 对照 → 练习。</p>
      </div>
    </div>

    <nav class="tips-jump">
      <button v-for="item in JUMP_ITEMS" :key="item.id" type="button" @click="jumpTo(item.id)">
        {{ item.label }}
      </button>
    </nav>

    <section id="tips-project" class="tips-section">
      <h2>把项目说到可核实的细节</h2>
      <p class="tips-lead">挑一个亲手做过的模块。先说明它给谁用，再讲自己负责的一段流程。</p>
      <article class="tips-card">
        <h3>用三道问题练一轮</h3>
        <ol class="tips-list">
          <li>这个模块解决了什么问题？用一句话交代使用对象和场景。</li>
          <li>你实际用过哪张表？说出一两个关键字段以及它们何时读写。</li>
          <li>你怎么验证功能正确？举一个跑过的测试、联调或排错例子。</li>
        </ol>
        <p class="tips-quote">记不起字段名时，可以说明字段的业务含义。设计由别人完成时，说清你实际使用和修改的范围。</p>
      </article>
    </section>

    <section id="tips-aid" class="tips-section">
      <h2>一、卡住：先救场</h2>
      <p class="tips-lead">先做一件，把空白填上。</p>
      <div class="tips-grid">
        <article class="tips-card">
          <span class="tips-step-no">01</span>
          <h3>复述问题</h3>
          <p>用自己的话重复一遍，争取 3 秒思考时间。</p>
          <p class="tips-quote">「您是想问 X 在这种情况下怎么处理，对吗？」</p>
        </article>
        <article class="tips-card">
          <span class="tips-step-no">02</span>
          <h3>先抛结论</h3>
          <p>第一句给判断，别从背景讲起。结论怎么展开，看第二节。</p>
          <p class="tips-quote">「我的结论是 A，理由有两点。」</p>
        </article>
        <article class="tips-card">
          <span class="tips-step-no">03</span>
          <h3>降级，不沉默</h3>
          <p>按三档退：完整答 → 部分答 → 经验迁移。</p>
          <p class="tips-quote">「这块我没在生产环境落地过，按我的理解是……，偏了您纠正我。」</p>
        </article>
      </div>
    </section>

    <section id="tips-framework" class="tips-section">
      <h2>二、选框架：先听题型</h2>
      <p class="tips-lead">题型决定框架，别临场发明。</p>
      <ol class="tips-steps">
        <li v-for="(step, index) in FRAMING_STEPS" :key="step.title">
          <span class="tips-step-no">{{ String(index + 1).padStart(2, "0") }}</span>
          <div>
            <strong>{{ step.title }}</strong>
            <p>{{ step.detail }}</p>
          </div>
        </li>
      </ol>

      <table class="tips-table">
        <thead>
          <tr>
            <th>题型</th>
            <th>信号词</th>
            <th>框架</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in TOPIC_SIGNALS" :key="row.type">
            <td>{{ row.type }}</td>
            <td>{{ row.signal }}</td>
            <td class="tips-table-key">{{ row.framework }}</td>
          </tr>
        </tbody>
      </table>

      <div class="real-tabs">
        <button
          v-for="framework in FRAMEWORKS"
          :key="framework.id"
          type="button"
          class="real-tab"
          :class="{ active: activeFramework === framework.id }"
          @click="activeFramework = framework.id"
        >
          {{ framework.name }}
        </button>
      </div>
      <p class="tips-quote">问「它怎么做」用按步骤讲，讲的是机制；问「你怎么做」用讲经历，讲的是你的判断和结果。两套别混着用。</p>
      <article class="tips-frame-body">
        <p class="tips-fit">适用：{{ frameworkOf(activeFramework).fit }}</p>
        <p class="tips-label">是什么</p>
        <p class="tips-what">{{ frameworkOf(activeFramework).what }}</p>
        <p class="tips-label">填空模板</p>
        <p class="tips-template">{{ frameworkOf(activeFramework).template }}</p>
        <p class="tips-label">示例</p>
        <p class="tips-example">{{ frameworkOf(activeFramework).example }}</p>
        <p class="tips-pitfall"><strong>别踩：</strong>{{ frameworkOf(activeFramework).pitfall }}</p>
      </article>
    </section>

    <section id="tips-thinking" class="tips-section">
      <h2>三、开口：3 秒内出声</h2>
      <p class="tips-lead">骨架有了，第一句照着模板起头。</p>
      <ol class="tips-steps">
        <li v-for="(step, index) in OPENING_STEPS" :key="step.title">
          <span class="tips-step-no">{{ String(index + 1).padStart(2, "0") }}</span>
          <div>
            <strong>{{ step.title }}</strong>
            <p>{{ step.detail }}</p>
          </div>
        </li>
      </ol>
    </section>

    <section id="tips-speaking" class="tips-section">
      <h2>四、展开：句子短、有路标</h2>
      <p class="tips-lead">第二句开始，按下面的节奏把点铺开。</p>
      <div class="tips-grid tips-grid-2">
        <article class="tips-card">
          <h3>句子要短</h3>
          <ul class="tips-list">
            <li>一句话一个意思，超过 25 字断句。</li>
            <li>结论句单独说。</li>
            <li>关键结论前停半秒。</li>
          </ul>
        </article>
        <article class="tips-card">
          <h3>给听众路标</h3>
          <ul class="tips-list">
            <li>「第一……第二……」报出还剩几点。</li>
            <li>「举个例子」必须跟具体场景。</li>
            <li>「回到你的问题」把自己拉回来。</li>
          </ul>
        </article>
      </div>

      <table class="tips-table">
        <thead>
          <tr>
            <th>平时会说</th>
            <th>换成</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="word in FILLER_WORDS" :key="word.from">
            <td class="tips-table-bad">{{ word.from }}</td>
            <td class="tips-table-key">{{ word.to }}</td>
          </tr>
        </tbody>
      </table>

      <article class="tips-card">
        <h3>被打断 / 被追问</h3>
        <p>先接住关注点，再补内容，别从头重讲。</p>
        <p class="tips-quote">「您关注的是 X 这点，我补充一句……」</p>
      </article>
    </section>

    <section id="tips-sample" class="tips-section">
      <h2>五、对照：同一题两种说法</h2>
      <p class="tips-lead">
        题目：接口要新增字段，怎么保证不影响历史数据和老调用方？两种说法都用「结论先行」，切换看差别。
      </p>
      <div class="real-tabs">
        <button
          v-for="sample in SAMPLES"
          :key="sample.tone"
          type="button"
          class="real-tab"
          :class="{ active: activeSample === sample.tone }"
          @click="activeSample = sample.tone"
        >
          {{ sample.label }}
        </button>
      </div>
      <article class="tips-compare-card" :class="sampleOf(activeSample).tone">
        <p class="tips-compare-text">{{ sampleOf(activeSample).text }}</p>
        <ul class="tips-list">
          <li v-for="note in sampleOf(activeSample).notes" :key="note">{{ note }}</li>
        </ul>
      </article>
    </section>

    <section id="tips-practice" class="tips-section">
      <h2>六、练习：一题三遍</h2>
      <p class="tips-lead">用第四节的节奏重答，回听时按清单找卡点。</p>
      <ol class="tips-steps">
        <li v-for="(step, index) in PRACTICE_STEPS" :key="step.title">
          <span class="tips-step-no">{{ String(index + 1).padStart(2, "0") }}</span>
          <div>
            <strong>{{ step.title }}</strong>
            <p>{{ step.detail }}</p>
          </div>
        </li>
      </ol>

      <div class="tips-checklist">
        <p class="tips-label">答完自检</p>
        <label v-for="item in CHECK_ITEMS" :key="item" class="tips-check-item">
          <input type="checkbox" :checked="checkedItems.includes(item)" @change="toggleCheck(item)" />
          <span>{{ item }}</span>
        </label>
      </div>

      <div class="tips-cta">
        <router-link class="tips-cta-link" to="/">去面一场</router-link>
        <router-link class="tips-cta-link" to="/history">回看我的回答</router-link>
      </div>
    </section>
  </section>
</template>
