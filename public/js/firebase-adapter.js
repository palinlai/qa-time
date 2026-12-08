/**
 * Firebase Firestore 跨網際網路即時同步轉接器
 * 當使用者填入 firebaseConfig 後，動態載入官方 Firebase 11 ESM SDK
 * 並以 drawRooms/{roomCode} 文件進行多載具即時同步
 */

const FIREBASE_VERSION = '11.6.0';
const FIREBASE_APP_URL = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`;
const FIREBASE_FIRESTORE_URL = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-firestore.js`;

/**
 * 解析使用者貼上的 Firebase 設定（支援純 JSON 或 JS const firebaseConfig = { ... } 片段）
 */
export function parseFirebaseConfig(rawInput) {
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
    this.db = fsMod.getFirestore(app);
    this.docRef = fsMod.doc(this.db, 'drawRooms', this.roomCode);

    // 先讀取一次遠端文件，若不存在則初始化上傳本機題庫
    const snap = await fsMod.getDoc(this.docRef);
    if (!snap.exists()) {
      await this.pushState(initialLocalState, { allowEqualRevision: true });
    } else {
      const data = snap.data();
      this.handleDocData(data);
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
    if (data.clientId === this.clientId && data.revision === this.lastPushedRevision) {
      return;
    }
    try {
      const parsed = JSON.parse(data.payload);
      parsed.revision = Number(data.revision) || parsed.revision || 1;
      parsed.updatedAt = data.updatedAt || parsed.updatedAt;
      this.onRemoteState?.(parsed);
    } catch {
      // Ignore malformed payload
    }
  }

  async pushState(state) {
    if (!this.docRef || !this.firestoreMod) return;
    const rev = Math.max(1, Number(state.revision) || 1);
    const payload = JSON.stringify({
      activeDeckId: state.activeDeckId,
      decks: state.decks,
      currentDraw: state.currentDraw,
      overlayOpen: Boolean(state.overlayOpen),
      history: state.history,
      settings: state.settings,
      revision: rev,
      updatedAt: state.updatedAt || new Date().toISOString(),
    });

    if (payload.length > 890000) {
      throw new Error('題庫資料超過 Firestore 單筆上限（約 900 KB），建議清理部分抽題紀錄或分開題庫。');
    }

    this.lastPushedRevision = rev;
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
