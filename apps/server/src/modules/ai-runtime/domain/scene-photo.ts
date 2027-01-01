// Photos are distributed with the server. Only these fixed slugs cross the
// media boundary. An empty list vetoes a mismatched personal-photo fallback.
export function sceneChoices(userText: string): string[] | null {
  const t = userText.slice(-450).replace(/\s+/gu, '');
  if (!t || /微博|自拍|现场照|近照|本人照|你拍的|你的照片|演唱会/u.test(t)) return null;
  if (/不要.*(?:图|照片)|别发|不喜欢|不想看|过敏|忌口|不能吃|减肥|没胃口|胃疼|节食|肚子疼/u.test(t))
    return [];
  if (/饺子|水饺|煎饺|锅贴/u.test(t))
    return /煎饺|锅贴/u.test(t) ? ['blue-dumplings'] : ['dumplings', 'blue-dumplings'];
  if (/炒饭|蛋包饭/u.test(t)) return /蛋包饭/u.test(t) ? [] : ['fried-rice'];
  if (/咖啡|卡布奇诺/u.test(t)) return ['cappuccino'];
  if (/蜂蜜茶|花草茶|柠檬茶|下午茶|喝点茶/u.test(t)) return ['herbal-tea'];
  if (/苹果(?:派|手机|电脑|系统|公司|平板)|iPhone|MacBook/iu.test(t)) return [];
  if (/吃苹果|红苹果|水果/u.test(t)) return ['red-apples'];
  if (/多肉|小盆栽/u.test(t)) return ['succulent-garden'];
  if (/瀑布|山林|森林/u.test(t)) return ['forest-waterfall'];
  if (/海边|海滩|海景|大海|看海|日落|晚霞|落日|夕阳/u.test(t)) return ['sunset-shore'];
  if (/雪山|湖边|山湖|湖泊|湖景|爬山/u.test(t)) return ['mountain-lake'];
  if (/风景|去旅行|想旅游|去踏青|想出去走走/u.test(t))
    return ['mountain-lake', 'sunset-shore', 'forest-waterfall'];
  if (
    /午饭吃什么|晚饭吃什么|今天吃啥|想吃点什么|看看美食|美食图|好吃的照片|午餐吃啥|今天吃什么/u.test(
      t,
    )
  )
    return ['fried-rice', 'dumplings', 'blue-dumplings'];
  return null;
}
