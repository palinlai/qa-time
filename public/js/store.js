/**
 * 抽題大師核心狀態管理與隨機抽題引擎
 * 支援離線 LocalStorage、不重複/可重複抽題、放回題庫、歷史紀錄與多載具同步合併
 */

export const STORAGE_KEY = 'quickdraw_state_v1';
export const SNAPSHOT_KEY = 'quickdraw_last_nonempty_v1';

const LOCAL_ONLY_SETTINGS = new Set(['theme', 'soundEnabled']);

export function countTotalQuestions(state) {
  if (!state || !Array.isArray(state.decks)) return 0;
  return state.decks.reduce(
    (sum, d) => sum + (Array.isArray(d?.questions) ? d.questions.length : 0),
    0
  );
}

export function createId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * 使用加密亂數執行 Fisher-Yates 洗牌（可在 Node 與瀏覽器環境執行）
 */
export function secureShuffle(items) {
  const arr = items.slice();
  const len = arr.length;
  if (len <= 1) return arr;

  const hasCrypto = typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function';
  for (let i = len - 1; i > 0; i--) {
    let j;
    if (hasCrypto) {
      const buf = new Uint32Array(1);
      globalThis.crypto.getRandomValues(buf);
      j = buf[0] % (i + 1);
    } else {
      j = Math.floor(Math.random() * (i + 1));
    }
    const temp = arr[i];
    arr[i] = arr[j];
    arr[j] = temp;
  }
  return arr;
}

export function createStarterDecks() {
  const now = new Date().toISOString();
  return [
    {
      id: 'deck_default',
      name: '我的題庫',
      description: '',
      createdAt: now,
      updatedAt: now,
      pokeOrder: [],
      questions: [],
    },
  ];
}

export function ensurePokeOrder(deck) {
  if (!deck || !Array.isArray(deck.questions)) return [];
  const validIds = new Set(deck.questions.map((q) => q.id));
  const seen = new Set();
  const existing = Array.isArray(deck.pokeOrder) ? deck.pokeOrder : [];
  const next = [];

  for (const id of existing) {
    if (validIds.has(id) && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }

  const missing = [];
  for (const q of deck.questions) {
    if (!seen.has(q.id)) {
      seen.add(q.id);
      missing.push(q.id);
    }
  }

  if (missing.length > 0) {
    next.push(...secureShuffle(missing));
  }

  deck.pokeOrder = next;
  return next;
}

export function createDefaultState() {
  const decks = createStarterDecks();
  return {
    revision: 1,
    updatedAt: new Date().toISOString(),
    activeDeckId: decks[0].id,
    decks,
    currentDraw: [],
    overlayOpen: false,
    history: [],
    settings: {
      theme: 'light',
      soundEnabled: true,
      allowRepeat: false,
      questionOnly: false,
      drawCount: 1,
      stageFontScale: 'md',
    },
  };
}

export function normalizeQuestion(raw = {}) {
  return {
    id: String(raw.id || createId('q')),
    question: String(raw.question || '').trim(),
    answer: String(raw.answer || '').trim(),
    drawn: Boolean(raw.drawn),
    drawnCount: Number.isFinite(Number(raw.drawnCount)) ? Number(raw.drawnCount) : 0,
    starred: Boolean(raw.starred),
  };
}

export function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return createDefaultState();
  const base = createDefaultState();
  const decks = Array.isArray(raw.decks) && raw.decks.length > 0
    ? raw.decks.map((d) => {
        const questions = Array.isArray(d.questions)
          ? d.questions.map(normalizeQuestion).filter((q) => q.question.length > 0)
          : [];
        const deckObj = {
          id: String(d.id || createId('deck')),
          name: String(d.name || '未命名題庫').trim() || '未命名題庫',
          description: String(d.description || ''),
          createdAt: d.createdAt || base.updatedAt,
          updatedAt: d.updatedAt || base.updatedAt,
          pokeOrder: Array.isArray(d.pokeOrder) ? d.pokeOrder : [],
          questions,
        };
        ensurePokeOrder(deckObj);
        return deckObj;
      })
    : base.decks;

  const activeDeckId = decks.some((d) => d.id === raw.activeDeckId) ? raw.activeDeckId : decks[0].id;

  return {
    revision: Number.isFinite(Number(raw.revision)) ? Number(raw.revision) : 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    activeDeckId,
    decks,
    currentDraw: Array.isArray(raw.currentDraw) ? raw.currentDraw : [],
    overlayOpen: Boolean(raw.overlayOpen),
    history: Array.isArray(raw.history) ? raw.history.slice(0, 500) : [],
    settings: {
      ...base.settings,
      ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {}),
    },
  };
}

