/**
 * 題目顯示排版輔助模組（非破壞性呈現）
 * 自動偵測題目中的台灣常見班級／座號／姓名資訊（如「7年18班13號 黃畇翔」、「七年7班30號 陳諾」），
 * 並將其抽離至題目最下方顯示，不改動原始題庫資料。
 */

const NUM_TOKEN = '[0-9０-９一二三四五六七八九十廿卅]{1,3}';
const CLASS_NAME_TOKEN = '[0-9０-９一二三四五六七八九十甲乙丙丁戊己庚辛壬癸忠孝仁愛信義和平]{1,3}';
const HSPACE = '[ \\t\\u3000]';

const CLASS_SEAT_CORE = `(?:(?:[國高小]${HSPACE}*)?${NUM_TOKEN}${HSPACE}*年(?:級)?${HSPACE}*${CLASS_NAME_TOKEN}${HSPACE}*班|(?:[0-9０-９]{3}|[0-9０-９]{1,2}[-－][0-9０-９]{1,2})${HSPACE}*班?)${HSPACE}*${NUM_TOKEN}${HSPACE}*號`;
const CLASS_ONLY_CORE = `(?:[國高小]${HSPACE}*)?${NUM_TOKEN}${HSPACE}*年(?:級)?${HSPACE}*${CLASS_NAME_TOKEN}${HSPACE}*班`;

const CLASS_SEAT_START_RE = new RegExp(`^(${CLASS_SEAT_CORE})`, 'u');
const CLASS_ONLY_START_RE = new RegExp(`^(${CLASS_ONLY_CORE})`, 'u');

const NUMBER_PREFIX_RE = new RegExp(`^([（(]?[0-9０-９]{1,3}[)）.\uFF0E、]${HSPACE}*)`, 'u');
const CJK_NAME_PREFIX_RE = new RegExp(
  `^(${HSPACE}*)(\\p{Script=Han}{2,4}(?:[·•・]\\p{Script=Han}{1,4})?(?:同學)?)(?=$|[\\s:：,，、\\-—/|\\]）】)])`,
  'u'
);
const EN_NAME_PREFIX_RE = new RegExp(
  `^(${HSPACE}+)([A-Za-z][A-Za-z.'-]{1,18}(?: [A-Za-z][A-Za-z.'-]{1,18})?)(?=$|[\\r\\n:：,，、\\-—/|\\]）】)])`,
  'u'
);

const NAME_STOPLIST = new Set([
  '請問', '想問', '想請問', '我想問', '老師', '問題', '題目', '提問', '發問',
  '關於', '為什麼', '為何', '如何', '怎麼', '什麼', '如果', '假設', '大家',
  '同學', '我們', '你們', '他們', '今天', '最近', '一直', '覺得', '喜歡',
  '希望', '可以', '可否', '能否', '是否',
]);

const NAME_BAD_PREFIXES = ['請問', '想問', '老師', '如果', '為什'];

const BRACKET_PAIRS = new Map([
  ['【', '】'],
  ['[', ']'],
  ['（', '）'],
  ['(', ')'],
]);

