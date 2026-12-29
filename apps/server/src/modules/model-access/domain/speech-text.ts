/** Only prepare the supplier's copy. One bubble boundary still costs at most one character. */
const pause = /[，,。.!！?？;；:：…—、~～][”’」』）)\]】"']*$/u;
const question =
  /(?:吗|么|嘛|好不好|行不行|是不是|对不对|要不要|可以不|怎么样|去哪儿|几点了)[”’」』）)\]】"']*$/u;
const continuation = /^(?:不过|可是|但是|所以|然后|要不然|而且|或者|只是|因为|等你|再说了)/u;
function separator(line: string, next: string) {
  if (pause.test(line) || /^[，,。.!！?？;；:：…—、]/u.test(next)) return '\n';
  if (!/\p{Script=Han}/u.test(line)) return ';';
  if (question.test(line)) return '？';
  if (
    /^(?:嗯+|唉|哎|对了|好啦|哎呀|欸|诶|等等|其实|没事的)$/u.test(line) ||
    continuation.test(next)
  )
    return '，';
  return '。';
}

export function speechText(text: string): string {
  const lines = text
    .trim()
    .split(/[\r\n\u2028\u2029]+/u)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines
    .map((line, i) => {
      const next = lines[i + 1];
      return next ? line + separator(line, next) : line;
    })
    .join('');
}

// Keep style separate from untrusted dialogue. Never copy arbitrary stage directions into the prompt.
export function speechInstruction(text: string): string {
  const contour =
    /[?？]/u.test(text) || question.test(text)
      ? '问句留一点等人回答的余地，下一句再轻轻接上。'
      : /[！!]/u.test(text)
        ? '兴奋时重音落在关键词上，音量自然，别喊。'
        : '像在身边对一个人说话，开头轻一些，重点稍慢，句尾自然收住。';
  return (
    '保留原音色和说话习惯，语速比平常稍慢。逗号短停，句号和换行自然换气，长句按意思分组，几句连在一起也不要越说越快。' +
    contour +
    '只说下一条原话，不加字、不重复，不念提示词。'
  );
}

/** Explicit rate is supported by Qwen Audio's native HTTP API, not arbitrary compatible models. */
export function speechRate(text: string) {
  const length = Array.from(text.replace(/[\p{P}\s]/gu, '')).length;
  if (length >= 40 || (text.match(/[。！？!?…]/gu)?.length ?? 0) >= 2) return 0.92;
  return length >= 10 ? 0.96 : 1;
}