export class AppStore {
  constructor(options = {}) {
    this.storage = options.storage !== undefined
      ? options.storage
      : (typeof localStorage !== 'undefined' ? localStorage : null);
    this.listeners = new Set();
    this.onMutation = typeof options.onMutation === 'function' ? options.onMutation : null;
    this.lastMutationAllowEmpty = false;
    this.state = this.loadFromStorage();
  }

  loadFromStorage() {
    if (!this.storage) return createDefaultState();
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (!raw) return createDefaultState();
      const parsed = JSON.parse(raw);
      const state = normalizeState(parsed);

      // 自動清理尚未修改過的舊版預設題庫與測試殘留題庫（保留任何使用者自訂題庫或題目）
      const legacyDeckIds = new Set(['deck_starter_icebreaker', 'deck_starter_interview']);
      const legacyQRe = /^q_(ice|int)_\d+$/;
      const isLegacyOrTestDeck = (d) =>
        d.name === '台灣小百科' ||
        (legacyDeckIds.has(d.id) && d.questions.every((q) => legacyQRe.test(q.id)));

      if (state.decks.some(isLegacyOrTestDeck)) {
        const removedIds = new Set(state.decks.filter(isLegacyOrTestDeck).map((d) => d.id));
        const remainingDecks = state.decks.filter((d) => !isLegacyOrTestDeck(d));
        if (remainingDecks.length === 0) {
          const fresh = createDefaultState();
          fresh.settings = { ...fresh.settings, ...state.settings };
          this.storage.setItem(STORAGE_KEY, JSON.stringify(fresh));
          return fresh;
        }
        state.decks = remainingDecks;
        if (!remainingDecks.some((d) => d.id === state.activeDeckId)) {
          state.activeDeckId = remainingDecks[0].id;
        }
        state.currentDraw = state.currentDraw.filter(
          (c) => !removedIds.has(c.deckId) && c.deckName !== '台灣小百科'
        );
        if (state.currentDraw.length === 0) state.overlayOpen = false;
        state.history = state.history.filter(
          (h) => !removedIds.has(h.deckId) && h.deckName !== '台灣小百科'
        );
        this.storage.setItem(STORAGE_KEY, JSON.stringify(state));
      }

      return state;
    } catch {
      return createDefaultState();
    }
  }

  saveToStorage() {
    if (!this.storage) return;
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      const questionCount = countTotalQuestions(this.state);
      if (questionCount > 0) {
        this.storage.setItem(
          SNAPSHOT_KEY,
          JSON.stringify({
            savedAt: new Date().toISOString(),
            questionCount,
            state: this.state,
          })
        );
      }
    } catch {
      // Ignore storage quota errors
    }
  }

  getRecoverySnapshot() {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(SNAPSHOT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const state = parsed && parsed.state ? parsed.state : null;
      const questionCount = countTotalQuestions(state);
      if (questionCount <= 0) return null;
      return {
        savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
        questionCount,
        state,
      };
    } catch {
      return null;
    }
  }

  restoreRecoverySnapshot() {
    const snap = this.getRecoverySnapshot();
    if (!snap) return false;
    const normalized = normalizeState(snap.state);
    normalized.revision = Math.max(normalized.revision || 1, (this.state.revision || 0) + 1);
    normalized.updatedAt = new Date().toISOString();
    this.lastMutationAllowEmpty = false;
    this.state = normalized;
    this.emit({ local: true });
    return true;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(meta = { local: true }) {
    if (meta.local) {
      this.lastMutationAllowEmpty = Boolean(meta.allowEmpty && countTotalQuestions(this.state) === 0);
    }
    this.saveToStorage();
    for (const fn of this.listeners) {
      fn(this.state, meta);
    }
    if (meta.local && this.onMutation) {
      this.onMutation(this.state);
    }
  }

  touch() {
    this.state.revision = (Number(this.state.revision) || 0) + 1;
    this.state.updatedAt = new Date().toISOString();
  }

  getActiveDeck() {
    return this.state.decks.find((d) => d.id === this.state.activeDeckId) || this.state.decks[0];
  }

  setActiveDeck(deckId) {
    if (!this.state.decks.some((d) => d.id === deckId)) return false;
    this.state.activeDeckId = deckId;
    this.touch();
    this.emit();
    return true;
  }

  updateSettings(patch) {
    this.state.settings = { ...this.state.settings, ...patch };
    const keys = Object.keys(patch || {});
    const isLocalOnly = keys.length > 0 && keys.every((k) => LOCAL_ONLY_SETTINGS.has(k));
    if (isLocalOnly) {
      // 深淺色與音效屬本機操作偏好，不遞增遠端 revision 也避免空狀態誤推覆蓋雲端
      this.emit({ local: false });
      return;
    }
    this.touch();
    this.emit();
  }

  createDeck(name, description = '') {
    const cleanName = String(name || '').trim() || `新題庫 ${this.state.decks.length + 1}`;
    const now = new Date().toISOString();
    const deck = {
      id: createId('deck'),
      name: cleanName,
      description: String(description || ''),
      createdAt: now,
      updatedAt: now,
      pokeOrder: [],
      questions: [],
    };
    this.state.decks.push(deck);
    this.state.activeDeckId = deck.id;
    this.touch();
    this.emit();
    return deck;
  }

  renameDeck(deckId, newName) {
    const deck = this.state.decks.find((d) => d.id === deckId);
    if (!deck) return false;
    const clean = String(newName || '').trim();
    if (!clean) return false;
    deck.name = clean;
    deck.updatedAt = new Date().toISOString();
    this.touch();
    this.emit();
    return true;
  }

  duplicateDeck(deckId) {
    const src = this.state.decks.find((d) => d.id === deckId);
    if (!src) return null;
    const now = new Date().toISOString();
    const copyQuestions = src.questions.map((q) => ({
      ...q,
      id: createId('q'),
      drawn: false,
      drawnCount: 0,
    }));
    const copy = {
      id: createId('deck'),
      name: `${src.name} (副本)`,
      description: src.description,
      createdAt: now,
      updatedAt: now,
      pokeOrder: secureShuffle(copyQuestions.map((q) => q.id)),
      questions: copyQuestions,
    };
    this.state.decks.push(copy);
    this.state.activeDeckId = copy.id;
    this.touch();
    this.emit();
    return copy;
  }

  deleteDeck(deckId) {
    if (this.state.decks.length <= 1) return false;
    const idx = this.state.decks.findIndex((d) => d.id === deckId);
    if (idx < 0) return false;
    this.state.decks.splice(idx, 1);
    if (this.state.activeDeckId === deckId) {
      this.state.activeDeckId = this.state.decks[0].id;
      this.state.currentDraw = [];
    }
    this.touch();
    this.emit({ local: true, allowEmpty: true });
    return true;
  }

  addQuestion(deckId, questionInput) {
    const deck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    const q = normalizeQuestion(questionInput);
    if (!q.question) return null;
    deck.questions.push(q);
    ensurePokeOrder(deck);
    deck.updatedAt = new Date().toISOString();
    this.touch();
    this.emit();
    return q;
  }

  updateQuestion(deckId, questionId, patch) {
    const deck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    const q = deck.questions.find((item) => item.id === questionId);
    if (!q) return false;
    if (patch.question !== undefined) q.question = String(patch.question).trim();
    if (patch.answer !== undefined) q.answer = String(patch.answer).trim();
    if (patch.drawn !== undefined) q.drawn = Boolean(patch.drawn);
    if (patch.starred !== undefined) q.starred = Boolean(patch.starred);
    deck.updatedAt = new Date().toISOString();
    this.touch();
    this.emit();
    return true;
  }

  deleteQuestions(deckId, questionIds) {
    const deck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    const idSet = new Set(questionIds);
    const before = deck.questions.length;
    deck.questions = deck.questions.filter((q) => !idSet.has(q.id));
    if (deck.questions.length === before) return 0;
    ensurePokeOrder(deck);
    this.state.currentDraw = this.state.currentDraw.filter((item) => !idSet.has(item.questionId));
    if (this.state.currentDraw.length === 0) this.state.overlayOpen = false;
    deck.updatedAt = new Date().toISOString();
    this.touch();
    this.emit({ local: true, allowEmpty: true });
    return before - deck.questions.length;
  }

  clearDeckQuestions(deckId = this.state.activeDeckId) {
    const deck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    const removed = deck.questions.length;
    deck.questions = [];
    deck.pokeOrder = [];
    this.state.currentDraw = [];
    this.state.overlayOpen = false;
    deck.updatedAt = new Date().toISOString();
    this.touch();
    this.emit({ local: true, allowEmpty: true });
    return removed;
  }

  /**
   * 批次匯入題目
   * @param {Array} items - 解析後的題目陣列
   * @param {Object} options - { mode: 'append'|'replace'|'newDeck', deckId, newDeckName, deduplicate }
   */
  importQuestions(items, options = {}) {
    const {
      mode = 'append',
      deckId = this.state.activeDeckId,
      newDeckName = '',
      deduplicate = true,
    } = options;

    let targetDeck;
    if (mode === 'newDeck') {
      targetDeck = this.createDeck(newDeckName || `匯入題庫 ${new Date().toLocaleDateString('zh-TW')}`);
    } else {
      targetDeck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    }

    if (mode === 'replace') {
      targetDeck.questions = [];
      this.state.currentDraw = [];
    }

    const existingTexts = new Set(
      targetDeck.questions.map((q) => q.question.trim().toLowerCase())
    );

    let added = 0;
    let skipped = 0;
    for (const raw of items) {
      const q = normalizeQuestion(raw);
      if (!q.question) continue;
      const key = q.question.trim().toLowerCase();
      if (deduplicate && existingTexts.has(key)) {
        skipped++;
        continue;
      }
      existingTexts.add(key);
      targetDeck.questions.push(q);
      added++;
    }

    targetDeck.updatedAt = new Date().toISOString();
    ensurePokeOrder(targetDeck);
    this.state.activeDeckId = targetDeck.id;
    this.touch();
    this.emit();

    return { deck: targetDeck, added, skipped };
  }

  resetDeckDrawn(deckId = this.state.activeDeckId) {
    const deck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    let count = 0;
    for (const q of deck.questions) {
      if (q.drawn) {
        q.drawn = false;
        count++;
      }
    }
    deck.pokeOrder = secureShuffle(deck.questions.map((q) => q.id));
    this.state.currentDraw = [];
    this.state.overlayOpen = false;
    deck.updatedAt = new Date().toISOString();
    this.touch();
    this.emit();
    return count;
  }

  /**
   * 取得戳戳樂格子順序與題目清單（依 pokeOrder 排列）
   */
  getPokeSlots(deckId = this.state.activeDeckId) {
    const deck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    const order = ensurePokeOrder(deck);
    const byId = new Map(deck.questions.map((q) => [q.id, q]));
    const slots = [];
    let slotNumber = 1;
    for (const id of order) {
      const q = byId.get(id);
      if (!q) continue;
      slots.push({ slotNumber: slotNumber++, question: q });
    }
    return slots;
  }

  /**
   * 戳開指定戳戳樂格子
   */
  pokeQuestion(questionId, options = {}) {
    const {
      deckId = this.state.activeDeckId,
      slotNumber = null,
      allowRepeat = Boolean(this.state.settings.allowRepeat),
    } = options;

    const deck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    const q = deck.questions.find((item) => item.id === questionId);
    if (!q) {
      return { ok: false, reason: 'NOT_FOUND', drawn: [] };
    }

    const resolvedSlot = slotNumber || (ensurePokeOrder(deck).indexOf(q.id) + 1) || 1;
    const now = new Date().toISOString();

    if (!allowRepeat && q.drawn) {
      const existingHistory = this.state.history.find((h) => h.questionId === q.id && h.deckId === deck.id);
      const reviewEntry = {
        id: existingHistory?.id || createId('hist'),
        deckId: deck.id,
        deckName: deck.name,
        questionId: q.id,
        slotNumber: existingHistory?.slotNumber || resolvedSlot,
        question: q.question,
        answer: q.answer,
        note: existingHistory?.note || '',
        drawnAt: existingHistory?.drawnAt || now,
        revealed: false,
        isReview: true,
      };
      this.state.currentDraw = [reviewEntry];
      this.state.overlayOpen = true;
      this.touch();
      this.emit();
      return { ok: true, alreadyDrawn: true, drawn: this.state.currentDraw };
    }

    if (!allowRepeat) {
      q.drawn = true;
    }
    q.drawnCount = (q.drawnCount || 0) + 1;

    const historyEntry = {
      id: createId('hist'),
      deckId: deck.id,
      deckName: deck.name,
      questionId: q.id,
      slotNumber: resolvedSlot,
      question: q.question,
      answer: q.answer,
      note: '',
      drawnAt: now,
    };

    this.state.currentDraw = [{ ...historyEntry, revealed: false }];
    this.state.overlayOpen = true;
    this.state.history = [historyEntry, ...this.state.history].slice(0, 500);
    deck.updatedAt = now;
    this.touch();
    this.emit();

    return { ok: true, alreadyDrawn: false, drawn: this.state.currentDraw };
  }

  closeOverlay() {
    if (!this.state.overlayOpen) return;
    this.state.overlayOpen = false;
    this.touch();
    this.emit();
  }

  openOverlay() {
    if (this.state.currentDraw.length === 0) return false;
    this.state.overlayOpen = true;
    this.touch();
    this.emit();
    return true;
  }

  /**
   * 取得題目池統計
   */
  getPoolStats(deckId = this.state.activeDeckId, filter = {}) {
    const deck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    const { allowRepeat = false } = filter;
    const matching = deck.questions.slice();
    const remaining = allowRepeat ? matching : matching.filter((q) => !q.drawn);
    return {
      total: matching.length,
      remaining: remaining.length,
      drawn: matching.length - matching.filter((q) => !q.drawn).length,
      matching,
      candidates: remaining,
    };
  }

  /**
   * 隨機抽出 N 題
   */
  drawQuestions(options = {}) {
    const {
      deckId = this.state.activeDeckId,
      count = 1,
      allowRepeat = Boolean(this.state.settings.allowRepeat),
    } = options;

    const deck = this.state.decks.find((d) => d.id === deckId) || this.getActiveDeck();
    const stats = this.getPoolStats(deck.id, { allowRepeat });

    if (stats.total === 0) {
      return { ok: false, reason: 'EMPTY_POOL', drawn: [], remaining: 0, total: 0 };
    }
    if (!allowRepeat && stats.candidates.length === 0) {
      return { ok: false, reason: 'EXHAUSTED', drawn: [], remaining: 0, total: stats.total };
    }

    const slots = this.getPokeSlots(deck.id);
    const slotById = new Map(slots.map((s) => [s.question.id, s.slotNumber]));
    const pickCount = Math.min(Math.max(1, Number(count) || 1), stats.candidates.length);
    const shuffled = secureShuffle(stats.candidates);
    const picked = shuffled.slice(0, pickCount);
    const now = new Date().toISOString();

    const drawItems = picked.map((q) => {
      if (!allowRepeat) {
        q.drawn = true;
      }
      q.drawnCount = (q.drawnCount || 0) + 1;

      const historyEntry = {
        id: createId('hist'),
        deckId: deck.id,
        deckName: deck.name,
        questionId: q.id,
        slotNumber: slotById.get(q.id) || 1,
        question: q.question,
        answer: q.answer,
        note: '',
        drawnAt: now,
      };
      return historyEntry;
    });

    this.state.currentDraw = drawItems.map((entry) => ({
      ...entry,
      revealed: false,
    }));
    this.state.overlayOpen = true;
    this.state.history = [...drawItems, ...this.state.history].slice(0, 500);
    deck.updatedAt = now;
    this.touch();
    this.emit();

    const afterStats = this.getPoolStats(deck.id, { allowRepeat });
    return {
      ok: true,
      drawn: this.state.currentDraw,
      remaining: afterStats.remaining,
      total: afterStats.total,
    };
  }

  /**
   * 將目前抽出的題目放回未抽池（撤銷本次抽題）
   */
  returnToPool(questionIds) {
    const ids = Array.isArray(questionIds)
      ? questionIds
      : this.state.currentDraw.map((item) => item.questionId);
    if (ids.length === 0) return 0;

    const idSet = new Set(ids);
    const deck = this.getActiveDeck();
    let restored = 0;
    for (const q of deck.questions) {
      if (idSet.has(q.id) && q.drawn) {
        q.drawn = false;
        restored++;
      }
    }

    const currentHistoryIds = new Set(this.state.currentDraw.map((d) => d.id));
    this.state.currentDraw = this.state.currentDraw.filter((d) => !idSet.has(d.questionId));
    this.state.history = this.state.history.filter((h) => !currentHistoryIds.has(h.id));
    if (this.state.currentDraw.length === 0) {
      this.state.overlayOpen = false;
    }
    this.touch();
    this.emit();
    return restored;
  }

  toggleCurrentReveal(historyId) {
    const item = this.state.currentDraw.find((d) => d.id === historyId);
    if (!item) return false;
    item.revealed = !item.revealed;
    this.touch();
    this.emit();
    return item.revealed;
  }

  updateHistoryNote(historyId, note) {
    const entry = this.state.history.find((h) => h.id === historyId);
    if (entry) entry.note = String(note || '');
    const current = this.state.currentDraw.find((d) => d.id === historyId);
    if (current) current.note = String(note || '');
    this.touch();
    this.emit();
  }

  clearHistory() {
    this.state.history = [];
    this.touch();
    this.emit();
  }

  exportBackupJson() {
    return JSON.stringify(
      {
        app: 'QuickDraw Studio',
        version: 1,
        exportedAt: new Date().toISOString(),
        state: this.state,
      },
      null,
      2
    );
  }

  importBackupJson(jsonText) {
    const parsed = JSON.parse(jsonText);
    const candidate = parsed && parsed.state ? parsed.state : parsed;
    const normalized = normalizeState(candidate);
    normalized.revision = Math.max(normalized.revision || 1, (this.state.revision || 0) + 1);
    normalized.updatedAt = new Date().toISOString();
    this.state = normalized;
    this.emit();
    return this.state;
  }

  /**
   * 套用遠端同步狀態（防止舊版本或意外空白狀態覆蓋較新題庫）
   */
  applyRemoteState(remoteState, { force = false } = {}) {
    if (!remoteState || typeof remoteState !== 'object') return false;
    const localCount = countTotalQuestions(this.state);
    const remoteCount = countTotalQuestions(remoteState);
    if (localCount > 0 && remoteCount === 0 && !remoteState.explicitClear) {
      return false;
    }

    const incomingRev = Number(remoteState.revision) || 0;
    const localRev = Number(this.state.revision) || 0;

    if (!force && incomingRev < localRev) {
      return false;
    }
    if (!force && incomingRev === localRev && remoteState.updatedAt <= this.state.updatedAt) {
      return false;
    }

    const localTheme = this.state.settings?.theme;
    const localSound = this.state.settings?.soundEnabled;
    const next = normalizeState(remoteState);
    // 保留本機偏好的深淺色與音效開關
    if (localTheme) next.settings.theme = localTheme;
    if (typeof localSound === 'boolean') next.settings.soundEnabled = localSound;

    this.state = next;
    this.emit({ local: false });
    return true;
  }
}
