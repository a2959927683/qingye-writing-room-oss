import { AI_TRACE_LEXICON_VERSION, type AiTraceFamily } from "../../../shared/ai-trace.js";

export { AI_TRACE_LEXICON_VERSION };

export type AiTraceLexiconFamily = Extract<AiTraceFamily, "cliche" | "template" | "tell_emotion">;

export interface AiTraceLexiconRule {
  ruleId: string;
  family: AiTraceLexiconFamily;
  pattern: RegExp;
  weight: number;
  message: string;
}

export const AI_TRACE_CLICHE_RULES: readonly AiTraceLexiconRule[] = [
  {
    ruleId: "cliche.air_froze",
    family: "cliche",
    pattern: /(?:空气|气氛|时间)仿佛(?:在(?:这一刻|此刻))?(?:凝固|静止|停滞)了?/,
    weight: 6,
    message: "高频套话「空气/时间仿佛凝固」容易显出 AI 腔，建议改用具体环境或人物动作表现停顿。",
  },
  {
    ruleId: "cliche.smirk_hook",
    family: "cliche",
    pattern: /(?:嘴角|唇角)(?:微微)?(?:勾起|扬起|泛起)一抹(?:淡淡的|若有若无的|意味深长的|冰冷的|诡异的|冷)?(?:弧度|笑意|冷笑|微笑)?/,
    weight: 6,
    message: "高频微表情套话「嘴角勾起一抹……」，建议换成更贴合角色性格的动作细节。",
  },
  {
    ruleId: "cliche.eyes_flash",
    family: "cliche",
    pattern: /(?:眼底|眼中|眸中|眸底|眼神中)(?:瞬间|微微)?闪过一丝(?:不易察觉的|复杂的|冰冷的|凌厉的|诧异的|异样的)?/,
    weight: 6,
    message: "高频微表情套话「眼底闪过一丝……」，建议通过视线落点或反应动作体现心理变化。",
  },
  {
    ruleId: "cliche.involuntarily",
    family: "cliche",
    pattern: /(?:不由自主|情不自禁)地/,
    weight: 4,
    message: "「不由自主地 / 情不自禁地」出现频率偏高，可直接写动作本身让画面更干脆。",
  },
  {
    ruleId: "cliche.as_if_telling",
    family: "cliche",
    pattern: /仿佛在(?:低声)?(?:诉说|宣告|述说|倾诉)着/,
    weight: 6,
    message: "拟人抒情套话「仿佛在诉说着」，网文叙事中易显空泛，建议改为具体意象或细节。",
  },
  {
    ruleId: "cliche.at_this_moment",
    family: "cliche",
    pattern: /(?:就在)?这一刻(?:，|,)|此时此刻(?:，|,)/,
    weight: 4,
    message: "时间定格套话「在这一刻 / 此时此刻」，高频出现会显得节奏生硬。",
  },
  {
    ruleId: "cliche.not_that_simple",
    family: "cliche",
    pattern: /(?:然而|但是|可是)?[，,]?事情(?:并|远)没有(?:那么|想象中那么)?简单/,
    weight: 8,
    message: "典型 AI 转折腔「然而，事情并没有那么简单」，建议直接抛出反常细节推进冲突。",
  },
  {
    ruleId: "cliche.essay_connector",
    family: "cliche",
    pattern: /总而言之|值得注意的是|不可否认的是|毋庸置疑(?:的是)?|毫无疑问的是|换句话说/,
    weight: 8,
    message: "说明文/论文式过渡词（如「总而言之」「值得注意的是」）在小说正文中 AI 味明显。",
  },
  {
    ruleId: "cliche.gears_of_fate",
    family: "cliche",
    pattern: /命运的齿轮(?:在此刻|在这一刻|开始|悄然)?(?:开始)?转动/,
    weight: 8,
    message: "高频 AI 宏大叙事套话「命运的齿轮转动」，建议落回具体事件与后果。",
  },
  {
    ruleId: "cliche.break_silence",
    family: "cliche",
    pattern: /打破了(?:这份|这片|短暂的|令人窒息的)?(?:宁静|寂静|沉默)/,
    weight: 5,
    message: "套话「打破了这份宁静/沉默」，建议直接写出发出声音或动作的人与物。",
  },
  {
    ruleId: "cliche.like_a_painting",
    family: "cliche",
    pattern: /(?:宛如|犹如|仿佛)一幅(?:绝美的|流动的|静止的|浓墨重彩的)?画卷/,
    weight: 6,
    message: "泛化景物比喻「宛如一幅画卷」，建议改写为具体的光影、气味或质感。",
  },
  {
    ruleId: "cliche.magnetic_voice",
    family: "cliche",
    pattern: /声音(?:低沉|沙哑)而富有磁性|深邃(?:的|得仿佛能吞噬一切的)眼眸/,
    weight: 6,
    message: "刻板外貌/声线套话，建议用角色说话方式或具体神态替代。",
  },
  {
    ruleId: "cliche.secret_vow",
    family: "cliche",
    pattern: /心中暗暗发誓|在心底默默下定决心/,
    weight: 5,
    message: "抽象决心套话，建议通过角色接下来的具体行动体现决心。",
  },
  {
    ruleId: "cliche.tide_surge",
    family: "cliche",
    pattern: /如同(?:潮水|洪水)般(?:向他|向她|席卷|涌来)/,
    weight: 5,
    message: "高频比喻套话「如同潮水般涌来」，建议替换为更贴合当下场景的具象描写。",
  },
  {
    ruleId: "cliche.see_through",
    family: "cliche",
    pattern: /仿佛(?:能够|能)?(?:看透|洞悉)(?:人心|一切|世间万物)/,
    weight: 6,
    message: "套话「仿佛能看透人心/一切」，建议通过角色说破的具体细节体现洞察力。",
  },
  {
    ruleId: "cliche.unprecedented",
    family: "cliche",
    pattern: /一场前所未有的(?:风暴|危机|变革|考验)/,
    weight: 6,
    message: "宏大预告腔「一场前所未有的……」，建议改用具体危机信号制造悬念。",
  },
];

