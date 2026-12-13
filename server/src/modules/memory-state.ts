import type { MemoryRecord } from "../../../shared/types.js";

export type StateRecord = Pick<
  MemoryRecord,
  "category" | "subject" | "aspect" | "content" | "quote" | "fromChapterId" | "knowledgeTopic"
> & { chapterNumber: number };

export function normalizeKnowledgeTopic(raw: string): string {
  const normalized = raw
    .normalize("NFKC")
    .replace(/[\p{P}\p{S}\s]/gu, "")
    .toLowerCase();
  return normalized.slice(0, 16) || "默认";
}

function fallbackKnowledgeTopic(subject: string, content: string): string {
  const trimmed = content.trim();
  const cleanSubject = subject.trim();
  if (cleanSubject && trimmed.startsWith(cleanSubject)) {
    const rest = trimmed.slice(cleanSubject.length).replace(/^[：:，,\s]+/, "");
    if (rest.length >= 3) return rest.slice(0, 16);
  }
  return trimmed.slice(0, 16);
}

export function isKnowledgeStateRecord(
  record: Pick<MemoryRecord, "category" | "aspect">,
): boolean {
  return record.aspect === "知情" || record.category === "知情记录";
}

export interface StateIndex {
  people: Set<string>;
  items: Set<string>;
  aliases: Map<string, string>;
  personAliases: Map<string, string>;
  placesWithKnownOccupancy: Set<string>;
}

export interface StateProjection {
  subject: string;
  aspect: string;
  slot: string;
  person: boolean;
}

const compareNames = new Intl.Collator("zh-CN").compare;

const PERSON_ASPECTS = new Set([
  "生死", "伤情", "住处", "身份", "职位", "别名",
]);

const MARRIAGE =
  /订婚|订了婚|定亲|退婚|退了婚|婚约|婚期|未婚妻|未婚夫|结婚|成婚|成亲|离婚|离异|夫妻|夫妇|婚姻|丧偶/;

const CUSTODY =
  /保管|归|当给|押给|赎回|交给|交还|还给|归还|转交|带走|带去|带往|随.{0,12}(去|走)|跟着|在.{0,12}手[上里]|锁在|锁进|放进|放在|收在|收进|挂回|挂在|贴身|柜台|抽屉|怀里/;

const DEATH =
  /已死|死了|死去|死于|身死|去世|身亡|死亡|遇难|咽了气|下葬|埋葬|死后|遗体/;

const DENIED_DEATH = /(?:没有|没|未)(?:去世|身亡|遇难|死亡)/;

const NON_DEATH =
  /传言|流传|误传|谣|据说|听说|都说|未死|没死|没有死|未死亡|还活着|仍活着|依然活着|本人活/;

const INJURY =
  /受(?:了)?伤|伤了|伤口|旧伤|腿伤|手伤|烫伤|骨折|折断|(?:腿|手|骨头?|胳膊|肋骨).{0,4}打断|打断.{0,3}(?:腿|手|骨|胳膊|肋)|伤残|拄.{0,2}拐|用.{0,2}拐杖|拐杖|伤愈|痊愈|化脓|(?:不再|不能|弯不).{0,4}弯|弯不下|卧床|卧病|下不[了得]床|只能躺|只能卧|不能[走站]|恢复.{0,4}行走|能下床|能下地|能走|走动|行动不便|咳嗽|接骨|养伤|裹着布|裹布|瘫|瘸|跛/;
const CARE_VERB = /照顾|照料|搀扶|扶着|看望|看见|伺候|探望|陪护/;
const CARE_PREP = /(?:替|给|为|帮)(?!着|了|自己)/;
const CARE_OTHER_HINT = /^(?:受伤|烫伤|生病|骨折|卧床|昏迷|瘫痪|伤重)的/;
const VACANCY = /空[置着了]|无人居住|无人住|没有人住|荒废|住户搬走|空无一人/;
const SETTLED = /(?:住回|搬回|搬进|迁回|迁入|住进|入住)(?:到了?|了)?|重新住进(?:到了?|了)?|定居在|有人住|现由.{1,12}居住/;
const RENAME_FORWARD =
  /改名(?:为|叫|作)?|改叫|更名为?|换名为?|如今叫|现在叫|以后叫|用回本名|大名(?:是|叫)?|取名(?:为|叫)/;
