/**
 * 多載具雲端同步協調器
 * 支援三種模式：
 * 1. local: 僅本機離線儲存
 * 2. server: 內建 Node.js REST + SSE 即時同步（零設定，跨電腦/平板/手機即時同步）
 * 3. firebase: Firebase Firestore 即時同步（跨網際網路永久免費額度）
 */

import { FirebaseSyncAdapter, parseFirebaseConfig } from './firebase-adapter.js';
import { countTotalQuestions, createId } from './store.js';

const SYNC_META_KEY = 'quickdraw_sync_meta_v1';
export const DEFAULT_ROOM_CODE = 'MAIN';
const CONNECT_RETRY_DELAYS_MS = [3000, 5000, 8000, 12000, 15000];
const KEEP_ALIVE_INTERVAL_MS = 4 * 60 * 1000;

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  if (typeof AbortController === 'undefined') {
    return fetch(url, options);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export class SyncManager {
  constructor(store, options = {}) {
    this.store = store;
    this.clientId = this.getOrCreateClientId();
    this.onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : () => {};
    this.mode = 'local';
    this.status = 'local';
    this.roomCode = '';
    this.onlineCount = 1;
    this.lanUrls = [];
    this.firebaseConfig = null;
    this.syncDisabled = false;
    this.firebaseAdapter = null;
    this.eventSource = null;
    this.pushTimer = null;
    this.reconnectTimer = null;
    this.connectRetryTimer = null;
    this.connectRetryAttempt = 0;
    this.keepAliveTimer = null;
    this.reconnectAttempt = 0;
    this.pendingPush = false;
    this.isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

    this.loadMeta();

    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        this.isOnline = true;
        if (this.mode === 'server' && this.status !== 'connected') {
          this.connectAutoServerSync(this.roomCode || DEFAULT_ROOM_CODE).catch(() => {});
        } else if (this.mode !== 'local' && this.pendingPush) {
          this.flushPush();
        }
        this.emitStatus();
      });
      window.addEventListener('offline', () => {
        this.isOnline = false;
        this.emitStatus({ status: 'offline', message: '目前離線，變更已暫存本機' });
      });
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          if (this.mode === 'server' && this.status !== 'connected') {
            this.connectAutoServerSync(this.roomCode || DEFAULT_ROOM_CODE).catch(() => {});
          } else if (this.mode !== 'local' && this.pendingPush) {
            this.flushPush();
          }
        }
      });
    }
  }

  getOrCreateClientId() {
    try {
      const existing = localStorage.getItem('quickdraw_client_id');
      if (existing) return existing;
      const fresh = createId('dev');
      localStorage.setItem('quickdraw_client_id', fresh);
      return fresh;
    } catch {
      return createId('dev');
    }
  }

  loadMeta() {
    try {
      const raw = localStorage.getItem(SYNC_META_KEY);
      if (!raw) return;
      const meta = JSON.parse(raw);
      if (meta.mode) this.mode = meta.mode;
      if (meta.roomCode) this.roomCode = meta.roomCode;
      if (meta.firebaseConfig) this.firebaseConfig = meta.firebaseConfig;
      this.syncDisabled = Boolean(meta.syncDisabled);
    } catch {
      // ignore
    }
  }

  saveMeta() {
    try {
      localStorage.setItem(
        SYNC_META_KEY,
        JSON.stringify({
          mode: this.mode,
          roomCode: this.roomCode,
          firebaseConfig: this.firebaseConfig,
          syncDisabled: this.syncDisabled,
        })
      );
    } catch {
      // ignore
    }
  }

  emitStatus(extra = {}) {
    this.onStatusChange({
      mode: this.mode,
      status: extra.status || this.status,
      roomCode: this.roomCode,
      onlineCount: this.onlineCount,
      lanUrls: this.lanUrls,
      isOnline: this.isOnline,
      message: extra.message || '',
    });
  }

  async initFromUrlOrSaved() {
    // 檢查網址參數（可選 ?room= 與 #fb=BASE64_CONFIG），若無則優先讀取伺服器預設 Firebase 或直連共用工作區
    let urlRoom = '';
    let urlFbConfig = null;
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      urlRoom = (params.get('room') || '').trim().toUpperCase();

      if (window.location.hash && window.location.hash.includes('fb=')) {
        try {
          const hashParams = new URLSearchParams(window.location.hash.slice(1));
          const encoded = hashParams.get('fb');
          if (encoded) {
            const json = decodeURIComponent(escape(atob(encoded)));
            urlFbConfig = parseFirebaseConfig(json);
          }
        } catch {
          // ignore invalid hash
        }
      }
    }

    if (urlFbConfig) {
      this.fetchServerInfo().catch(() => null);
      await this.connectFirebase(urlFbConfig, urlRoom || DEFAULT_ROOM_CODE).catch(() => {});
      return;
    }

    if (this.syncDisabled && !urlRoom) {
      this.fetchServerInfo().catch(() => null);
      this.mode = 'local';
      this.status = 'local';
      this.emitStatus({ message: '僅本機儲存' });
      return;
    }

    const targetRoom = urlRoom || DEFAULT_ROOM_CODE;

    if (this.mode === 'firebase' && this.firebaseConfig) {
      this.fetchServerInfo().catch(() => null);
      await this.connectFirebase(this.firebaseConfig, this.roomCode || targetRoom).catch(() => {});
      return;
    }

    const serverInfo = await this.fetchServerInfo().catch(() => null);
    if (serverInfo?.firebaseConfig) {
      try {
        await this.connectFirebase(serverInfo.firebaseConfig, targetRoom);
        return;
      } catch {
        // 若網路或 Firebase 暫時無法連線，降回伺服器自動重試與本機模式
      }
    }

    try {
      await this.connectAutoServerSync(targetRoom);
    } catch (err) {
      if (err?.isStaticHost) {
        // 純靜態託管環境（如 Firebase Hosting）沒有 /api/rooms，降級為本機離線儲存
        this.mode = 'local';
        this.status = 'local';
        this.emitStatus({ message: '僅本機儲存' });
      } else {
        // Render 休眠喚醒中或暫時連線異常：先使用本機題庫，並在背景自動重試連線
        this.mode = 'server';
        this.roomCode = targetRoom;
        this.status = 'reconnecting';
        this.saveMeta();
        this.emitStatus({
          status: 'reconnecting',
          message: '雲端喚醒中…（本機題目可直接使用）',
        });
        this.scheduleConnectRetry(targetRoom);
      }
    }
  }

  async fetchServerInfo() {
    try {
      const res = await fetchWithTimeout('/api/server-info', {}, 4000);
      if (!res.ok) return null;
      const data = await res.json();
      if (Array.isArray(data.lanUrls)) {
        this.lanUrls = data.lanUrls;
        this.emitStatus();
      }
      const firebaseConfig = data.firebaseConfig ? parseFirebaseConfig(data.firebaseConfig) : null;
      return {
        lanUrls: Array.isArray(data.lanUrls) ? data.lanUrls : [],
        firebaseConfig,
      };
    } catch {
      // Static-only hosting (e.g. Firebase Hosting) won't have /api/server-info
      return null;
    }
  }

  schedulePush() {
    if (this.mode === 'local' || !this.roomCode) return;
    this.pendingPush = true;
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.flushPush();
    }, 150);
  }

  async flushPush() {
    if (!this.pendingPush || this.mode === 'local' || !this.roomCode) return;
    if (!this.isOnline) {
      this.emitStatus({ status: 'offline', message: '目前離線，變更已暫存本機' });
      return;
    }

    this.pendingPush = false;
    const state = this.store.state;

    try {
      if (this.mode === 'server') {
        const res = await fetchWithTimeout(`/api/rooms/${encodeURIComponent(this.roomCode)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: this.clientId,
            allowEmptyOverwrite: Boolean(this.store.lastMutationAllowEmpty),
            state,
          }),
        });
        if (!res.ok) {
          throw new Error(`同步失敗 (${res.status})`);
        }
        this.store.lastMutationAllowEmpty = false;
        const data = await res.json();
        if (data.state && typeof data.state.revision === 'number') {
          this.store.state.revision = data.state.revision;
          this.store.saveToStorage();
        }
        this.status = 'connected';
        this.emitStatus({ message: `雲端即時同步中 · ${this.onlineCount} 台在線` });
      } else if (this.mode === 'firebase' && this.firebaseAdapter) {
        await this.firebaseAdapter.pushState(state, {
          allowEmptyOverwrite: Boolean(this.store.lastMutationAllowEmpty),
        });
        this.store.lastMutationAllowEmpty = false;
        this.status = 'connected';
        this.emitStatus({ message: `Firebase 即時同步中 (${this.roomCode})` });
      }
    } catch {
      this.pendingPush = true;
      this.emitStatus({ status: 'reconnecting', message: '雲端喚醒中…變更已暫存本機' });
      clearTimeout(this.pushTimer);
      this.pushTimer = setTimeout(() => {
        if (this.mode !== 'local' && this.pendingPush) {
          this.flushPush();
        }
      }, 4000);
    }
  }

  async connectAutoServerSync(rawCode = DEFAULT_ROOM_CODE) {
    const code = String(rawCode || DEFAULT_ROOM_CODE).trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(code)) {
      throw new Error('無效的同步空間代碼');
    }

    this.disconnect({ keepMode: true });
    this.status = 'connecting';
    this.emitStatus({ message: '正在連線雲端同步...' });

    let data = null;
    const getRes = await fetchWithTimeout(`/api/rooms/${encodeURIComponent(code)}`);
    if (getRes.status === 404) {
      const createRes = await fetchWithTimeout('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomCode: code,
          clientId: this.clientId,
          state: this.store.state,
        }),
      });
      const contentType = createRes.headers.get('content-type') || '';
      if (
        createRes.status === 404 ||
        createRes.status === 405 ||
        (createRes.ok && !contentType.includes('application/json'))
      ) {
        const err = new Error('靜態託管環境無同步後端');
        err.isStaticHost = true;
        throw err;
      }
      if (!createRes.ok) {
        throw new Error(`無法建立雲端同步空間 (${createRes.status})`);
      }
      data = await createRes.json();
    } else if (getRes.ok) {
      const contentType = getRes.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        const err = new Error('靜態託管環境無同步後端');
        err.isStaticHost = true;
        throw err;
      }
      data = await getRes.json();
      const localCount = countTotalQuestions(this.store.state);
      const remoteCount = countTotalQuestions(data.state);
      if (data.state && (remoteCount > 0 || localCount === 0)) {
        this.store.applyRemoteState(data.state, { force: true });
      } else if (localCount > 0 && remoteCount === 0) {
        const putRes = await fetchWithTimeout(`/api/rooms/${encodeURIComponent(code)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: this.clientId,
            state: this.store.state,
          }),
        });
        if (putRes.ok) {
          data = await putRes.json();
          if (data.state && typeof data.state.revision === 'number') {
            this.store.state.revision = data.state.revision;
            this.store.saveToStorage();
          }
        }
      }
    } else {
      throw new Error(`無法連線至同步伺服器 (${getRes.status})`);
    }

    this.connectRetryAttempt = 0;
    clearTimeout(this.connectRetryTimer);
    this.mode = 'server';
    this.roomCode = code;
    this.syncDisabled = false;
    this.onlineCount = data?.onlineCount || 1;
    this.saveMeta();
    this.updateBrowserUrl(code === DEFAULT_ROOM_CODE ? '' : code);
    this.openServerStream(code);
    this.startKeepAlive();
    return data;
  }

  scheduleConnectRetry(roomCode) {
    clearTimeout(this.connectRetryTimer);
    const idx = Math.min(this.connectRetryAttempt, CONNECT_RETRY_DELAYS_MS.length - 1);
    const delay = CONNECT_RETRY_DELAYS_MS[idx];
    this.connectRetryAttempt++;
    this.connectRetryTimer = setTimeout(() => {
      if (this.mode === 'server' && this.status !== 'connected') {
        this.connectAutoServerSync(roomCode).catch(() => {});
      }
    }, delay);
    this.connectRetryTimer.unref?.();
  }

  startKeepAlive() {
    clearInterval(this.keepAliveTimer);
    if (typeof fetch !== 'function') return;
    this.keepAliveTimer = setInterval(() => {
      if (this.mode !== 'server') return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      fetch('/api/health').catch(() => {});
    }, KEEP_ALIVE_INTERVAL_MS);
    this.keepAliveTimer.unref?.();
  }

  openServerStream(code) {
    if (typeof EventSource === 'undefined') return;
    if (this.eventSource) {
      this.eventSource.close();
    }

    const es = new EventSource(`/api/rooms/${encodeURIComponent(code)}/stream`);
    this.eventSource = es;

    es.addEventListener('connected', (ev) => {
      this.reconnectAttempt = 0;
      try {
        const data = JSON.parse(ev.data);
        this.onlineCount = data.onlineCount || 1;
        const localCount = countTotalQuestions(this.store.state);
        const remoteCount = countTotalQuestions(data.state);
        if ((!data.state || remoteCount === 0) && localCount > 0) {
          // 伺服器冷重啟後自動從本機補回題庫
          this.pendingPush = true;
          this.flushPush();
        } else if (data.state && !this.pendingPush) {
          this.store.applyRemoteState(data.state);
        }
      } catch {
        // ignore
      }
      this.status = 'connected';
      this.emitStatus({ message: `雲端即時同步中 · ${this.onlineCount} 台在線` });
      if (this.pendingPush) this.flushPush();
    });

    es.addEventListener('presence', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        this.onlineCount = data.onlineCount || 1;
        this.emitStatus({ message: `雲端即時同步中 · ${this.onlineCount} 台在線` });
      } catch {
        // ignore
      }
    });

    es.addEventListener('state', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (typeof data.onlineCount === 'number') {
          this.onlineCount = data.onlineCount;
        }
        if (data.state && data.state.clientId !== this.clientId) {
          const localCount = countTotalQuestions(this.store.state);
          const remoteCount = countTotalQuestions(data.state);
          if (localCount > 0 && remoteCount === 0 && !data.state.explicitClear) {
            // 遠端傳來非預期空白狀態，保留本機題庫並協助還原雲端
            this.pendingPush = true;
            this.flushPush();
          } else {
            this.store.applyRemoteState(data.state);
          }
        }
        this.emitStatus({ message: `雲端即時同步中 · ${this.onlineCount} 台在線` });
      } catch {
        // ignore
      }
    });

    es.onerror = () => {
      if (this.mode !== 'server' || this.roomCode !== code) return;
      es.close();
      this.eventSource = null;
      this.status = 'reconnecting';
      this.emitStatus({ status: 'reconnecting', message: '連線中斷，正在自動重連...' });
      const delay = Math.min(15000, 1000 * Math.pow(2, this.reconnectAttempt++));
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => {
        if (this.mode === 'server' && this.roomCode === code) {
          this.openServerStream(code);
        }
      }, delay);
    };
  }

  async connectFirebase(configInput, rawRoomCode = DEFAULT_ROOM_CODE) {
    const config = typeof configInput === 'string' ? parseFirebaseConfig(configInput) : configInput;
    if (!config) {
      throw new Error('Firebase 設定格式無效，請貼上含 apiKey 與 projectId 的設定物件');
    }
    const code = String(rawRoomCode || DEFAULT_ROOM_CODE).trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(code)) {
      throw new Error('無效的同步空間代碼');
    }

    this.disconnect({ keepMode: true });
    this.mode = 'firebase';
    this.roomCode = code;
    this.firebaseConfig = config;
    this.syncDisabled = false;
    this.saveMeta();

    this.firebaseAdapter = new FirebaseSyncAdapter({
      config,
      roomCode: code,
      clientId: this.clientId,
      onRemoteState: (remoteState, opts) => {
        this.store.applyRemoteState(remoteState, opts);
      },
      onStatusChange: (info) => {
        this.status = info.status;
        this.emitStatus(info);
      },
    });

    await this.firebaseAdapter.connect(this.store.state);
    this.updateBrowserUrl(code === DEFAULT_ROOM_CODE ? '' : code);
  }

  disconnect({ keepMode = false } = {}) {
    clearTimeout(this.pushTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.connectRetryTimer);
    clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (this.firebaseAdapter) {
      this.firebaseAdapter.disconnect();
      this.firebaseAdapter = null;
    }
    if (!keepMode) {
      this.mode = 'local';
      this.status = 'local';
      this.roomCode = '';
      this.onlineCount = 1;
      this.syncDisabled = true;
      this.saveMeta();
      this.updateBrowserUrl('');
      this.emitStatus({ message: '僅本機儲存' });
    }
  }

  updateBrowserUrl(roomCode) {
    if (typeof window === 'undefined' || !window.history?.replaceState) return;
    try {
      const url = new URL(window.location.href);
      if (roomCode && roomCode !== DEFAULT_ROOM_CODE) {
        url.searchParams.set('room', roomCode);
      } else {
        url.searchParams.delete('room');
      }
      window.history.replaceState({}, '', url.toString());
    } catch {
      // ignore
    }
  }

  /**
   * 產生給手機/平板開啟的直接分享連結（若目前為 localhost 且偵測到區網 IP，優先提供區網連結）
   */
  getShareUrl({ includeFirebaseConfig = false } = {}) {
    if (typeof window === 'undefined') return '';
    const current = new URL(window.location.href);
    const isLocalhost = ['localhost', '127.0.0.1', '::1'].includes(current.hostname);
    let baseOrigin = current.origin;

    if (isLocalhost && this.mode === 'server' && this.lanUrls.length > 0) {
      baseOrigin = this.lanUrls[0];
    }

    const share = new URL(baseOrigin + current.pathname);
    if (this.roomCode && this.roomCode !== DEFAULT_ROOM_CODE) {
      share.searchParams.set('room', this.roomCode);
    }

    if (includeFirebaseConfig && this.mode === 'firebase' && this.firebaseConfig) {
      try {
        const json = JSON.stringify(this.firebaseConfig);
        const b64 = btoa(unescape(encodeURIComponent(json)));
        share.hash = `fb=${b64}`;
      } catch {
        // ignore
      }
    }

    return share.toString();
  }
}