export const AI_TRACE_TEMPLATE_RULES: readonly AiTraceLexiconRule[] = [
  {
    ruleId: "template.not_only_but_also",
    family: "template",
    pattern: /(?:不仅|不但)[^。！？!?\r\n]{1,32}(?:而且|更)/,
    weight: 6,
    message: "对称递进句式「不仅……而且……」，连续或频繁使用易显机械，建议拆成自然短句。",
  },
  {
    ruleId: "template.on_one_hand",
    family: "template",
    pattern: /一方面[^。！？!?\r\n]{1,42}另一方面/,
    weight: 7,
    message: "议论文式对称过渡「一方面……另一方面……」，建议融入人物思考或对话节奏。",
  },
  {
    ruleId: "template.first_second_last",
    family: "template",
    pattern: /首先[^。！？!?\r\n]{1,60}其次(?:[^。！？!?\r\n]{1,60}(?:最后|再次))?/,
    weight: 8,
    message: "列举式机械过渡「首先……其次……最后……」，小说叙事中 AI 痕迹明显。",
  },
  {
    ruleId: "template.both_and",
    family: "template",
    pattern: /既[^，,。！？!?\r\n]{1,18}[，,]?又[^，,。！？!?\r\n]{1,18}/,
    weight: 5,
    message: "对称并列句式「既……又……」，频繁使用会弱化口语与叙事张力。",
  },
  {
    ruleId: "template.rather_than",
    family: "template",
    pattern: /与其说[^。！？!?\r\n]{1,28}不如说/,
    weight: 6,
    message: "评述式句式「与其说……不如说……」，容易带出 AI 旁白感。",
  },
  {
    ruleId: "template.not_but_rather",
    family: "template",
    pattern: /不是[^。！？!?\r\n]{1,24}[，,]而是/,
    weight: 5,
    message: "排比纠偏句式「不是……，而是……」，在 AI 生成文本中极高频出现。",
  },
];

