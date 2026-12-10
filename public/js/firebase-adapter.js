/**
 * Firebase Firestore 跨網際網路即時同步轉接器
 * 當使用者填入 firebaseConfig 後，動態載入官方 Firebase 11 ESM SDK
 * 並以 drawRooms/{roomCode} 文件進行多載具即時同步
 */

import { countTotalQuestions } from './store.js';

const FIREBASE_VERSION = '11.6.0';
const FIREBASE_APP_URL = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`;
const FIREBASE_FIRESTORE_URL = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-firestore.js`;

/**
 * 解析使用者貼上的 Firebase 設定（支援物件、純 JSON 或 JS const firebaseConfig = { ... } 片段）
 */
export function parseFirebaseConfig(rawInput) {
  if (rawInput && typeof rawInput === 'object' && rawInput.projectId && rawInput.apiKey) {
    return rawInput;
  }
  const text = String(rawInput || '').trim();
  if (!text) return null;

  // 先嘗試純 JSON
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && parsed.projectId && parsed.apiKey) {
      return parsed;
    }
  } catch {
    // Fallback to JS object extraction
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;

  let objText = text.slice(start, end + 1);
  // 去掉單行與多行註解
  objText = objText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
  // 幫無引號 key 加上雙引號，單引號轉雙引號，去掉尾隨逗號
  objText = objText
    .replace(/([{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)\s*:/g, '$1"$2":')
    .replace(/'([^'\\]*(\\.[^'\\]*)*)'/g, '"$1"')
    .replace(/,\s*([}\]])/g, '$1');

  try {
    const parsed = JSON.parse(objText);
    if (parsed && typeof parsed === 'object' && parsed.projectId && parsed.apiKey) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export class FirebaseSyncAdapter {
  constructor({ config, roomCode, clientId, onRemoteState, onStatusChange }) {
    this.config = config;
    this.roomCode = String(roomCode || '').trim().toUpperCase();
    this.clientId = clientId;
    this.onRemoteState = onRemoteState;
    this.onStatusChange = onStatusChange;
    this.unsubscribe = null;
    this.db = null;
    this.firestoreMod = null;
    this.docRef = null;
    this.lastPushedRevision = 0;
    this.lastRemoteRevision = 0;
    this.lastRemoteQuestionCount = 0;
  }

  async connect(initialLocalState) {
    this.onStatusChange?.({ mode: 'firebase', status: 'connecting', message: '正在連線至 Firebase...' });

    const [appMod, fsMod] = await Promise.all([
      import(FIREBASE_APP_URL),
      import(FIREBASE_FIRESTORE_URL),
    ]);

    const appName = `quickdraw_${this.config.projectId}`;
    const existingApp = appMod.getApps().find((a) => a.name === appName);
    const app = existingApp || appMod.initializeApp(this.config, appName);

    this.firestoreMod = fsMod;
    try {
      this.db = typeof fsMod.initializeFirestore === 'function'
        ? fsMod.initializeFirestore(app, { experimentalForceLongPolling: true })
        : fsMod.getFirestore(app);
    } catch {
      this.db = fsMod.getFirestore(app);
    }
    this.docRef = fsMod.doc(this.db, 'drawRooms', this.roomCode);

    // 先讀取一次遠端文件：若遠端為空而本機有題庫則上傳；若遠端有題庫則同步至本機
    try {
      const snap = await fsMod.getDoc(this.docRef);
      if (!snap.exists()) {
        await this.pushState(initialLocalState);
      } else {
        const data = snap.data();
        this.lastRemoteRevision = Math.max(this.lastRemoteRevision, Number(data?.revision) || 0);
        let parsed = null;
        if (typeof data?.payload === 'string') {
          try {
            parsed = JSON.parse(data.payload);
            parsed.revision = Number(data.revision) || parsed.revision || 1;
            parsed.updatedAt = data.updatedAt || parsed.updatedAt;
          } catch {
            parsed = null;
          }
        }
        const remoteCount = countTotalQuestions(parsed);
        const localCount = countTotalQuestions(initialLocalState);
        this.lastRemoteQuestionCount = remoteCount;

        if (remoteCount === 0 && localCount > 0) {
          await this.pushState(initialLocalState);
        } else if (parsed && (remoteCount > 0 || localCount === 0)) {
          this.onRemoteState?.(parsed, { force: true });
        }
      }
    } catch (err) {
      const rawMsg = err?.message || '';
      let friendlyMessage = `Firebase 連線失敗：${rawMsg || '請檢查設定或網路'}`;
      if (err?.code === 'unavailable' || /offline/i.test(rawMsg)) {
        friendlyMessage =
          '無法連上 Firestore：請確認已在 Firebase Console 建立 (default) 資料庫、發佈規則，且網路未封鎖 Google Firestore。';
      } else if (err?.code === 'permission-denied') {
        friendlyMessage =
          'Firestore 權限被拒：請確認已在 Firebase Console「規則 (Rules)」貼上並發佈 firestore.rules。';
      }
      this.onStatusChange?.({
        mode: 'firebase',
        status: 'error',
        message: friendlyMessage,
      });
      throw new Error(friendlyMessage);
    }

    this.unsubscribe = fsMod.onSnapshot(
      this.docRef,
      (snapshot) => {
        if (!snapshot.exists()) return;
        this.handleDocData(snapshot.data());
      },
      (err) => {
        this.onStatusChange?.({
          mode: 'firebase',
          status: 'error',
          message: `Firebase 同步錯誤：${err?.message || '權限或網路異常'}`,
        });
      }
    );

    this.onStatusChange?.({
      mode: 'firebase',
      status: 'connected',
      roomCode: this.roomCode,
      message: `Firebase 即時同步中 (${this.roomCode})`,
    });
  }

  handleDocData(data) {
    if (!data || typeof data.payload !== 'string') return;
    this.lastRemoteRevision = Math.max(this.lastRemoteRevision, Number(data.revision) || 0);
    if (data.clientId === this.clientId && data.revision === this.lastPushedRevision) {
      return;
    }
    try {
      const parsed = JSON.parse(data.payload);
      parsed.revision = Number(data.revision) || parsed.revision || 1;
      parsed.updatedAt = data.updatedAt || parsed.updatedAt;
      this.lastRemoteQuestionCount = countTotalQuestions(parsed);
      this.onRemoteState?.(parsed, { force: false });
    } catch {
      // Ignore malformed payload
    }
  }

  async pushState(state, { allowEmptyOverwrite = false } = {}) {
    if (!this.docRef || !this.firestoreMod) return;
    const incomingCount = countTotalQuestions(state);
    if (this.lastRemoteQuestionCount > 0 && incomingCount === 0 && !allowEmptyOverwrite) {
      return;
    }

    const rev = Math.max(1, Number(state.revision) || 1, this.lastRemoteRevision + 1);
    const payload = JSON.stringify({
      activeDeckId: state.activeDeckId,
      decks: state.decks,
      currentDraw: state.currentDraw,
      overlayOpen: Boolean(state.overlayOpen),
      history: state.history,
      settings: state.settings,
      revision: rev,
      updatedAt: state.updatedAt || new Date().toISOString(),
      explicitClear: Boolean(allowEmptyOverwrite && incomingCount === 0),
    });

    if (payload.length > 890000) {
      throw new Error('題庫資料超過 Firestore 單筆上限（約 900 KB），建議清理部分抽題紀錄或分開題庫。');
    }

    this.lastPushedRevision = rev;
    this.lastRemoteRevision = rev;
    this.lastRemoteQuestionCount = incomingCount;
    await this.firestoreMod.setDoc(this.docRef, {
      roomCode: this.roomCode,
      revision: rev,
      updatedAt: new Date().toISOString(),
      clientId: this.clientId,
      payload,
    });
  }

  disconnect() {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.docRef = null;
    this.db = null;
  }
}
