/**
 * Excel / Google Sheets 剪貼簿與 CSV/TSV 解析與匯出模組
 * 支援：
 * - Excel 複製貼上（TSV 含引號跨行 Alt+Enter 與跳脫雙引號 ""）
 * - HTML Table 解析（部分試算表複製時會附帶 text/html）
 * - CSV 與單欄純文字清單自動辨識
 * - 中英文表頭自動偵測與欄位對應
 * - 匯出 Excel TSV 與 UTF-8 BOM CSV
 */

const FIELD_KEYWORDS = {
  question: ['題目', '問題', '題幹', '問答', '內容', '題目內容', 'question', 'prompt', 'title', 'q', 'text'],
  answer: ['答案', '解答', '參考答案', '詳解', 'answer', 'ans', 'a'],
};

/**
 * 偵測分隔符號（優先 TSV，再 CSV，最後單欄）
 */
export function detectDelimiter(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n').slice(0, 10).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return '\t';

  let tabLines = 0;
  let commaLines = 0;
  for (const line of lines) {
    if (line.includes('\t')) tabLines++;
    if (line.includes(',')) commaLines++;
  }
  if (tabLines > 0) return '\t';
  if (commaLines > 0) return ',';
  return '\n';
}

/**
 * RFC-4180 狀態機解析器，支援引號內換行與雙引號跳脫
 */
export function parseDelimitedText(text, delimiter = '\t') {
  const input = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!input.trim()) return [];

  if (delimiter === '\n') {
    return input
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => [line]);
  }

  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      if (row.some((v) => v.length > 0)) {
        rows.push(row);
      }
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  row.push(cell.trim());
  if (row.some((v) => v.length > 0)) {
    rows.push(row);
  }

  const maxCols = rows.reduce((max, r) => Math.max(max, r.length), 0);
  return rows.map((r) => {
    const padded = r.slice();
    while (padded.length < maxCols) padded.push('');
    return padded;
  });
}

/**
 * 嘗試從剪貼簿 HTML 表格解析二維陣列（僅在有 DOMParser 的瀏覽器環境運作）
 */
export function parseHtmlTable(html) {
  if (!html || typeof DOMParser === 'undefined') return [];
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const trs = Array.from(doc.querySelectorAll('table tr'));
    if (trs.length === 0) return [];
    const rows = trs
      .map((tr) =>
        Array.from(tr.querySelectorAll('th, td')).map((td) =>
          (td.innerText ?? td.textContent ?? '').replace(/\r\n/g, '\n').trim()
        )
      )
      .filter((r) => r.some((v) => v.length > 0));
    const maxCols = rows.reduce((max, r) => Math.max(max, r.length), 0);
    return rows.map((r) => {
      const padded = r.slice();
      while (padded.length < maxCols) padded.push('');
      return padded;
    });
  } catch {
    return [];
  }
}

/**
 * 統一解析文字或 HTML 表格
 */
export function parseSpreadsheetText(text, options = {}) {
  const { delimiter, html } = options;
  const rawText = String(text || '');

  // 若提供純文字且內含 tab 或逗號或純文字多行，優先解析純文字；若純文字解析失敗才嘗試 HTML
  if (rawText.trim()) {
    const detected = delimiter || detectDelimiter(rawText);
    const rows = parseDelimitedText(rawText, detected);
    if (rows.length > 0) {
      return { rows, delimiter: detected };
    }
  }

  if (html) {
    const htmlRows = parseHtmlTable(html);
    if (htmlRows.length > 0) {
      return { rows: htmlRows, delimiter: 'html' };
    }
  }

  return { rows: [], delimiter: '\t' };
}