export const AI_TRACE_TELL_EMOTION_RULES: readonly AiTraceLexiconRule[] = [
  {
    ruleId: "tell_emotion.indescribable_surge",
    family: "tell_emotion",
    pattern: /(?:一股|一种)难以言喻的[^。！？!?\r\n]{0,12}(?:情绪|感觉|情感|滋味)(?:瞬间)?(?:涌上心头|袭上心头|在心底蔓延)?/,
    weight: 8,
    message: "空泛情绪总结「一股难以言喻的情绪涌上心头」，建议用生理反应、动作或细节替代。",
  },
  {
    ruleId: "tell_emotion.mixed_feelings",
    family: "tell_emotion",
    pattern: /(?:心中|心里|内心)?五味杂陈|百感交集/,
    weight: 7,
    message: "抽象情绪概括「五味杂陈 / 百感交集」，建议具体写出角色此刻矛盾的两个念头或反应。",
  },
  {
    ruleId: "tell_emotion.stormy_waves",
    family: "tell_emotion",
    pattern: /(?:内心|心中|心底)(?:顿时|瞬间|早已)?掀起了?(?:一阵|一片)?惊涛骇浪/,
    weight: 8,
    message: "夸张抽象情绪套话「内心掀起了惊涛骇浪」，建议改写具体的失态或克制动作。",
  },
  {
    ruleId: "tell_emotion.surge_of_feeling",
    family: "tell_emotion",
    pattern: /(?:心中|心底|内心)(?:骤然|突然|不禁|不由)?涌起一股(?:莫名的|强烈的|淡淡的|难以名状的)?(?:不安|恐惧|愤怒|喜悦|暖流|寒意|失落|酸楚|愧疚|无力感)/,
    weight: 6,
    message: "直接宣告情绪「心中涌起一股……」，建议通过呼吸、指尖、眼神等动作展示情绪。",
  },
  {
    ruleId: "tell_emotion.filled_with_emotion",
    family: "tell_emotion",
    pattern: /(?:内心|心中|胸口)充满了(?:无尽的|深深的|莫名的)?(?:绝望|希望|愤怒|困惑|挣扎|敬畏|期待|失落)/,
    weight: 6,
    message: "说教式情绪总结「内心充满了……」，建议用角色的行为选择来体现状态。",
  },
  {
    ruleId: "tell_emotion.complex_intertwined",
    family: "tell_emotion",
    pattern: /复杂的情绪在(?:心中|心底|胸口|眼底)(?:翻涌|交织|蔓延|涌动)/,
    weight: 7,
    message: "抽象情绪描写「复杂的情绪在心中翻涌」，建议点明具体情绪冲突或外部细节。",
  },
  {
    ruleId: "tell_emotion.cannot_calm_down",
    family: "tell_emotion",
    pattern: /(?:情绪|心绪|内心)久久(?:不能|难以)平静|久久无法平复/,
    weight: 6,
    message: "空泛收尾情绪总结「情绪久久不能平静」，建议用具体后续动作收束场景。",
  },
  {
    ruleId: "tell_emotion.invisible_hand",
    family: "tell_emotion",
    pattern: /仿佛被一只无形的(?:大手|手)(?:死死)?(?:攥住|扼住|揪住)/,
    weight: 6,
    message: "高频情绪比喻套话「仿佛被一只无形的大手攥住」，建议改写更贴合人物处境的体感。",
  },
];

export const AI_TRACE_LEXICON_RULES: readonly AiTraceLexiconRule[] = [
  ...AI_TRACE_CLICHE_RULES,
  ...AI_TRACE_TEMPLATE_RULES,
  ...AI_TRACE_TELL_EMOTION_RULES,
];
