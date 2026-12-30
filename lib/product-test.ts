import { z } from "zod";
import { exactQuote, supportedWording } from "./evidence";
import { isRussianMarketEvidence } from "./russia-market";
import type { Research, Source } from "./types";

export const testTask = `Если вопрос касается продуктовых решений и цитата прямо указывает на потребность или поведение целевой аудитории, предложи один эксперимент для продукта из задания. Иначе верни productTests: []. Один замер предпочтений достаточен для гипотезы. Не утверждай, что эффект уже измерен. Пиши по-русски, без ссылок и прогнозов в процентах. Не пересказывай цифры опроса. Выбери одно конкретное изменение и одно наблюдаемое целевое действие. Для работающего продукта предложи A/B-тест (method: ab). Для новой B2B-ниши без текущего продукта предложи проверку платного спроса (method: demand_pilot). Укажи, какой покупатель и какая операция проверяются, и не предполагай наличие оборудования, допусков или действующих клиентов. Цель — одно завершённое полезное действие в указанном продукте, клики и просмотры не подходят. Если задано targetAction, проверяй именно это действие, без промежуточных шагов. Любую длительность из цитаты повторяй дословно, сохраняя написание чисел словами и строгие границы. Не используй математические знаки. В guardrail укажи конкретный риск предложенного изменения, например отмену того же действия из action. Используй терминологию продукта. Без порогов и общих формулировок. В basis дословно скопируй целое предложение с результатом измерения. Не обрывай слова.`;
export const testFormat = `"productTests":[{"sourceId":"ID из данных","basis":"дословный фрагмент","segment":"кто участвует","solution":"что изменить в продукте","action":"пользователь + глагол в прошедшем времени + объект","days":14,"method":"ab|demand_pilot","guardrail":"какое негативное действие зафиксировано"}]`;

// Resolve a strict shorthand only when the same bound and unit occur verbatim
// in the citation. Never convert an inclusive interval into a strict one.
function restoreBound(value: string, quote: string) {
  const numbers = ["", "одного", "двух", "трех", "четырех", "пяти", "шести", "семи", "восьми", "девяти", "десяти", "одиннадцати", "двенадцати"];
  return value.replace(/([<>])\s*(\d{1,2})\s*(месяц|недел|час|дн|год|лет)\p{L}*/giu, (original, sign, n, unit) => {
    const number = numbers[Number(n)];
    if (!number) return original;
    const direction = sign === "<" ? "менее" : "более";
    const bound = new RegExp(`(?<!не )${direction} (?:${number.replace(/е/g, "[её]")}|${n}) ${unit}\\p{L}*`, "iu");
    return quote.match(bound)?.[0] ?? original;
  });
}

const text = z.string().trim().min(5).max(320)
  .refine((value) => /[а-яё]/iu.test(value) && !/(?:https?:|www\.|[<>\r\n]|\d\s*%)/iu.test(value));
const draft = z.object({
  sourceId: z.string(),
  basis: z.string(),
  segment: text,
  solution: z.string().max(320),

  action: text.optional(),
  method: z.enum(["ab", "demand_pilot"]).optional(),
  days: z.number().int().min(7).max(90),
  guardrail: text,
});

export function productTestsFrom(raw: unknown, sources: Source[], targetAction?: string): NonNullable<Research["productTests"]> {
  const proposed = z.object({ productTests: z.array(draft.nullable().catch(null)).max(2) }).safeParse(raw);
  if (!proposed.success) return [];
  for (const idea of proposed.data.productTests) {
    if (!idea) continue;
    const source = sources.find((s) => s.id === idea.sourceId);
    if (!source?.url || source.verification !== "verified" || !(source.publishedOnPage || source.publishedAt) ||
        !isRussianMarketEvidence(source) || !source.evidenceQuote || !source.excerpt ||
        !exactQuote(source.evidenceQuote, source.excerpt) || !exactQuote(idea.basis.toLowerCase(), source.evidenceQuote.toLowerCase())) continue;
    const checked = text.safeParse(restoreBound(idea.solution, source.evidenceQuote));
    if (!checked.success) continue;
    const solution = checked.data;
    const { segment, days, guardrail } = idea;
    const action = targetAction || idea.action;
    if (!action) continue;
    if (!targetAction && /(?<![а-яё])клик|нажа(?:л|ти)|просмотр|переход по|целевое действие|фильтр|виджет|кнопк|баннер/iu.test(action)) continue;
    if (guardrail.split(/\s+/u).length < 2 || /пользовательский опыт/iu.test(guardrail)) continue;
    if (/менее |меньше /iu.test(source.evidenceQuote) && /не более |не больше |до (?:\d|одного|двух|тр[её]х|четыр[её]х|пяти|шести|семи|восьми|девяти|десяти|одиннадцати|двенадцати)|≤|включительно/iu.test(solution + " " + action)) continue;
    const wording = [solution, segment, targetAction ? "" : action, guardrail].join(" ");
    if (/большинство|все респонденты|каждый второй/iu.test(wording) || !supportedWording(wording, [source.evidenceQuote])) continue;
    const daysLabel = new Intl.PluralRules("ru").select(days);
    const duration = days + " " + (daysLabel === "one" ? "день" : daysLabel === "few" ? "дня" : "дней");
    if (idea.method === "demand_pilot") {
      return [{
        solution, sourceIds: [source.id],
        hypothesis: `Покупатели из выбранного сегмента совершат целевое действие «${action}».`,
        quickTest: `Покупатели из сегмента «${segment}». За ${duration} проверить требования покупателей и возможность поставки, затем показать конкретное предложение с объёмом, ценой и сроком. До подтверждения себестоимости, безопасности и применимых требований обязательства не принимать.`,
        successMetric: `Доля покупателей, совершивших целевое действие, среди тех, кто получил предложение. Отдельно записать число оплаченных пробных заказов и причины отказов.`,
        guardrail: `Отдельно фиксировать событие «${guardrail}».`,
      }];
    }
    return [{
      solution, sourceIds: [source.id],
      hypothesis: `В тестовой группе будет выше доля участников, для которых зафиксировано событие «${action}».`,
      quickTest: `Участники — ${segment}. Случайно разделить их поровну. Контрольная группа видит текущую версию, вторая — версию с изменением. Срок — ${duration}.`,
      successMetric: `Доля участников, совершивших целевое действие хотя бы раз, среди всех назначенных в каждую группу. Сравнить с контролем.`,
      guardrail: `Проверить, не выросла ли частота события «${guardrail}».`,
    }];
  }
  return [];
}
