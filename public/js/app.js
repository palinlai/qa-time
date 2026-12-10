import {
  detectHeaderAndColumns,
  historyToCsvBom,
  historyToTsv,
  parseSpreadsheetText,
  questionsToCsvBom,
  questionsToTsv,
  rowsToQuestions,
} from './excel-parser.js';
import { renderQrSvg } from './qrcode.js';
import { formatQuestionForDisplay } from './question-format.js';
import { soundEngine } from './sound.js';
import { AppStore } from './store.js';
import { SyncManager } from './sync-manager.js';

const VIEW_TITLES = {
  stage: 'QA時間',
  bank: '題庫管理',
  paste: 'Excel 快速貼上',
  history: '抽題紀錄',
  sync: '雲端同步與多載具連線',
};

const FONT_SCALES = ['sm', 'md', 'lg', 'xl'];

const SAMPLE_EXCEL_TSV = [
  '題目\t答案',
  '"台灣最高峰是哪一座山？\n(多行範例)"\t玉山',
  '台灣第一條鐵路是在哪一年動工興建？\t1887 年',
  'Excel 同一個儲存格內換行要按哪個組合鍵？\tAlt + Enter',
  'HTTP 狀態碼 418 代表什麼？\tI\'m a teapot',
].join('\n');

// UI Transient State
const ui = {
  activeView: 'stage',
  bankStatus: 'ALL',
  bankSearch: '',
  editingQuestionId: null,
  deckModalMode: 'create', // 'create' | 'rename'
  pasteRows: [],
  pasteMapping: [],
  pasteRawHtml: '',
  isPokingAnimation: false,
};

let syncManager;
const store = new AppStore({
  onMutation: () => {
    syncManager?.schedulePush();
  },
});

syncManager = new SyncManager(store, {
  onStatusChange: (info) => renderSyncStatus(info),
});

// DOM References
const $ = (id) => document.getElementById(id);

function showToast(message, type = 'info') {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3400);
}

async function copyText(text, successMsg = '已複製到剪貼簿') {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(successMsg, 'success');
  } catch {
    showToast('複製失敗，請手動選取複製', 'error');
  }
}

function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let hoverCloseTimer = null;

function openSidebar() {
  clearTimeout(hoverCloseTimer);
  $('sidebar').classList.add('open');
  $('drawerBackdrop').classList.add('open');
  $('menuToggleBtn').setAttribute('aria-expanded', 'true');
}

function openSidebarHover() {
  clearTimeout(hoverCloseTimer);
  if (document.body.classList.contains('overlay-open')) return;
  $('sidebar').classList.add('hover-open');
  $('menuToggleBtn').setAttribute('aria-expanded', 'true');
}

function scheduleSidebarHoverClose() {
  clearTimeout(hoverCloseTimer);
  hoverCloseTimer = setTimeout(() => {
    const sidebar = $('sidebar');
    sidebar.classList.remove('hover-open');
    if (!sidebar.classList.contains('open')) {
      $('menuToggleBtn').setAttribute('aria-expanded', 'false');
    }
  }, 220);
}

function closeSidebar() {
  clearTimeout(hoverCloseTimer);
  $('sidebar').classList.remove('open');
  $('sidebar').classList.remove('hover-open');
  $('drawerBackdrop').classList.remove('open');
  $('menuToggleBtn').setAttribute('aria-expanded', 'false');
}

function switchView(viewName) {
  if (!VIEW_TITLES[viewName]) return;
  ui.activeView = viewName;
  $('viewHeading').textContent = VIEW_TITLES[viewName];

  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  closeSidebar();
  if (viewName !== 'stage' && store.state.overlayOpen) {
    store.closeOverlay();
  }
  renderAll();
}

function applyThemeAndFont() {
  const theme = store.state.settings?.theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', theme);
  const label = theme === 'dark' ? '淺色' : '深色';
  $('themeToggleIcon').textContent = label;
  $('overlayThemeIcon').textContent = label;
  soundEngine.setEnabled(store.state.settings?.soundEnabled !== false);

  const scale = store.state.settings?.stageFontScale || 'md';
  const overlay = $('fullscreenOverlay');
  FONT_SCALES.forEach((s) => overlay.classList.remove(`font-scale-${s}`));
  overlay.classList.add(`font-scale-${scale}`);
}

function renderNavBadges() {
  const deck = store.getActiveDeck();
  const stats = store.getPoolStats(deck.id, {
    allowRepeat: Boolean(store.state.settings?.allowRepeat),
  });
  $('navRemainingBadge').textContent = String(stats.remaining);
  $('navTotalBadge').textContent = String(deck.questions.length);
  $('navHistoryBadge').textContent = String(store.state.history.length);
}

