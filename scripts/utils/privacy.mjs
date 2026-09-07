/**
 * 隐私脱敏：年龄信息
 *
 * 博客/推文里会带作者本人和家人的年龄（"21 岁间隔年骑行""11 岁弟弟""刚满 18 岁的小姑娘"），
 * 这些不该进入任何喂给 AI 的派生数据（摘要、聊天指南、作者上下文、画像）。规则：
 *   - 年龄表达（N 岁 / N 周岁 / 刚满 N 岁 / N 岁的）出现在亲属称谓附近（16 字内）时删掉；
 *   - 出现在作者自指词附近（作者/博主/我/自己/间隔年/骑行西藏 等，8 字内、不跨标点）时删掉；
 *   - 第三方的年龄（"28 岁的郭宇退休""25 岁辞官的莫扎特""32 岁埃塞俄比亚选手"）与规则性年龄（"需满 16 周岁"）不动；
 *   - 画像报告（data/reports）里写的都是作者本人，所以对报告用 redactAllAges 一刀切。
 *   - 只处理字符串，不改结构；可对任意 JSON 对象深度遍历。
 */

const KIN_TERMS =
  "老婆|妻子|太太|媳妇|老公|丈夫|女儿|儿子|孩子|小孩|小朋友|娃|宝宝|弟弟|妹妹|哥哥|姐姐|表弟|表妹|表哥|表姐|堂弟|堂妹|堂哥|堂姐|亲戚|侄子|侄女|外甥|外甥女|父母|爸爸|妈妈|爸|妈|母亲|父亲|爷爷|奶奶|外公|外婆|岳父|岳母|公公|婆婆|家人|家里人|老家|老人";

// 前面是"需满/年满/未满/以上/以下"这类规则性年龄（"需满 16 周岁实名"）不算家人年龄
const AGE_TOKEN = "(?<!需满|年满|未满|不满|超过|以上|以下|满)(?:刚满|快|才|已经|不到|将近)?\\s*\\d{1,3}\\s*(?:周)?岁(?!以上|以下)(?:的|多|半|了)?";

// 亲属词在前：老婆妹妹，刚满 18 岁的小姑娘 / 弟弟 11 岁
const KIN_THEN_AGE = new RegExp(
  `((?:${KIN_TERMS})[^。！？\\n]{0,16}?[，,、\\s]*)${AGE_TOKEN}`,
  "gu",
);
// 年龄在前：11岁弟弟 / 14 岁的表弟 / 18 岁的亲戚
const AGE_THEN_KIN = new RegExp(
  `${AGE_TOKEN}([^。！？，,、\\n]{0,6}?(?:${KIN_TERMS}))`,
  "gu",
);

// 作者自指：这些词附近的年龄是作者本人的（博客是他写的，"作者/我/自己"就是他）
const SELF_TERMS =
  "作者|博主|本人|我|自己|年轻人|少年|青年|小伙|间隔年|实习|求职|骑行|川藏|西藏|拉萨|剃光头|遗愿清单|在路上";
// "在 21 岁时" 这种连"在"一起删，避免留下"作者在重新审视"
const SELF_THEN_AGE = new RegExp(
  `((?:${SELF_TERMS})[^。！？，,\\n]{0,8}?[、\\s]*)(?:在)?${AGE_TOKEN}(?:时)?`,
  "gu",
);
const AGE_THEN_SELF = new RegExp(
  `(?:在)?${AGE_TOKEN}(?:时)?([^。！？，,\\n]{0,8}?(?:${SELF_TERMS}))`,
  "gu",
);
// 少数没有标记词但明确是作者本人的表述
const PHRASE_OVERRIDES = [[/\d{1,3}\s*岁丧礼/gu, "童年丧礼"]];

function tidy(out) {
  return out
    .replace(/^\s+/, "")
    .replace(/([，,])\s*[，,]/g, "$1")
    .replace(/的的/g, "的")
    .replace(/年时/g, "年")
    .replace(/、以及/g, "以及")
    .replace(/[（(]\s*[)）]/g, "")
    .replace(/(他|她)，(自|独|骑|开始|在|从)/g, "$1$2");
}

export function redactFamilyAges(text) {
  if (typeof text !== "string" || !text) return text;
  if (!/岁/u.test(text)) return text;
  let out = text.replace(AGE_THEN_KIN, "$1");
  out = out.replace(KIN_THEN_AGE, "$1");
  out = out.replace(AGE_THEN_SELF, "$1");
  out = out.replace(SELF_THEN_AGE, "$1");
  for (const [pattern, replacement] of PHRASE_OVERRIDES) out = out.replace(pattern, replacement);
  return tidy(out);
}

/** 画像报告专用：报告里的每个年龄都是作者或其家人的，一律删掉 */
export function redactAllAges(text) {
  if (typeof text !== "string" || !/岁/u.test(text)) return text;
  return tidy(
    text.replace(
      /(?:在|到|刚满|快|才|已经|不到|将近)?\s*\d{1,3}\s*(?:周)?岁(?:的|时|多|半|了)?\s*/gu,
      "",
    ),
  );
}

/** 深度遍历对象，对所有字符串做家庭成员年龄脱敏；返回 { value, changed } */
export function redactFamilyAgesDeep(value, stats = { changed: 0 }) {
  if (typeof value === "string") {
    const next = redactFamilyAges(value);
    if (next !== value) stats.changed += 1;
    return next;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactFamilyAgesDeep(item, stats));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactFamilyAgesDeep(v, stats);
    }
    return out;
  }
  return value;
}

/** 检测：文本里是否仍残留作者/亲属年龄（用于验收 / 门禁） */
export function hasFamilyAge(text) {
  if (typeof text !== "string" || !/岁/u.test(text)) return false;
  for (const re of [KIN_THEN_AGE, AGE_THEN_KIN, SELF_THEN_AGE, AGE_THEN_SELF]) {
    re.lastIndex = 0;
    if (re.test(text)) return true;
  }
  return PHRASE_OVERRIDES.some(([re]) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

/** 检测：是否含任何年龄表达（画像报告门禁） */
export function hasAnyAge(text) {
  return typeof text === "string" && /\d{1,3}\s*(?:周)?岁/u.test(text);
}
