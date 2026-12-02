export const clean = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
export const wordKey = text => clean(text).replace(/[’‘]/g, "'").toLowerCase();

const english = /[A-Za-z]+(?:[’'\-][A-Za-z]+)*/g;
const segmenter = new Intl.Segmenter('en', {granularity: 'sentence'});
const normalizeQuote = text => text.replace(/[’‘]/g, "'");

export function makeTextModel(items) {
  let text = '';
  const words = [];
  items.forEach((item, index) => {
    const str = item.str || '';
    if (index && str && text && !/\s$/.test(text) && !/^\s|^[,.;:!?%)”]/.test(str)) text += ' ';
    if (item.breakBefore && !text.endsWith('\n\n')) text += '\n\n';
    const start = text.length;
    text += str;
    for (const match of str.matchAll(english)) {
      const offset = match.index;
      const word = normalizeQuote(match[0]);
      if (offset > 0 && /[\p{L}\d]/u.test(str[offset - 1])) continue;
      words.push({word, item: index, offset, length: match[0].length, start: start + offset});
    }
    if (item.hasEOL) text += ' ';
  });
  const sentences = [...segmenter.segment(text)];
  let line = 0;
  for (const word of words) {
    while (sentences[line + 1]?.index <= word.start) line++;
    word.sentence = clean(sentences[line]?.segment);
    word.sentenceId = line;
  }
  return words;
}

export function exportWords(entries) {
  return entries.filter(entry => clean(entry.en) && clean(entry.ko))
    .map(entry => [clean(entry.en), clean(entry.ko)].join('\t')).join('\n');
}
