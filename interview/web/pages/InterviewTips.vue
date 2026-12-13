<script setup lang="ts">
import { ref } from "vue";

/**
 * 面试技巧页是纯静态内容 + 少量本地交互（切换框架、对照、自检勾选），
 * 不请求接口，也不保存任何数据。
 */

type FrameworkId = "conclusion" | "star" | "tradeoff";

interface Framework {
  id: FrameworkId;
  name: string;
  fit: string;
  template: string;
  example: string;
  pitfall: string;
}

const FRAMEWORKS: Framework[] = [
  {
    id: "conclusion",
    name: "结论先行",
    fit: "技术选型、优缺点、「你怎么理解 X」",
    template: "我的看法是【结论】。原因有两点：第一【依据】，第二【依据】。所以在这个场景我会选【做法】。",
    example:
      "我会选 Redis 做缓存。一是这块读多写少，命中率能到 90% 以上；二是团队已有现成集群，接入成本低。所以先上 Redis，热点数据再考虑本地缓存。",
    pitfall: "别从「这个问题要分情况看」开场，听众等不到你的判断，容易以为你没想清楚。",
  },
  {
    id: "star",
    name: "STAR 讲经历",
    fit: "项目经历、行为面、「你遇到过什么困难」",
    template: "背景【一句话】→ 我的任务【负责哪块、约束是什么】→ 我做的动作【为什么这么做】→ 结果【数字】+ 一句反思。",
    example:
      "S 后台导入客户资料一直靠人工整理 Excel。T 你负责把导入做成批量任务。A 数据量大就分批写库、失败行单独回滚。R 单次导入从 20 分钟降到 2 分钟。",
    pitfall: "背景讲太久、结果没有数字。背景压到 20% 以内，结果必须有量化或明确变化。",
  },
  {
    id: "tradeoff",
    name: "问题-方案-取舍",
    fit: "设计题、踩坑题、「如果让你做你会怎么做」",
    template: "核心矛盾是【冲突点】。我的方案是【做法】，因为它解决了【X】。代价是【取舍】，所以用【兜底】补上。",
    example:
      "缓存和一致性是矛盾的两头。我选先更新数据库再删缓存，因为实现简单、出错概率低；代价是可能短暂脏读，所以给缓存加过期时间兜底。",
    pitfall: "只讲方案不讲代价。面试官更想听你知不知道这个方案的缺点，别把方案说成完美。",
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
    notes: ["40 秒里没有一句结论", "「然后」出现 5 次，听众抓不到重点", "最后一句「看情况」等于没回答"],
  },
  {
    label: "流畅版",
    tone: "good",
    text:
      "我的做法是先看调用方，再加字段，用默认值兜底。第一，历史数据不刷：新增列允许为空并给默认值，读取为空时走原来的默认逻辑，历史数据算出来的结果不变。第二，接口只做增量：返回体加字段，写入设为非必填，老调用方不传也不报错。所以取舍是，先保证存量稳定，业务确实要补录时再单独评估刷数据。",
    notes: ["第一句就是结论，听众立刻知道你的思路", "两条依据分别回应了「历史数据」和「老接口」", "最后一句收口，把取舍讲清楚"],
  },
];

interface Step {
  title: string;
  detail: string;
}

const THINKING_STEPS: Step[] = [
  {
    title: "先听题型",
    detail: "「怎么设计」是方案题，「为什么」是原理题，「遇到过吗」是经历题，「有什么优缺点」是对比题。题型决定框架，别听完整句才开始想。",
  },
  {
    title: "抓 2 个关键词",
    detail: "题目里一定有 1~2 个限定词，比如数据量、并发、历史兼容。答案必须正面回应它们，否则答得再顺也是偏题。",
  },
  {
    title: "30 秒内定结构",
    detail: "方案题用「问题-方案-取舍」，经历题用 STAR，判断类用「结论先行」。结构定了，剩下只是往里填内容。",
  },
  {
    title: "先说第一句",
    detail: "第一句要么是结论，要么是确认：「您问的是 X 这种情况下怎么处理，对吗？」开口之后，紧张感会明显下降。",
  },
  {
    title: "边想边说",
    detail: "用「第一……第二……」把下一句的位置先占住。说「第二点」的时候，脑子正好在想第二点是什么。",
  },
];

interface TopicSignal {
  type: string;
  signal: string;
  framework: string;
}