const RENAME_REVERSE =
  /^([\p{Script=Han}·]{1,8}?)(?:如今|现在|已经)?(?:原名|曾用名|旧名|以前叫|先前叫|早先叫|本来叫|本名(?:是|叫)?)(?:叫|为|是)?[“「『"\s]*([\p{Script=Han}·]{1,8})(?=[”」』"\s]|$)/u;
const NON_EVENT = /(?:并未|并没有|没有|没|并非|不曾|尚未|未|不再|打算|想要|想|准备|拟|计划|如果|若|听说|传言|据说)(?:真的|正式)?$/;
const NON_EVENT_BEFORE = /(?:并未|并没有|没有|并非|不曾|尚未|还未|却没|听说|传言|据说)/;

function clauses(text: string): string[] {
  return text.split(/[，。！？；、；,;：:\n]/).map((part) => part.trim()).filter(Boolean);
}

function assertedMatch(text: string, pattern: RegExp): RegExpExecArray | null {
  const found = pattern.exec(text);
  if (!found) return null;
  const prefix = text.slice(0, found.index);
  return !NON_EVENT.test(prefix) && !NON_EVENT_BEFORE.test(prefix) ? found : null;
}

function cleanNameToken(raw: string): string {
  return raw.replace(/^[“「『"\s]+/, "").match(/^[\p{Script=Han}·]{1,8}?(?=并|后(?:回|改|以|在|住)|从|而|现|是|的|这|[”」』"\s]|$)/u)?.[0] ?? "";
}