function renderStageView() {
  const deck = store.getActiveDeck();
  const settings = store.state.settings || {};
  const allowRepeat = Boolean(settings.allowRepeat);

  // Deck selector
  const deckSelect = $('stageDeckSelect');
  deckSelect.innerHTML = '';
  for (const d of store.state.decks) {
    const opt = document.createElement('option');
    opt.value = d.id;
    opt.textContent = `${d.name} (${d.questions.length} 題)`;
    if (d.id === deck.id) opt.selected = true;
    deckSelect.appendChild(opt);
  }

  $('allowRepeatToggle').checked = allowRepeat;
  $('questionOnlyToggle').checked = Boolean(settings.questionOnly);
  $('soundToggle').checked = settings.soundEnabled !== false;

  const stats = store.getPoolStats(deck.id, { allowRepeat });

  const poolText = allowRepeat
    ? `共 ${stats.total} 格（可重複戳）`
    : `剩餘 ${stats.remaining} / ${stats.total} 格`;
  $('stagePoolPill').textContent = poolText;
  const openedCount = Math.max(0, stats.total - stats.remaining);
  $('pokeBoardProgress').textContent = allowRepeat
    ? `共 ${stats.total} 格`
    : `已開啟 ${openedCount} / ${stats.total} 格`;

  // Render Poke-a-Box Grid
  const grid = $('pokeGrid');
  grid.innerHTML = '';
  const slots = store.getPokeSlots(deck.id);

  if (slots.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'poke-empty-card';
    const snapshot = store.getRecoverySnapshot();
    const restoreBtnHtml = snapshot && snapshot.questionCount > 0
      ? `<button class="btn btn-success" id="emptyRestoreSnapBtn" type="button">復原上次題庫 (${snapshot.questionCount} 題)</button>`
      : '';
    empty.innerHTML = `<div class="poke-empty-mark">— QA —</div><div style="font-family:var(--font-serif);font-size:18px;font-weight:700;color:var(--ink-primary);">題庫尚未放入題目</div><p class="muted-text" style="margin:0;max-width:420px;">直接從 Excel 複製題目與答案貼上，或手動新增題目，即可生成素雅的編號抽題格。</p><div class="controls-row" style="justify-content:center;margin-top:6px;"><button class="btn btn-primary" id="emptyGoPasteBtn" type="button">貼上 Excel 題目</button><button class="btn" id="emptyAddQBtn" type="button">新增第一題</button>${restoreBtnHtml}</div>`;
    grid.appendChild(empty);
    empty.querySelector('#emptyGoPasteBtn')?.addEventListener('click', () => switchView('paste'));
    empty.querySelector('#emptyAddQBtn')?.addEventListener('click', () => openQuestionModal(null));
    empty.querySelector('#emptyRestoreSnapBtn')?.addEventListener('click', () => {
      if (store.restoreRecoverySnapshot()) {
        showToast('已復原最近一份題庫備份', 'success');
      }
    });
  } else {
    for (const slot of slots) {
      const q = slot.question;
      const isPoked = q.drawn;
      const paddedNum = String(slot.slotNumber).padStart(2, '0');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `poke-cell ${isPoked ? 'poked' : ''}`;
      btn.dataset.questionId = q.id;
      btn.dataset.slotNumber = String(slot.slotNumber);
      btn.setAttribute(
        'aria-label',
        isPoked ? `第 ${slot.slotNumber} 格（已開啟）：${q.question}` : `開啟第 ${slot.slotNumber} 格`
      );

      if (isPoked) {
        const formatted = formatQuestionForDisplay(q.question);
        const head = document.createElement('div');
        head.className = 'poke-cell-poked-head';
        const num = document.createElement('span');
        num.className = 'poke-cell-poked-num';
        num.textContent = `No. ${paddedNum}`;
        const tag = document.createElement('span');
        tag.className = 'poke-cell-poked-tag';
        tag.textContent = allowRepeat ? '再抽' : '已開啟';
        head.append(num, tag);

        const preview = document.createElement('div');
        preview.className = `poke-cell-preview${formatted.attribution ? ' has-author' : ''}`;
        preview.textContent = formatted.body;

        if (formatted.attribution) {
          const author = document.createElement('div');
          author.className = 'poke-cell-author';
          author.textContent = formatted.attribution;
          btn.append(head, preview, author);
        } else {
          btn.append(head, preview);
        }
      } else {
        const eyebrow = document.createElement('div');
        eyebrow.className = 'poke-cell-eyebrow';
        eyebrow.textContent = 'NO.';

        const num = document.createElement('div');
        num.className = 'poke-cell-num';
        num.textContent = paddedNum;

        const sub = document.createElement('div');
        sub.className = 'poke-cell-sub';
        sub.textContent = '開啟';
        btn.append(eyebrow, num, sub);
      }

      btn.addEventListener('click', () => handlePokeCellClick(slot, btn));
      grid.appendChild(btn);
    }
  }

  $('drawBtn').disabled = stats.total === 0 || (!allowRepeat && stats.remaining === 0);
  $('reopenLastBtn').disabled = (store.state.currentDraw || []).length === 0;
  renderOverlay(poolText, stats);
}