function normalizeAttribution(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function isValidNameCandidate(rawName) {
  const base = rawName.endsWith('同學') && rawName.length > 2
    ? rawName.slice(0, -2)
    : rawName;
  if (NAME_STOPLIST.has(rawName) || NAME_STOPLIST.has(base)) {
    return false;
  }
  return !NAME_BAD_PREFIXES.some((prefix) => base.startsWith(prefix));
}

function extractNamePrefix(afterCore) {
  if (!afterCore) return { name: '', consumed: 0 };

  const cjkMatch = afterCore.match(CJK_NAME_PREFIX_RE);
  if (cjkMatch) {
    const candidate = cjkMatch[2];
    if (isValidNameCandidate(candidate)) {
      return {
        name: candidate,
        consumed: cjkMatch[0].length,
      };
    }
    return { name: '', consumed: 0 };
  }

  const enMatch = afterCore.match(EN_NAME_PREFIX_RE);
  if (enMatch) {
    return {
      name: enMatch[2],
      consumed: enMatch[0].length,
    };
  }

  return { name: '', consumed: 0 };
}

function matchLeadingStudentTag(fragment, { exact = false } = {}) {
  if (!fragment) return null;

  let openBracket = '';
  let closeBracket = '';
  let inner = fragment;

  if (BRACKET_PAIRS.has(fragment[0])) {
    openBracket = fragment[0];
    closeBracket = BRACKET_PAIRS.get(openBracket);
    inner = fragment.slice(1).replace(/^[ \t\u3000]+/, '');
  }

  let coreMatch = inner.match(CLASS_SEAT_START_RE);
  let requireName = false;
  if (!coreMatch) {
    coreMatch = inner.match(CLASS_ONLY_START_RE);
    requireName = true;
  }
  if (!coreMatch) return null;

  const core = coreMatch[1];
  const afterCore = inner.slice(core.length);
  const { name, consumed: nameConsumed } = extractNamePrefix(afterCore);
  if (requireName && !name) return null;

  let rest = afterCore.slice(nameConsumed);

  if (openBracket) {
    const closeMatch = rest.match(/^[ \t\u3000]*(.)/s);
    if (!closeMatch || closeMatch[1] !== closeBracket) {
      return null;
    }
    rest = rest.slice(closeMatch[0].length);
  }

  if (exact && rest.trim().length > 0) {
    return null;
  }

  const attribution = normalizeAttribution(name ? `${core} ${name}` : core);
  return { attribution, rest };
}

function extractLeadingAttribution(text) {
  const numMatch = text.match(NUMBER_PREFIX_RE);
  const numPrefix = numMatch ? numMatch[1] : '';
  const afterNum = text.slice(numPrefix.length);

  const tag = matchLeadingStudentTag(afterNum);
  if (!tag) return null;

  const restBody = tag.rest.replace(/^[\s:：,，、\-—/|]+/u, '').trim();
  if (!restBody) return null;

  const cleanPrefix = numPrefix ? `${numPrefix.trim()} ` : '';
  return {
    body: `${cleanPrefix}${restBody}`,
    attribution: tag.attribution,
  };
}

function cleanBodyBeforeTrailingTag(rawBody) {
  return String(rawBody || '').replace(/[\s\-—–/:：,，、]+$/u, '').trim();
}

function extractTrailingAttribution(text) {
  // 1. 獨立於最後一行的署名（可含前導破折號或括號）
  const lineMatch = text.match(/^([\s\S]+?)\n[ \t\u3000]*(?:[—–\-]+[ \t\u3000]*)?([^\n]+)$/);
  if (lineMatch) {
    const tag = matchLeadingStudentTag(lineMatch[2].trim(), { exact: true });
    if (tag) {
      const body = cleanBodyBeforeTrailingTag(lineMatch[1]);
      if (body) {
        return { body, attribution: tag.attribution };
      }
    }
  }

  // 2. 結尾帶有括號的署名，例如「請問...（7年18班13號 黃畇翔）」
  const bracketMatch = text.match(/^([\s\S]+?)[ \t\u3000]*([【\[（(][^【\[（(\n]+[】\]）)])$/);
  if (bracketMatch) {
    const tag = matchLeadingStudentTag(bracketMatch[2].trim(), { exact: true });
    if (tag) {
      const body = cleanBodyBeforeTrailingTag(bracketMatch[1]);
      if (body) {
        return { body, attribution: tag.attribution };
      }
    }
  }

  // 3. 結尾以水平空白分隔的班級座號（＋可選姓名）
  const trailingSeatRe = new RegExp(`(${HSPACE}+)(${CLASS_SEAT_CORE})`, 'gu');
  let lastSeatMatch = null;
  let match;
  while ((match = trailingSeatRe.exec(text)) !== null) {
    lastSeatMatch = match;
  }
  if (lastSeatMatch) {
    const candidateStart = lastSeatMatch.index + lastSeatMatch[1].length;
    const tag = matchLeadingStudentTag(text.slice(candidateStart), { exact: true });
    if (tag) {
      const body = cleanBodyBeforeTrailingTag(text.slice(0, lastSeatMatch.index));
      if (body) {
        return { body, attribution: tag.attribution };
      }
    }
  }

  return null;
}

/**
 * 將題目整理為「題幹本文 + 底部提問者資訊」
 * @param {string} rawText
 * @returns {{ body: string, attribution: string }}
 */
export function formatQuestionForDisplay(rawText) {
  const text = String(rawText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!text) {
    return { body: '', attribution: '' };
  }

  const leading = extractLeadingAttribution(text);
  if (leading) {
    return leading;
  }

  const trailing = extractTrailingAttribution(text);
  if (trailing) {
    return trailing;
  }

  return { body: text, attribution: '' };
}