function personRename(record: StateRecord, people: Set<string>): [string, string] | null {
  if (!["别名", "身份", "状态", "事件"].includes(record.aspect)) return null;
  if (!RENAME_FORWARD.test(record.content) && !/(?:原名|曾用名|旧名|以前叫|先前叫|早先叫|本来叫|本名)/.test(record.content)) {
    return null;
  }
  const parts = clauses(record.content);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    const reverse = RENAME_REVERSE.exec(part);
    if (reverse && !NON_EVENT_BEFORE.test(part.slice(0, reverse.index))) {
      const currentName = cleanNameToken(reverse[1] ?? "");
      const oldName = cleanNameToken(reverse[2] ?? "");
      if (currentName && oldName && currentName !== oldName) {
        return [oldName, currentName];
      }
    }
    const match = assertedMatch(part, RENAME_FORWARD);
    if (!match) continue;
    const before = part.slice(0, match.index).replace(/(?:如今|现在|已经|已|正式)+$/, "");
    const knownBefore = [...people]
      .filter((name) => before.startsWith(name))
      .sort((a, b) => b.length - a.length)[0];
    const original = people.has(before)
      ? before
      : before === "" || (record.subject && before.startsWith(record.subject))
        ? record.subject
        : knownBefore ?? "";
    if (!original) continue;
    let after = part.slice(match.index + match[0].length).replace(/^[“「『"\s]+/, "");
    if (!after && index + 1 < parts.length && /大名|改名|改叫|更名|换名|本名/.test(match[0])) {
      after = parts[index + 1]!.replace(/^[“「『"\s]+/, "");
    }
    const candidate = cleanNameToken(after);
    const name = people.has(candidate) ? candidate : /^\p{Script=Han}{1,6}$/u.test(candidate) ? candidate : "";
    if (name && original !== name) return [original, name];
  }
  return null;
}

export function canonicalPerson(name: string, index: StateIndex): string {
  return index.personAliases.get(name) ?? name;
}

export function canonicalStateSubject(subject: string, index: StateIndex): string {
  const item = index.aliases.get(subject);
  if (item && !index.people.has(subject)) return item;
  if (index.people.has(subject)) return canonicalPerson(subject, index);
  return canonicalPair(splitPair(subject).map((person) => canonicalPerson(person, index)).join("与"));
}

function injurySubject(record: StateRecord, index: StateIndex): string | null {
  if (!INJURY.test(record.content)) return record.aspect === "伤情" ? record.subject : null;
  for (const part of clauses(record.content)) {
    const injury = INJURY.exec(part);
    if (!injury) continue;
    const verbCare = CARE_VERB.exec(part);
    if (verbCare && verbCare.index < injury.index) {
      const caredFor = part.slice(verbCare.index + verbCare[0].length);
      const names = [...index.people].filter((name) => name !== record.subject && caredFor.includes(name));
      const distinct = names.filter((name) => !names.some((other) => other !== name && other.includes(name)));
      if (distinct.length === 1) return distinct[0]!;
      return null;
    }
    const prepCare = CARE_PREP.exec(part);
    if (prepCare && prepCare.index < injury.index) {
      const caredFor = part.slice(prepCare.index + prepCare[0].length);
      const names = [...index.people].filter((name) => name !== record.subject && caredFor.includes(name));
      const distinct = names.filter((name) => !names.some((other) => other !== name && other.includes(name)));
      if (distinct.length === 1) return distinct[0]!;

      if (CARE_OTHER_HINT.test(caredFor)) return null;
    }
    const actor = [...index.people].filter((name) => part.startsWith(name))
      .sort((a, b) => b.length - a.length)[0];
    return actor ?? record.subject;
  }
  return null;
}

export function lifeKind(content: string): "dead" | "alive" | null {
  const death = content
    .split(/[。！？；;\n]/)
    .some((part) => DEATH.test(part) && !NON_DEATH.test(part) && !DENIED_DEATH.test(part));

  if (death) return "dead";
  if (DENIED_DEATH.test(content) || /活着|未死|没死|没有死|未死亡/.test(content)) return "alive";
  return null;
}

function splitPair(subject: string): string[] {

  const a = subject.split("与").map((part) => part.trim());
  if (a.length === 2 && a.every(Boolean)) return a;

  const b = subject.split("和").map((part) => part.trim());
  return b.length === 2 && b.every(Boolean) ? b : [subject];
}

export function canonicalPair(subject: string): string {
  const parts = splitPair(subject);
  return parts.length === 2
    ? parts.sort(compareNames).join("与")
    : subject;
}

function sharedQuote(a: StateRecord, b: StateRecord): boolean {
  const x = a.quote.replace(/\s/g, "");
  const y = b.quote.replace(/\s/g, "");

  return (
    Math.min(x.length, y.length) >= 12 &&
    (x.includes(y) || y.includes(x))
  );
}

export function makeStateIndex(records: StateRecord[]): StateIndex {
  const physicalRecords = records.filter((record) => !isKnowledgeStateRecord(record));
  const people = new Set(
    physicalRecords
      .filter(
        (record) =>
          (PERSON_ASPECTS.has(record.aspect) || (record.category === "人物状态" &&
            (INJURY.test(record.content) || lifeKind(record.content) !== null))) &&
          !MARRIAGE.test(record.content),
      )
      .map((record) => record.subject),
  );

  for (const record of physicalRecords.filter(
    (entry) =>
      entry.category === "人物关系" || MARRIAGE.test(entry.content),
  )) {
    for (const name of splitPair(record.subject)) people.add(name);
  }

  const itemRows = physicalRecords.filter(
    (record) =>
      record.category === "物品归属" || record.aspect === "归属",
  );

  const names = [
    ...new Set(
      itemRows
        .map((record) => record.subject)
        .filter((subject) => !/[与和、（()）]/.test(subject)),
    ),
  ];

  const parents = new Map(names.map((name) => [name, name]));

  function root(name: string): string {
    let result = parents.get(name) ?? name;
    while (result !== (parents.get(result) ?? result)) {
      result = parents.get(result)!;
    }

    let cursor = name;
    while (parents.has(cursor) && parents.get(cursor) !== result) {
      const next = parents.get(cursor)!;
      parents.set(cursor, result);
      cursor = next;
    }
    return result;
  }

  const byChapter = new Map<string, StateRecord[]>();

  for (const record of records) {
    if (!parents.has(record.subject)) continue;
    const list = byChapter.get(record.fromChapterId) ?? [];
    list.push(record);
    byChapter.set(record.fromChapterId, list);
  }

  for (const list of byChapter.values()) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i]!;
        const b = list[j]!;
        if (a.subject === b.subject) continue;

        const longer =
          a.subject.length > b.subject.length ? a.subject : b.subject;
        const shorter = longer === a.subject ? b.subject : a.subject;
        if (
          !longer.endsWith(shorter) ||
          !a.content.includes(shorter) ||
          !b.content.includes(shorter)
        ) continue;

        const evidence = (
          a.quote.length <= b.quote.length ? a.quote : b.quote
        ).replace(/\s/g, "");

        const namesTwoObjects =
          evidence.includes(longer) &&
          evidence.replaceAll(longer, "").includes(shorter);

        if (!namesTwoObjects && sharedQuote(a, b)) {
          parents.set(root(b.subject), root(a.subject));
        }
      }
    }
  }

  const abbreviations = new Set<string>();
  for (const short of names) {
    if (people.has(short) || short.length < 2) continue;
    const longer = names.filter((name) => name !== short && name.endsWith(short));
    if (longer.length === 1) {
      parents.set(root(short), root(longer[0]!));
      abbreviations.add(short);
    }
  }

  const counts = new Map<string, number>();
  for (const record of itemRows) {
    counts.set(record.subject, (counts.get(record.subject) ?? 0) + 1);
  }

  const groups = new Map<string, string[]>();
  for (const name of names) {
    const key = root(name);
    const list = groups.get(key) ?? [];
    list.push(name);
    groups.set(key, list);
  }

  const aliases = new Map<string, string>();
  for (const list of groups.values()) {
    list.sort(
      (a, b) =>
        Number(abbreviations.has(a)) - Number(abbreviations.has(b)) ||
        (counts.get(b) ?? 0) - (counts.get(a) ?? 0) ||
        b.length - a.length ||
        compareNames(a, b),
    );
    for (const name of list) aliases.set(name, list[0]!);
  }

  const personAliases = new Map<string, string>();
  for (const record of physicalRecords) {
    const rename = personRename(record, people);
    if (!rename) continue;
    const [oldName, newName] = rename;
    const previous = personAliases.get(oldName) ?? oldName;
    const current = personAliases.get(newName) ?? newName;
    for (const [alias, name] of personAliases) {
      if (name === previous || name === current) personAliases.set(alias, newName);
    }
    personAliases.set(oldName, newName);
    personAliases.set(newName, newName);
    people.add(oldName);
    people.add(newName);
  }
  const placesWithKnownOccupancy = new Set(physicalRecords
    .filter((record) =>
      record.aspect === "占用" ||
      (["状态", "设定", "事件"].includes(record.aspect) && VACANCY.test(record.content)),
    )
    .map((record) => record.subject)
    .filter((name) => !people.has(name)));
  return { people, items: new Set(names), aliases, personAliases, placesWithKnownOccupancy };
}