function renderOverlay(poolText, stats) {
  const overlay = $('fullscreenOverlay');
  const current = store.state.currentDraw || [];
  const shouldOpen = Boolean(store.state.overlayOpen) && current.length > 0;

  overlay.classList.toggle('open', shouldOpen);
  document.body.classList.toggle('overlay-open', shouldOpen);
  if (!shouldOpen) return;

  const item = current[0];
  const allowRepeat = Boolean(store.state.settings?.allowRepeat);
  const questionOnly = Boolean(store.state.settings?.questionOnly);

  $('overlaySlotBadge').textContent = `No. ${String(item.slotNumber || 1).padStart(2, '0')}`;
  $('overlayReviewBadge').classList.toggle('hidden', !item.isReview);
  $('overlayPoolText').textContent = poolText;
  const deckLabelEl = $('overlayDeckLabel');
  deckLabelEl.textContent = item.deckName || store.getActiveDeck().name;
  deckLabelEl.classList.toggle('hidden', store.state.decks.length <= 1);
  const formatted = formatQuestionForDisplay(item.question);
  $('overlayQuestionText').textContent = formatted.body;
  const overlayAuthorEl = $('overlayQuestionAuthor');
  overlayAuthorEl.classList.toggle('hidden', !formatted.attribution);
  overlayAuthorEl.textContent = formatted.attribution ? `— ${formatted.attribution}` : '';

  const ansBox = $('overlayAnswerBox');
  const ansText = $('overlayAnswerText');
  if (!questionOnly && item.revealed) {
    ansBox.classList.remove('hidden');
    ansText.textContent = item.answer || '（此題目未填寫答案）';
  } else {
    ansBox.classList.add('hidden');
  }

  const revealBtn = $('overlayRevealBtn');
  revealBtn.classList.toggle('hidden', questionOnly);
  revealBtn.textContent = item.revealed ? '隱藏答案 (A)' : '顯示答案 (A)';
  revealBtn.classList.toggle('btn-success', !item.revealed);

  const noteEl = $('overlayNoteInput');
  if (document.activeElement !== noteEl) {
    noteEl.value = item.note || '';
  }

  $('overlayNextBtn').disabled = stats.total === 0 || (!allowRepeat && stats.remaining === 0);
}