const TOPIC_SIGNALS: TopicSignal[] = [
  { type: "方案 / 设计", signal: "怎么设计、如何实现、你会怎么做", framework: "问题-方案-取舍" },
  { type: "经历 / 行为", signal: "你做过、遇到过、怎么解决的", framework: "STAR" },
  { type: "判断 / 对比", signal: "优缺点、选哪个、你怎么理解", framework: "结论先行" },
  { type: "原理", signal: "为什么、底层是怎么实现的", framework: "结论 → 机制 → 边界" },
];

interface FillerWord {
  from: string;
  to: string;
  effect: string;
}

const FILLER_WORDS: FillerWord[] = [
  { from: "嗯、啊、这个", to: "停 1 秒，不说话", effect: "停顿听起来是思考，口头禅听起来是心虚" },
  { from: "然后、就是", to: "换句话说 / 具体来说", effect: "同样的衔接作用，但显得有条理" },
  { from: "怎么说呢", to: "我分两点说", effect: "把「想不出词」转成「正在组织结构」" },
  { from: "反正、差不多", to: "精确到数字或边界", effect: "含糊词是面试官追问的信号弹" },
];

interface PracticeStep {
  title: string;
  detail: string;
}

const PRACTICE_STEPS: PracticeStep[] = [
  { title: "第 1 遍：直接开口", detail: "不看稿、不查资料，录音。这一遍只用来找卡点，答得烂没关系。" },
  { title: "第 2 遍：只写 3 个关键词", detail: "写下结论和两条依据，然后只看关键词再答一遍。练的是结构，不是背诵。" },
  { title: "第 3 遍：回听补卡点", detail: "只听录音，标出 3 个卡住的地方，针对这 3 处重新组织语言再说一遍。" },
];

const CHECK_ITEMS: string[] = [
  "第一句话是不是结论，而不是背景？",
  "有没有 2~3 个能被数出来的点？",
  "每个点后面有没有例子或数字？",
  "口头禅（然后 / 就是 / 嗯）有没有超过 5 次？",
  "最后有没有回到问题本身，而不是越说越远？",
];

const activeFramework = ref<FrameworkId>("conclusion");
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
  { id: "tips-aid", label: "卡住时怎么办" },
  { id: "tips-framework", label: "答题框架" },
  { id: "tips-thinking", label: "临场拆题" },
  { id: "tips-speaking", label: "表达节奏" },
  { id: "tips-sample", label: "实战对比" },
  { id: "tips-practice", label: "练习方法" },
];
</script>