function itemSubject(record: StateRecord, index: StateIndex): string {
  const alias = index.aliases.get(record.subject);
  if (alias) return alias;

  const parts = record.subject
    .split(/[与和、（()）]/)
    .map((part) => part.trim())
    .filter(Boolean);

  const matches = [
    ...new Set(
      parts
        .filter((part) => index.items.has(part))
        .map((part) => index.aliases.get(part) ?? part),
    ),
  ];

  return matches.length === 1 ? matches[0]! : record.subject;
}

export function projectState(
  record: StateRecord,
  index: StateIndex,
): StateProjection {
  if (isKnowledgeStateRecord(record)) {
    const rawTopic = record.knowledgeTopic?.trim()
      ? record.knowledgeTopic
      : fallbackKnowledgeTopic(record.subject, record.content);
    const topic = normalizeKnowledgeTopic(rawTopic);
    return {
      subject: canonicalPerson(record.subject, index),
      aspect: "知情",
      slot: `知情:${topic}`,
      person: true,
    };
  }

  const marriage = MARRIAGE.test(record.content);

  if (
    marriage ||
    record.aspect === "关系" ||
    record.category === "人物关系"
  ) {
    let subject = record.subject;

    if (!/[与和]/.test(subject)) {
      const others = [...index.people].filter(
        (name) => name !== subject && record.content.includes(name),
      );
      if (others.length === 1) subject = `${subject}与${others[0]!}`;
    }

    return {
      subject: canonicalPair(splitPair(subject).map((name) => canonicalPerson(name, index)).join("与")),
      aspect: "关系",
      slot: marriage ? "婚约" : "关系",
      person: false,
    };
  }

  if (record.aspect === "归属" || CUSTODY.test(record.content)) {
    const item = itemSubject(record, index);
    if (record.aspect === "归属" || record.category === "物品归属" || index.items.has(item)) {
      return { subject: item, aspect: "归属", slot: "归属", person: false };
    }
  }

  let subject = record.subject;
  const person = index.people.has(subject);
  let aspect = record.aspect;

  if (person && ["状态", "事件", "设定", "伤情"].includes(aspect)) {
    if (aspect !== "伤情" && lifeKind(record.content) !== null) {
      aspect = "生死";
    } else {
      const injured = injurySubject(record, index);
      if (injured) {
        subject = injured;
        aspect = "伤情";
      } else if (aspect === "伤情") {

        aspect = "事件";
      }
    }
  }

  if (!person && index.placesWithKnownOccupancy.has(subject)) {
    if (aspect === "占用" && !clauses(record.content).some((part) =>
      assertedMatch(part, VACANCY) || assertedMatch(part, SETTLED))) {
      aspect = "事件";
    } else if (["状态", "设定", "事件"].includes(aspect) && clauses(record.content).some((part) =>
      assertedMatch(part, VACANCY) || assertedMatch(part, SETTLED))) {
      aspect = "占用";
    }
  }

  if (
    !person &&
    (aspect === "状态" ||
      aspect === "设定" ||
      (aspect === "事件" &&
        /封停|封井|重开|开封|重新出|正常出|运转|坍塌|塌陷|塌方|荒坑|大坑|烧毁|报废/.test(
          record.content,
        )))
  ) {
    aspect = "状态";
  }

  return { subject: person ? canonicalPerson(subject, index) : subject, aspect, slot: aspect, person };
}