function renderBankView() {
  const deck = store.getActiveDeck();
  const bankSelect = $('bankDeckSelect');
  bankSelect.innerHTML = '';
  for (const d of store.state.decks) {
    const opt = document.createElement('option');
    opt.value = d.id;
    opt.textContent = `${d.name} (${d.questions.length} 題)`;
    if (d.id === deck.id) opt.selected = true;
    bankSelect.appendChild(opt);
  }

  $('deleteDeckBtn').disabled = store.state.decks.length <= 1;

  const kw = ui.bankSearch.trim().toLowerCase();
  const filtered = deck.questions.filter((q) => {
    if (ui.bankStatus === 'drawn' && !q.drawn) return false;
    if (ui.bankStatus === 'undrawn' && q.drawn) return false;
    if (kw) {
      const hay = `${q.question}\n${q.answer}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  const list = $('bankQuestionList');
  list.innerHTML = '';
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'card muted-text';
    empty.style.textAlign = 'center';
    empty.style.padding = '32px';
    empty.textContent = deck.questions.length === 0
      ? '此題庫目前是空的，請點「+ 新增題目」或到「Excel 貼上」整批匯入。'
      : '沒有符合搜尋或篩選條件的題目。';
    list.appendChild(empty);
    return;
  }

  for (const q of filtered) {
    const item = document.createElement('div');
    item.className = `question-item ${q.drawn ? 'is-drawn' : ''}`;

    const top = document.createElement('div');
    top.className = 'question-item-top';

    const formatted = formatQuestionForDisplay(q.question);
    const title = document.createElement('div');
    title.className = 'question-item-title';
    title.textContent = formatted.body;

    const badges = document.createElement('div');
    badges.className = 'controls-row';
    badges.style.flexShrink = '0';

    const statusBadge = document.createElement('span');
    statusBadge.className = 'badge';
    statusBadge.textContent = q.drawn ? '已抽出' : '待抽';

    badges.append(statusBadge);
    top.append(title, badges);
    item.appendChild(top);

    if (formatted.attribution) {
      const authorEl = document.createElement('div');
      authorEl.className = 'question-item-author';
      authorEl.textContent = formatted.attribution;
      item.appendChild(authorEl);
    }

    if (q.answer) {
      const ans = document.createElement('div');
      ans.className = 'question-item-answer';
      ans.textContent = `答案：${q.answer}`;
      item.appendChild(ans);
    }

    const meta = document.createElement('div');
    meta.className = 'question-item-meta';
    const drawnCount = document.createElement('span');
    drawnCount.className = 'muted-text';
    drawnCount.textContent = `累計抽出 ${q.drawnCount || 0} 次`;

    const btns = document.createElement('div');
    btns.className = 'controls-row';

    const toggleDrawnBtn = document.createElement('button');
    toggleDrawnBtn.type = 'button';
    toggleDrawnBtn.className = 'btn btn-sm';
    toggleDrawnBtn.textContent = q.drawn ? '放回未抽' : '標為已抽';
    toggleDrawnBtn.addEventListener('click', () => {
      store.updateQuestion(deck.id, q.id, { drawn: !q.drawn });
    });

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-sm';
    editBtn.textContent = '編輯';
    editBtn.addEventListener('click', () => openQuestionModal(q));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-sm btn-danger-outline';
    delBtn.textContent = '刪除';
    delBtn.addEventListener('click', () => {
      store.deleteQuestions(deck.id, [q.id]);
      showToast('已刪除題目');
    });

    btns.append(toggleDrawnBtn, editBtn, delBtn);
    meta.append(drawnCount, btns);
    item.appendChild(meta);
    list.appendChild(item);
  }
}

function refreshPastePreview({ autoDetect = false } = {}) {
  const rawText = $('excelPasteInput').value;
  const { rows } = parseSpreadsheetText(rawText, { html: ui.pasteRawHtml });
  ui.pasteRows = rows;

  const card = $('pastePreviewCard');
  if (rows.length === 0) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');

  if (autoDetect || ui.pasteMapping.length !== rows[0].length) {
    const detected = detectHeaderAndColumns(rows);
    $('pasteHasHeaderCheck').checked = detected.hasHeader;
    ui.pasteMapping = detected.mapping;
  }

  const hasHeader = $('pasteHasHeaderCheck').checked;
  const stripNumberPrefix = $('pasteStripNumCheck').checked;
  const parsedQuestions = rowsToQuestions(rows, ui.pasteMapping, { hasHeader, stripNumberPrefix });
  $('pasteCountBadge').textContent = `將匯入 ${parsedQuestions.length} 題`;

  const table = $('pastePreviewTable');
  table.innerHTML = '';

  const thead = document.createElement('thead');
  const mapRow = document.createElement('tr');
  const colCount = rows[0].length;

  for (let c = 0; c < colCount; c++) {
    const th = document.createElement('th');
    const sel = document.createElement('select');
    sel.className = 'select';
    sel.style.minHeight = '34px';
    sel.style.padding = '4px 8px';
    sel.setAttribute('aria-label', `第 ${c + 1} 欄對應`);
    const opts = [
      ['question', '題目'],
      ['answer', '答案'],
      ['ignore', '略過此欄'],
    ];
    for (const [val, label] of opts) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (ui.pasteMapping[c] === val) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', (e) => {
      ui.pasteMapping[c] = e.target.value;
      refreshPastePreview({ autoDetect: false });
    });
    th.appendChild(sel);
    mapRow.appendChild(th);
  }
  thead.appendChild(mapRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  const maxPreviewRows = Math.min(rows.length, 30);
  for (let r = 0; r < maxPreviewRows; r++) {
    const tr = document.createElement('tr');
    if (r === 0 && hasHeader) {
      tr.style.opacity = '0.55';
      tr.style.fontWeight = '700';
    }
    for (let c = 0; c < colCount; c++) {
      const td = document.createElement('td');
      td.textContent = rows[r][c] || '';
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  if (rows.length > maxPreviewRows) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = colCount;
    td.className = 'muted-text';
    td.textContent = `... 還有 ${rows.length - maxPreviewRows} 列（匯入時會全部納入）`;
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
}

function renderHistoryView() {
  const list = $('historyList');
  list.innerHTML = '';
  const history = store.state.history || [];

  if (history.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'card muted-text';
    empty.style.textAlign = 'center';
    empty.style.padding = '32px';
    empty.textContent = '目前還沒有抽題紀錄，到「抽題舞台」抽出一題後就會出現在這裡！';
    list.appendChild(empty);
    return;
  }

  for (const h of history) {
    const item = document.createElement('div');
    item.className = 'question-item';

    const top = document.createElement('div');
    top.className = 'question-item-top';

    const formatted = formatQuestionForDisplay(h.question);
    const title = document.createElement('div');
    title.className = 'question-item-title';
    title.textContent = formatted.body;

    const badges = document.createElement('div');
    badges.className = 'controls-row';
    const deckBadge = document.createElement('span');
    deckBadge.className = 'badge';
    deckBadge.textContent = h.deckName || '';
    badges.append(deckBadge);
    top.append(title, badges);
    item.appendChild(top);

    if (formatted.attribution) {
      const authorEl = document.createElement('div');
      authorEl.className = 'question-item-author';
      authorEl.textContent = formatted.attribution;
      item.appendChild(authorEl);
    }

    if (h.answer) {
      const ans = document.createElement('div');
      ans.className = 'question-item-answer';
      ans.textContent = `答案：${h.answer}`;
      item.appendChild(ans);
    }

    const meta = document.createElement('div');
    meta.className = 'question-item-meta';

    const timeEl = document.createElement('span');
    timeEl.className = 'muted-text';
    timeEl.textContent = new Date(h.drawnAt).toLocaleString('zh-TW');

    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.className = 'input';
    noteInput.style.maxWidth = '340px';
    noteInput.style.minHeight = '34px';
    noteInput.placeholder = '備註（回答紀錄/評分）...';
    noteInput.value = h.note || '';
    noteInput.addEventListener('change', (e) => {
      store.updateHistoryNote(h.id, e.target.value);
    });

    meta.append(timeEl, noteInput);
    item.appendChild(meta);
    list.appendChild(item);
  }
}

function renderSyncStatus(info) {
  const pill = $('syncStatusPill');
  const text = $('syncStatusText');
  pill.setAttribute('data-status', info.status || 'local');

  if (info.mode === 'server' && info.status === 'connected') {
    text.textContent = `雲端同步中 · ${info.onlineCount || 1} 台在線`;
  } else if (info.mode === 'firebase' && info.status === 'connected') {
    text.textContent = 'Firebase 同步中';
  } else if (info.message) {
    text.textContent = info.message;
  } else {
    text.textContent = '僅本機儲存';
  }

  renderSyncView(info);
}

function renderSyncView(info = {
  mode: syncManager.mode,
  status: syncManager.status,
  roomCode: syncManager.roomCode,
  onlineCount: syncManager.onlineCount,
  lanUrls: syncManager.lanUrls,
}) {
  const activeBox = $('activeRoomInfoBox');
  const enableBtn = $('enableAutoSyncBtn');
  const disconnectBtn = $('disconnectSyncBtn');
  const disconnectFbBtn = $('disconnectFirebaseBtn');
  const qrContainer = $('qrContainer');

  const isSynced = (info.mode === 'server' || info.mode === 'firebase') && Boolean(info.roomCode);
  enableBtn.classList.toggle('hidden', info.mode === 'server');
  disconnectBtn.classList.toggle('hidden', info.mode !== 'server');
  disconnectFbBtn.classList.toggle('hidden', info.mode !== 'firebase');

  if (isSynced) {
    activeBox.classList.remove('hidden');
    $('onlineDevicesBadge').textContent = info.mode === 'server'
      ? `${info.onlineCount || 1} 台裝置在線即時同步`
      : 'Firebase 跨網際網路同步中';

    const includeFb = $('fbIncludeInShareCheck')?.checked;
    const shareUrl = syncManager.getShareUrl({ includeFirebaseConfig: includeFb });
    $('shareUrlInput').value = shareUrl;

    if (info.lanUrls && info.lanUrls.length > 0 && info.mode === 'server') {
      $('lanUrlsNote').textContent = `同 Wi-Fi 手機／平板可直接開啟：${info.lanUrls.join(' 或 ')}`;
    } else {
      $('lanUrlsNote').textContent = '';
    }

    try {
      const svg = renderQrSvg(shareUrl, { sizePx: 210, darkColor: '#2D2926', lightColor: '#FCFBF8' });
      qrContainer.innerHTML = `${svg}<div style="font-size:12px;font-weight:600;color:#6C635A;">手機／平板掃碼或開啟連結即自動同步</div>`;
    } catch {
      qrContainer.innerHTML = '<div class="muted-text">網址過長，請改用「複製連線網址」分享至其他裝置</div>';
    }
  } else {
    activeBox.classList.add('hidden');
    qrContainer.innerHTML = '<div class="muted-text" style="color:#6C635A;text-align:center;">點擊「開啟雲端同步」後，將自動產生手機掃碼 QR Code 與直連網址</div>';
  }
}

function renderAll() {
  applyThemeAndFont();
  renderNavBadges();
  renderStageView();
  if (ui.activeView === 'bank') renderBankView();
  if (ui.activeView === 'history') renderHistoryView();
  if (ui.activeView === 'sync') renderSyncView();
}

// Modals
function openQuestionModal(existing = null) {
  ui.editingQuestionId = existing ? existing.id : null;
  $('questionModalTitle').textContent = existing ? '編輯題目' : '新增題目';
  $('modalQuestionInput').value = existing ? existing.question : '';
  $('modalAnswerInput').value = existing ? existing.answer : '';
  $('questionModal').classList.add('open');
  $('modalQuestionInput').focus();
}

function closeQuestionModal() {
  $('questionModal').classList.remove('open');
  ui.editingQuestionId = null;
}

function openDeckModal(mode = 'create') {
  ui.deckModalMode = mode;
  const deck = store.getActiveDeck();
  $('deckModalTitle').textContent = mode === 'rename' ? '重新命名題庫' : '建立新題庫';
  $('modalDeckNameInput').value = mode === 'rename' ? deck.name : '';
  $('deckModal').classList.add('open');
  $('modalDeckNameInput').focus();
}

function closeDeckModal() {
  $('deckModal').classList.remove('open');
}

// Actions
function prefersReducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
}

function spawnPokeConfetti(cellEl) {
  if (prefersReducedMotion() || !cellEl || typeof document === 'undefined') return;
  const rect = cellEl.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const colors = ['#B56E58', '#6F8574', '#677C8C', '#C8A878', '#A87C7E', '#D8CEBC'];

  for (let i = 0; i < 10; i++) {
    const dot = document.createElement('span');
    dot.className = 'poke-confetti-dot';
    const angle = (Math.PI * 2 * i) / 10 + (Math.random() - 0.5) * 0.4;
    const dist = 42 + Math.random() * 44;
    dot.style.left = `${cx}px`;
    dot.style.top = `${cy}px`;
    dot.style.background = colors[i % colors.length];
    dot.style.setProperty('--tx', `${Math.round(Math.cos(angle) * dist)}px`);
    dot.style.setProperty('--ty', `${Math.round(Math.sin(angle) * dist)}px`);
    document.body.appendChild(dot);
    setTimeout(() => dot.remove(), 620);
  }
}

function handlePokeCellClick(slot, cellEl) {
  if (ui.isPokingAnimation) return;
  const allowRepeat = Boolean(store.state.settings?.allowRepeat);

  // 若已經戳過且不允許重複，直接滿版回顧，不播放戳破動畫
  if (!allowRepeat && slot.question.drawn) {
    store.pokeQuestion(slot.question.id, { slotNumber: slot.slotNumber, allowRepeat });
    return;
  }

  soundEngine.playPokePop();
  spawnPokeConfetti(cellEl);
  if (prefersReducedMotion() || !cellEl) {
    store.pokeQuestion(slot.question.id, { slotNumber: slot.slotNumber, allowRepeat });
    return;
  }

  ui.isPokingAnimation = true;
  cellEl.classList.add('popping');
  setTimeout(() => {
    ui.isPokingAnimation = false;
    store.pokeQuestion(slot.question.id, { slotNumber: slot.slotNumber, allowRepeat });
  }, 210);
}

function handleDraw() {
  if (ui.isPokingAnimation) return;
  const allowRepeat = Boolean(store.state.settings?.allowRepeat);

  // 若目前已經在滿版畫面，直接抽出下一題並更新滿版畫面
  if (store.state.overlayOpen) {
    const res = store.drawQuestions({
      count: 1,
      allowRepeat,
    });
    if (!res.ok) {
      showToast(res.reason === 'EXHAUSTED' ? '所有格子都已戳完，請重新洗牌封箱！' : '題庫中沒有題目', 'error');
      return;
    }
    soundEngine.playPokePop();
    return;
  }

  const selector = allowRepeat ? '.poke-cell' : '.poke-cell:not(.poked)';
  const candidates = Array.from($('pokeGrid').querySelectorAll(selector));
  if (candidates.length === 0) {
    showToast('所有格子都已戳完，請點擊「重新洗牌封箱」！', 'error');
    return;
  }

  const chosen = candidates[Math.floor(Math.random() * candidates.length)];
  const chosenId = chosen.dataset.questionId;
  const chosenSlot = Number(chosen.dataset.slotNumber) || 1;

  if (prefersReducedMotion() || candidates.length < 2) {
    soundEngine.playPokePop();
    store.pokeQuestion(chosenId, { slotNumber: chosenSlot, allowRepeat });
    return;
  }

  ui.isPokingAnimation = true;
  let step = 0;
  const maxSteps = 4;
  let lastEl = null;

  const hopTimer = setInterval(() => {
    if (lastEl) lastEl.classList.remove('random-highlight');
    if (step < maxSteps) {
      const randEl = candidates[Math.floor(Math.random() * candidates.length)];
      randEl.classList.add('random-highlight');
      lastEl = randEl;
      soundEngine.playTick();
      step++;
      return;
    }
    clearInterval(hopTimer);
    chosen.classList.add('random-highlight', 'popping');
    soundEngine.playPokePop();
    spawnPokeConfetti(chosen);
    setTimeout(() => {
      chosen.classList.remove('random-highlight', 'popping');
      ui.isPokingAnimation = false;
      store.pokeQuestion(chosenId, { slotNumber: chosenSlot, allowRepeat });
    }, 220);
  }, 75);
}

function bindEvents() {
  // Sidebar Drawer & Navigation
  $('menuToggleBtn').addEventListener('click', () => {
    if ($('sidebar').classList.contains('open')) {
      closeSidebar();
    } else {
      openSidebar();
    }
  });
  $('closeSidebarBtn').addEventListener('click', closeSidebar);
  $('drawerBackdrop').addEventListener('click', closeSidebar);

  // Desktop left-edge hover auto-expand / auto-retract
  $('sidebarHoverZone').addEventListener('mouseenter', openSidebarHover);
  $('sidebarHoverZone').addEventListener('mouseleave', scheduleSidebarHoverClose);
  $('sidebar').addEventListener('mouseenter', openSidebarHover);
  $('sidebar').addEventListener('mouseleave', scheduleSidebarHoverClose);

  $('stageSettingsToggleBtn').addEventListener('click', () => {
    const panel = $('stageSettingsPanel');
    const willOpen = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !willOpen);
    $('stageSettingsToggleBtn').setAttribute('aria-expanded', String(willOpen));
  });

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  $('syncStatusPill').addEventListener('click', () => switchView('sync'));
  $('goPasteQuickBtn').addEventListener('click', () => switchView('paste'));

  // Theme (topbar + overlay)
  const toggleTheme = () => {
    const next = store.state.settings?.theme === 'dark' ? 'light' : 'dark';
    store.updateSettings({ theme: next });
  };
  $('themeToggleBtn').addEventListener('click', toggleTheme);
  $('overlayThemeBtn').addEventListener('click', toggleTheme);

  // Stage controls
  $('stageDeckSelect').addEventListener('change', (e) => {
    store.setActiveDeck(e.target.value);
  });
  $('allowRepeatToggle').addEventListener('change', (e) => {
    store.updateSettings({ allowRepeat: e.target.checked });
  });
  $('questionOnlyToggle').addEventListener('change', (e) => {
    store.updateSettings({ questionOnly: e.target.checked });
  });
  $('soundToggle').addEventListener('change', (e) => {
    store.updateSettings({ soundEnabled: e.target.checked });
  });

  $('drawBtn').addEventListener('click', handleDraw);
  $('overlayNextBtn').addEventListener('click', handleDraw);
  $('reopenLastBtn').addEventListener('click', () => {
    store.openOverlay();
  });
  $('resetDeckBtn').addEventListener('click', () => {
    const count = store.resetDeckDrawn(store.getActiveDeck().id);
    showToast(`已重新洗牌並封箱（重置 ${count} 格）`, 'success');
  });

  // Fullscreen Question Overlay controls
  const closeOverlay = () => {
    closeSidebar();
    store.closeOverlay();
  };
  $('closeOverlayBtn').addEventListener('click', closeOverlay);
  $('overlayBackBtn').addEventListener('click', closeOverlay);

  $('overlayRevealBtn').addEventListener('click', () => {
    const current = store.state.currentDraw?.[0];
    if (!current) return;
    const revealed = store.toggleCurrentReveal(current.id);
    if (revealed) soundEngine.playReveal();
  });

  $('returnPoolBtn').addEventListener('click', () => {
    const current = store.state.currentDraw?.[0];
    const slotNum = current?.slotNumber;
    const restored = store.returnToPool(current ? [current.questionId] : undefined);
    store.closeOverlay();
    if (restored > 0) {
      showToast(`已將第 #${slotNum || 1} 格重新封蓋放回戳戳樂`);
    } else {
      showToast('已回到戳戳樂盤面');
    }
  });

  $('overlayNoteInput').addEventListener('change', (e) => {
    const current = store.state.currentDraw?.[0];
    if (current) store.updateHistoryNote(current.id, e.target.value);
  });

  $('overlayFontUpBtn').addEventListener('click', () => {
    const cur = store.state.settings?.stageFontScale || 'md';
    const idx = Math.min(FONT_SCALES.length - 1, FONT_SCALES.indexOf(cur) + 1);
    store.updateSettings({ stageFontScale: FONT_SCALES[idx] });
  });
  $('overlayFontDownBtn').addEventListener('click', () => {
    const cur = store.state.settings?.stageFontScale || 'md';
    const idx = Math.max(0, FONT_SCALES.indexOf(cur) - 1);
    store.updateSettings({ stageFontScale: FONT_SCALES[idx] });
  });

  // Bank view
  $('bankDeckSelect').addEventListener('change', (e) => {
    store.setActiveDeck(e.target.value);
  });
  $('bankSearchInput').addEventListener('input', (e) => {
    ui.bankSearch = e.target.value;
    renderBankView();
  });
  $('bankStatusFilter').addEventListener('change', (e) => {
    ui.bankStatus = e.target.value;
    renderBankView();
  });
  $('newDeckBtn').addEventListener('click', () => openDeckModal('create'));
  $('renameDeckBtn').addEventListener('click', () => openDeckModal('rename'));
  $('duplicateDeckBtn').addEventListener('click', () => {
    const copy = store.duplicateDeck(store.getActiveDeck().id);
    if (copy) showToast(`已複製題庫「${copy.name}」`, 'success');
  });
  $('deleteDeckBtn').addEventListener('click', () => {
    const deck = store.getActiveDeck();
    if (store.deleteDeck(deck.id)) {
      showToast(`已刪除題庫「${deck.name}」`);
    }
  });
  $('addQuestionBtn').addEventListener('click', () => openQuestionModal(null));
  $('bankResetDrawnBtn').addEventListener('click', () => {
    const count = store.resetDeckDrawn(store.getActiveDeck().id);
    showToast(`已將 ${count} 題重設為未抽`, 'success');
  });
  $('copyBankTsvBtn').addEventListener('click', () => {
    const tsv = questionsToTsv(store.getActiveDeck().questions);
    copyText(tsv, '已複製題庫為 Excel 格式，可直接貼入 Excel');
  });
  $('exportBankCsvBtn').addEventListener('click', () => {
    const deck = store.getActiveDeck();
    downloadTextFile(`${deck.name}.csv`, questionsToCsvBom(deck.questions), 'text/csv;charset=utf-8');
    showToast('已匯出 Excel CSV 檔案', 'success');
  });
  $('clearDeckQuestionsBtn').addEventListener('click', () => {
    const deck = store.getActiveDeck();
    const removed = store.clearDeckQuestions(deck.id);
    showToast(removed > 0 ? `已清空「${deck.name}」的 ${removed} 筆題目` : '此題庫目前已經是空的');
  });

  // Question modal
  $('closeQuestionModalBtn').addEventListener('click', closeQuestionModal);
  $('cancelQuestionModalBtn').addEventListener('click', closeQuestionModal);
  $('saveQuestionModalBtn').addEventListener('click', () => {
    const question = $('modalQuestionInput').value.trim();
    if (!question) {
      showToast('請輸入題目內容', 'error');
      return;
    }
    const payload = {
      question,
      answer: $('modalAnswerInput').value.trim(),
    };
    const deckId = store.getActiveDeck().id;
    if (ui.editingQuestionId) {
      store.updateQuestion(deckId, ui.editingQuestionId, payload);
      showToast('已更新題目', 'success');
    } else {
      store.addQuestion(deckId, payload);
      showToast('已新增題目', 'success');
    }
    closeQuestionModal();
  });

  // Deck modal
  $('closeDeckModalBtn').addEventListener('click', closeDeckModal);
  $('cancelDeckModalBtn').addEventListener('click', closeDeckModal);
  $('saveDeckModalBtn').addEventListener('click', () => {
    const name = $('modalDeckNameInput').value.trim();
    if (!name) {
      showToast('請輸入題庫名稱', 'error');
      return;
    }
    if (ui.deckModalMode === 'rename') {
      store.renameDeck(store.getActiveDeck().id, name);
      showToast('已更新題庫名稱', 'success');
    } else {
      store.createDeck(name);
      showToast(`已建立題庫「${name}」`, 'success');
    }
    closeDeckModal();
  });

  // Excel paste view
  const pasteBox = $('excelPasteInput');
  pasteBox.addEventListener('paste', (e) => {
    ui.pasteRawHtml = e.clipboardData?.getData('text/html') || '';
    setTimeout(() => refreshPastePreview({ autoDetect: true }), 0);
  });
  pasteBox.addEventListener('input', () => {
    ui.pasteRawHtml = '';
    refreshPastePreview({ autoDetect: true });
  });
  $('pasteHasHeaderCheck').addEventListener('change', () => refreshPastePreview({ autoDetect: false }));
  $('pasteStripNumCheck').addEventListener('change', () => refreshPastePreview({ autoDetect: false }));
  $('pasteImportMode').addEventListener('change', (e) => {
    $('pasteNewDeckName').classList.toggle('hidden', e.target.value !== 'newDeck');
  });
  $('pasteClipboardBtn').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        showToast('剪貼簿目前沒有文字內容', 'error');
        return;
      }
      pasteBox.value = text;
      ui.pasteRawHtml = '';
      refreshPastePreview({ autoDetect: true });
      showToast('已讀取剪貼簿內容', 'success');
    } catch {
      showToast('瀏覽器不允許自動讀取剪貼簿，請點輸入框直接按 Ctrl+V', 'error');
    }
  });
  $('loadSamplePasteBtn').addEventListener('click', () => {
    pasteBox.value = SAMPLE_EXCEL_TSV;
    ui.pasteRawHtml = '';
    refreshPastePreview({ autoDetect: true });
  });
  $('clearPasteBtn').addEventListener('click', () => {
    pasteBox.value = '';
    ui.pasteRawHtml = '';
    ui.pasteRows = [];
    ui.pasteMapping = [];
    refreshPastePreview({ autoDetect: false });
  });
  $('confirmImportBtn').addEventListener('click', () => {
    const hasHeader = $('pasteHasHeaderCheck').checked;
    const stripNumberPrefix = $('pasteStripNumCheck').checked;
    const deduplicate = $('pasteDedupeCheck').checked;
    const mode = $('pasteImportMode').value;
    const newDeckName = $('pasteNewDeckName').value.trim();

    const items = rowsToQuestions(ui.pasteRows, ui.pasteMapping, { hasHeader, stripNumberPrefix });
    if (items.length === 0) {
      showToast('沒有可匯入的題目，請確認「題目內容」欄位對應是否正確', 'error');
      return;
    }
    const result = store.importQuestions(items, {
      mode,
      deckId: store.getActiveDeck().id,
      newDeckName,
      deduplicate,
    });
    showToast(
      `成功匯入 ${result.added} 題至「${result.deck.name}」${result.skipped ? `（略過 ${result.skipped} 題重複）` : ''}`,
      'success'
    );
    pasteBox.value = '';
    ui.pasteRows = [];
    $('pastePreviewCard').classList.add('hidden');
    switchView('stage');
  });

  // History view
  $('copyHistoryTsvBtn').addEventListener('click', () => {
    copyText(historyToTsv(store.state.history), '已複製抽題紀錄，可直接貼回 Excel');
  });
  $('exportHistoryCsvBtn').addEventListener('click', () => {
    downloadTextFile('抽題紀錄.csv', historyToCsvBom(store.state.history), 'text/csv;charset=utf-8');
    showToast('已匯出抽題紀錄 CSV', 'success');
  });
  $('clearHistoryBtn').addEventListener('click', () => {
    store.clearHistory();
    showToast('已清空抽題紀錄');
  });

  // Sync view tabs
  document.querySelectorAll('[data-sync-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.syncTab;
      document.querySelectorAll('[data-sync-tab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.syncTab === target);
      });
      ['builtin', 'firebase', 'backup'].forEach((t) => {
        $(`syncTab-${t}`).classList.toggle('hidden', t !== target);
      });
    });
  });

  $('enableAutoSyncBtn').addEventListener('click', async () => {
    try {
      await syncManager.connectAutoServerSync();
      showToast('已開啟直接連結雲端同步', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  $('disconnectSyncBtn').addEventListener('click', () => {
    syncManager.disconnect();
    showToast('已切換為僅本機儲存');
  });
  $('copyShareUrlBtn').addEventListener('click', () => {
    const url = $('shareUrlInput').value;
    if (url) copyText(url, '已複製跨載具連線網址');
  });

  $('connectFirebaseBtn').addEventListener('click', async () => {
    try {
      const cfg = $('fbConfigInput').value;
      await syncManager.connectFirebase(cfg);
      showToast('已連線 Firebase 即時同步', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  $('disconnectFirebaseBtn').addEventListener('click', () => {
    syncManager.disconnect();
    showToast('已中斷 Firebase 同步');
  });
  $('fbIncludeInShareCheck').addEventListener('change', () => renderSyncView());

  $('exportBackupBtn').addEventListener('click', () => {
    const json = store.exportBackupJson();
    downloadTextFile(`quickdraw-backup-${new Date().toISOString().slice(0, 10)}.json`, json, 'application/json');
    showToast('已下載完整備份檔案', 'success');
  });
  $('importBackupInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      store.importBackupJson(text);
      showToast('備份還原成功', 'success');
      switchView('stage');
    } catch {
      showToast('備份檔格式錯誤，無法還原', 'error');
    }
    e.target.value = '';
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) {
      if (e.key === 'Escape') {
        document.activeElement.blur();
      }
      return;
    }

    if (e.key === 'Escape') {
      closeSidebar();
      closeQuestionModal();
      closeDeckModal();
      store.closeOverlay();
      return;
    }

    if (ui.activeView !== 'stage') return;
    if ($('questionModal').classList.contains('open') || $('deckModal').classList.contains('open')) return;

    if (e.code === 'Space') {
      e.preventDefault();
      if (store.state.overlayOpen ? !$('overlayNextBtn').disabled : !$('drawBtn').disabled) {
        handleDraw();
      }
    } else if (e.key === 'a' || e.key === 'A') {
      const first = store.state.currentDraw?.[0];
      if (first && store.state.overlayOpen && !store.state.settings?.questionOnly) {
        const revealed = store.toggleCurrentReveal(first.id);
        if (revealed) soundEngine.playReveal();
      }
    } else if (e.key === 'f' || e.key === 'F') {
      if (store.state.overlayOpen) {
        store.closeOverlay();
      } else {
        store.openOverlay();
      }
    }
  });
}

// Initialize App
store.subscribe(() => {
  renderAll();
});

bindEvents();
renderAll();
syncManager.initFromUrlOrSaved();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