<template>
  <section class="page tips-page">
    <div class="page-title">
      <div>
        <div class="eyebrow">ANSWER PLAYBOOK</div>
        <h1>面试技巧</h1>
        <p class="muted">
          回答卡住，多数时候不是不会，而是没有结构。这一页按「卡住时怎么救 → 用什么框架 → 怎么边想边说 → 怎么练」排，
          每条都能直接套。
        </p>
      </div>
    </div>

    <nav class="tips-jump">
      <button v-for="item in JUMP_ITEMS" :key="item.id" type="button" @click="jumpTo(item.id)">
        {{ item.label }}
      </button>
    </nav>

    <section id="tips-aid" class="tips-section">
      <h2>一、卡住的那 10 秒，先做这三件事</h2>
      <p class="tips-lead">目标是让「想」的时间看起来像「在组织答案」，而不是空白。</p>
      <div class="tips-grid">
        <article class="tips-card">
          <span class="tips-step-no">01</span>
          <h3>复述问题</h3>
          <p>用自己的话把问题重复一遍，确认理解。这几秒就是你合法的思考时间。</p>
          <p class="tips-quote">「您是想问 X 在这种情况下怎么处理，对吗？」</p>
          <p class="tips-why">好处：既不显得卡住，又避免了答错方向。</p>
        </article>
        <article class="tips-card">
          <span class="tips-step-no">02</span>
          <h3>先抛结论</h3>
          <p>第一句话给判断，不要从背景讲起。有了骨架，后面说得慢也像在展开。</p>
          <p class="tips-quote">「我的结论是 A，理由有两点。」</p>
          <p class="tips-why">好处：听众先拿到答案，容忍你中间的停顿。</p>
        </article>
        <article class="tips-card">
          <span class="tips-step-no">03</span>
          <h3>降级，不沉默</h3>
          <p>答不上来时按三档退：完整答 → 部分答 → 经验迁移。哪怕只做过一半，也先说出来。</p>
          <p class="tips-quote">「这块我没在生产环境落地过，但我做过 A，思路是……」</p>
          <p class="tips-why">唯一不能做的是编造经历，追问细节时会立刻露馅。</p>
        </article>
      </div>
    </section>

    <section id="tips-framework" class="tips-section">
      <h2>二、三个能直接套的框架</h2>
      <p class="tips-lead">不需要记很多，三个框架覆盖了绝大多数技术面和项目面。</p>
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
      <article class="tips-frame-body">
        <p class="tips-fit">适用：{{ frameworkOf(activeFramework).fit }}</p>
        <p class="tips-label">填空模板</p>
        <p class="tips-template">{{ frameworkOf(activeFramework).template }}</p>
        <p class="tips-label">示例</p>
        <p class="tips-example">{{ frameworkOf(activeFramework).example }}</p>
        <p class="tips-pitfall">
          <strong>常见问题：</strong>{{ frameworkOf(activeFramework).pitfall }}
        </p>
      </article>
    </section>

    <section id="tips-thinking" class="tips-section">
      <h2>三、听到题到开口，中间只做五步</h2>
      <p class="tips-lead">这套流程练熟后，从听完问题到说出第一句话控制在 3 秒内。</p>
      <ol class="tips-steps">
        <li v-for="(step, index) in THINKING_STEPS" :key="step.title">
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
            <th>题目里的信号词</th>
            <th>用哪个框架</th>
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
    </section>

    <section id="tips-speaking" class="tips-section">
      <h2>四、让表达听起来不磕巴</h2>
      <p class="tips-lead">流畅不等于语速快，而是句子短、路标清楚、卡顿时有替代动作。</p>
      <div class="tips-grid tips-grid-2">
        <article class="tips-card">
          <h3>句子要短</h3>
          <ul class="tips-list">
            <li>一句话只说一个意思，超过 25 个字就断句。</li>
            <li>结论句单独说，不要塞进从句里。</li>
            <li>关键结论前停半秒，比加快语速更有分量。</li>
          </ul>
        </article>
        <article class="tips-card">
          <h3>给听众路标</h3>
          <ul class="tips-list">
            <li>「第一……第二……」让听众知道你还剩几点。</li>
            <li>「举个例子」后面必须跟具体场景，别停在抽象描述。</li>
            <li>「回到你的问题」用来把自己从跑偏里拉回来。</li>
          </ul>
        </article>
      </div>

      <table class="tips-table">
        <thead>
          <tr>
            <th>平时会说</th>
            <th>换成</th>
            <th>为什么</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="word in FILLER_WORDS" :key="word.from">
            <td class="tips-table-bad">{{ word.from }}</td>
            <td class="tips-table-key">{{ word.to }}</td>
            <td>{{ word.effect }}</td>
          </tr>
        </tbody>
      </table>

      <div class="tips-grid tips-grid-2">
        <article class="tips-card">
          <h3>被追问 / 被打断</h3>
          <p>先接住对方的关注点，再补自己的内容，不要从头重讲。</p>
          <p class="tips-quote">「您关注的是 X 这点，我补充一句……」</p>
        </article>
        <article class="tips-card">
          <h3>确实不确定</h3>
          <p>把不确定说清楚，比含糊带过更可信；同时给出你的推断依据。</p>
          <p class="tips-quote">「这块我没把握，按我的理解是……，如果理解偏了您纠正我。」</p>
        </article>
      </div>
    </section>

    <section id="tips-sample" class="tips-section">
      <h2>五、同一道题，两种说法</h2>
      <p class="tips-lead">题目：接口要新增字段，你怎么保证不影响历史数据和老调用方？</p>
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
      <h2>六、每天 10 分钟，一题练三遍</h2>
      <p class="tips-lead">换新题不如把一道题练到顺。用面试历史里的高频题就行。</p>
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
        <p class="tips-label">答完立刻自检（勾掉你已经做到的）</p>
        <label v-for="item in CHECK_ITEMS" :key="item" class="tips-check-item">
          <input type="checkbox" :checked="checkedItems.includes(item)" @change="toggleCheck(item)" />
          <span>{{ item }}</span>
        </label>
      </div>

      <div class="tips-cta">
        <router-link class="tips-cta-link" to="/">现在去面一场</router-link>
        <router-link class="tips-cta-link" to="/history">回看我的回答</router-link>
      </div>
    </section>
  </section>
</template>