function matchHeaderField(headerText) {
  const raw = String(headerText || '').trim();
  if (!raw || raw.length > 16 || /[？?！!。]/.test(raw) || /^\d+\s*[.、)）]/.test(raw)) {
    return null;
  }
  const clean = raw.toLowerCase().replace(/[\s_:*#()（）]/g, '');
  if (!clean) return null;
  for (const [field, keywords] of Object.entries(FIELD_KEYWORDS)) {
    for (const kw of keywords) {
      if (clean === kw) {
        return field;
      }
      if (kw.length >= 2 && clean.length <= 12 && clean.includes(kw)) {
        return field;
      }
    }
  }
  return null;
}

/**
 * 自動偵測第一列是否為標題，以及各欄位的預設對應
 */
export function detectHeaderAndColumns(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { hasHeader: false, mapping: [] };
  }

  const colCount = rows[0].length;
  const firstRowMatches = rows[0].map((cell) => matchHeaderField(cell));
  const matchedCount = firstRowMatches.filter(Boolean).length;
  const hasHeader = matchedCount >= 1 && (rows.length > 1 || firstRowMatches.includes('question'));

  const mapping = new Array(colCount).fill('ignore');

  if (hasHeader) {
    const used = new Set();
    for (let i = 0; i < colCount; i++) {
      const field = firstRowMatches[i];
      if (field && !used.has(field)) {
        mapping[i] = field;
        used.add(field);
      }
    }
    if (!used.has('question')) {
      const firstUnassigned = mapping.findIndex((m) => m === 'ignore');
      if (firstUnassigned >= 0) mapping[firstUnassigned] = 'question';
    }
    return { hasHeader: true, mapping };
  }

  // 無標題列時的欄位對應：第 1 欄題目、第 2 欄答案
  if (colCount >= 1) {
    mapping[0] = 'question';
  }
  if (colCount >= 2) {
    mapping[1] = 'answer';
  }

  return { hasHeader: false, mapping };
}

/**
 * 去除開頭題號（例如 "1. ", "12、", "Q1:", "(1) "）
 */
export function stripQuestionNumber(text) {
  return String(text || '')
    .replace(/^\s*(?:[Qq]\s*\d+\s*[:：.)、]\s*|\(?\d{1,4}\)?\s*(?:[、)）:：]\s*|\.(?!\d)\s*))/, '')
    .trim();
}

/**
 * 將二維陣列依據欄位對應轉換為題目物件陣列
 */
export function rowsToQuestions(rows, mapping, options = {}) {
  const { hasHeader = false, stripNumberPrefix = false } = options;
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const startIndex = hasHeader ? 1 : 0;
  const result = [];

  for (let r = startIndex; r < rows.length; r++) {
    const row = rows[r];
    let question = '';
    let answer = '';

    for (let c = 0; c < mapping.length; c++) {
      const role = mapping[c];
      const val = String(row[c] ?? '').trim();
      if (!val || role === 'ignore') continue;

      if (role === 'question') {
        question = question ? `${question}\n${val}` : val;
      } else if (role === 'answer') {
        answer = answer ? `${answer}\n${val}` : val;
      }
    }

    if (stripNumberPrefix) {
      question = stripQuestionNumber(question);
    }

    if (!question) continue;

    result.push({
      question,
      answer,
    });
  }

  return result;
}

function escapeTsvCell(value) {
  const str = String(value ?? '');
  if (/[\t\n\r"]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (/[,"\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * 匯出題庫為 Excel 可直接貼上的 TSV 文字
 */
export function questionsToTsv(questions) {
  const header = ['題目', '答案'].join('\t');
  const lines = (questions || []).map((q) =>
    [
      escapeTsvCell(q.question || ''),
      escapeTsvCell(q.answer || ''),
    ].join('\t')
  );
  return [header, ...lines].join('\n');
}

/**
 * 匯出題庫為含 UTF-8 BOM 的 CSV（Excel 開啟中文不亂碼）
 */
export function questionsToCsvBom(questions) {
  const header = ['題目', '答案'].map(escapeCsvCell).join(',');
  const lines = (questions || []).map((q) =>
    [
      q.question || '',
      q.answer || '',
    ]
      .map(escapeCsvCell)
      .join(',')
  );
  return `\uFEFF${[header, ...lines].join('\r\n')}`;
}

/**
 * 匯出抽題紀錄為 Excel 可貼上的 TSV 文字
 */
export function historyToTsv(history) {
  const header = ['抽題時間', '題庫', '題目', '答案', '備註'].join('\t');
  const lines = (history || []).map((h) =>
    [
      escapeTsvCell(h.drawnAt || ''),
      escapeTsvCell(h.deckName || ''),
      escapeTsvCell(h.question || ''),
      escapeTsvCell(h.answer || ''),
      escapeTsvCell(h.note || ''),
    ].join('\t')
  );
  return [header, ...lines].join('\n');
}

/**
 * 匯出抽題紀錄為含 UTF-8 BOM 的 CSV
 */
export function historyToCsvBom(history) {
  const header = ['抽題時間', '題庫', '題目', '答案', '備註']
    .map(escapeCsvCell)
    .join(',');
  const lines = (history || []).map((h) =>
    [
      h.drawnAt || '',
      h.deckName || '',
      h.question || '',
      h.answer || '',
      h.note || '',
    ]
      .map(escapeCsvCell)
      .join(',')
  );
  return `\uFEFF${[header, ...lines].join('\r\n')}`;
}