function matchKnownPlace(destination: string, placesWithKnownOccupancy: ReadonlySet<string>): string | null {
  const exact = [...placesWithKnownOccupancy].filter((place) => destination.includes(place));
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) {
    return exact.sort((a, b) => b.length - a.length)[0]!;
  }
  const stripped = [...placesWithKnownOccupancy].filter((place) => {
    const core = place.replace(/^(?:老|旧|新|井口)/, "").replace(/(?:后屋|前屋|大院|院子)$/, "");
    return core.length >= 2 && destination.includes(core);
  });
  return stripped.length === 1 ? stripped[0]! : null;
}

export function occupancyFromResidence(
  record: StateRecord,
  index: StateIndex,
): StateProjection | null {
  if (record.aspect !== "住处" || !index.people.has(record.subject)) return null;
  for (const part of clauses(record.content)) {
    const move = assertedMatch(part, SETTLED);
    if (!move) continue;
    const destination = part.slice(move.index + move[0].length);
    const place = matchKnownPlace(destination, index.placesWithKnownOccupancy);
    if (!place) continue;
    return { subject: place, aspect: "占用", slot: "占用", person: false };
  }
  return null;
}

export type TerminalKind = "death" | "destroyed";

export function terminalKind(
  record: StateRecord,
  state: StateProjection,
): TerminalKind | null {
  if (state.aspect === "生死") {
    return lifeKind(record.content) === "dead" ? "death" : null;
  }

  if (
    !state.person &&
    state.aspect === "状态" &&
    !/未|没有|并非|传言|误传/.test(record.content) &&
    /坍塌|塌陷|塌方|塌成|荒坑|大坑|不再是一口井|报废|烧毁/.test(
      record.content,
    )
  ) {
    return "destroyed";
  }

  return null;
}

export function reversesTerminal(
  kind: TerminalKind,
  content: string,
): boolean {
  return kind === "death"
    ? /复活|还魂|死而复生|重新活|还活着|仍活着|没死/.test(content)
    : /重开|重新.{0,6}(运转|开|出)|又开|复出|修缮|修好|重建/.test(content);
}
