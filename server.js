import express from 'express';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import ffmpegPath from 'ffmpeg-static';
import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const scrypt = promisify(scryptCallback);
const dataDir = path.join(__dirname, '.data');
const adminFile = path.join(dataDir, 'admin.json');
const encryptionKeyFile = path.join(dataDir, 'data-encryption.key');
const databaseFile = path.join(dataDir, 'records.sqlite');
const privateTempDir = path.join(dataDir, 'tmp');
const driveTokenFile = path.join(dataDir, 'drive-token.json');
const driveStateFile = path.join(dataDir, 'drive-sync-state.json');
const sessionCookie = 'baum_admin_session';
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const sessions = new Map();
let adminAccount;
let db;
let dataEncryptionKey;
let driveTokens = null;
let driveSyncState = { status: 'disconnected', lastSyncAt: null, message: 'Google Drive 연결이 필요합니다.' };
const oauthStates = new Map();
let driveSyncPromise = Promise.resolve();
const allowedExtensions = new Set(['.mp3', '.mp4', '.mpeg', '.mpga', '.m4a', '.wav', '.webm', '.ogg', '.oga', '.opus', '.aac', '.flac']);
const upload = multer({
  storage: multer.diskStorage({
    destination: privateTempDir,
    filename(_req, _file, callback) {
      callback(null, `baum-audio-${randomUUID()}`);
    },
  }),
  limits: { files: 1 },
  fileFilter(_req, file, callback) {
    const extension = path.extname(file.originalname).toLowerCase();
    if (!allowedExtensions.has(extension)) {
      callback(new Error('MP3, MP4, M4A, WAV 또는 WebM 녹음 파일을 올려주세요.'));
      return;
    }
    callback(null, true);
  },
});

const transcriptionLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: '요청이 잠시 많습니다. 한 시간 뒤 다시 시도해 주세요.' },
});

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '8mb' }));

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = await scrypt(password, salt, 64);
  return { salt, hash: hash.toString('hex') };
}

async function saveAdminAccount(account) {
  const tempFile = `${adminFile}.tmp`;
  await writeFile(tempFile, JSON.stringify(account), { mode: 0o600 });
  const { rename, chmod } = await import('node:fs/promises');
  await rename(tempFile, adminFile);
  await chmod(adminFile, 0o600);
  adminAccount = account;
}

async function initializeAdminAccount() {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  await mkdir(privateTempDir, { recursive: true, mode: 0o700 });
  await chmod(privateTempDir, 0o700);
  try {
    adminAccount = JSON.parse(await readFile(adminFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const credential = await hashPassword('1234');
    await saveAdminAccount({ username: 'admin', ...credential, mustChangePassword: true });
    console.warn('초기 관리자 계정이 준비되었습니다. 첫 로그인 후 반드시 비밀번호를 변경하세요.');
  }
}

async function initializeEncryptionKey() {
  try {
    dataEncryptionKey = await readFile(encryptionKeyFile);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    dataEncryptionKey = randomBytes(32);
    try {
      await writeFile(encryptionKeyFile, dataEncryptionKey, { flag: 'wx', mode: 0o600 });
    } catch (writeError) {
      if (writeError.code !== 'EEXIST') throw writeError;
      dataEncryptionKey = await readFile(encryptionKeyFile);
    }
  }
  if (dataEncryptionKey.length !== 32) throw new Error('저장소 암호화 키 파일이 올바르지 않습니다.');
}

async function loadDriveState() {
  try {
    const wrapped = JSON.parse(await readFile(driveTokenFile, 'utf8'));
    driveTokens = decryptData(wrapped.payload);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      driveTokens = null;
      driveSyncState = { status: 'error', lastSyncAt: null, message: 'Drive 연결 정보를 읽지 못했어요. 다시 연결해 주세요.' };
    }
  }
  try { driveSyncState = { ...driveSyncState, ...JSON.parse(await readFile(driveStateFile, 'utf8')) }; } catch {}
}

async function persistDriveTokens(tokens) {
  const tempFile = `${driveTokenFile}.tmp`;
  await writeFile(tempFile, JSON.stringify({ payload: encryptData(tokens) }), { mode: 0o600 });
  const { rename } = await import('node:fs/promises');
  await rename(tempFile, driveTokenFile);
  await chmod(driveTokenFile, 0o600);
  driveTokens = tokens;
}

async function saveDriveSyncState(state) {
  driveSyncState = { ...driveSyncState, ...state };
  const tempFile = `${driveStateFile}.tmp`;
  await writeFile(tempFile, JSON.stringify(driveSyncState), { mode: 0o600 });
  const { rename } = await import('node:fs/promises');
  await rename(tempFile, driveStateFile);
  await chmod(driveStateFile, 0o600);
}

function driveConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

function googleRedirectUri(req) {
  return process.env.GOOGLE_REDIRECT_URI || `https://mwgtz5xka3p821jr.jitda.io/auth/google/callback`;
}

function dataKeyWrappingKey() {
  return Buffer.from(hkdfSync('sha256', Buffer.from(process.env.GOOGLE_CLIENT_SECRET || ''), Buffer.from('ba움기록-google-drive-backup'), Buffer.from('database-key-wrap-v1'), 32));
}

function wrapDataKey() {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dataKeyWrappingKey(), iv);
  const encrypted = Buffer.concat([cipher.update(dataEncryptionKey), cipher.final()]);
  return { version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), key: encrypted.toString('base64') };
}

function unwrapDataKey(envelope) {
  if (envelope?.version !== 1 || !envelope.iv || !envelope.tag || !envelope.key) throw new Error('백업 암호화 키 형식이 올바르지 않습니다.');
  const decipher = createDecipheriv('aes-256-gcm', dataKeyWrappingKey(), Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const key = Buffer.concat([decipher.update(Buffer.from(envelope.key, 'base64')), decipher.final()]);
  if (key.length !== 32) throw new Error('백업 암호화 키 길이가 올바르지 않습니다.');
  return key;
}

function googleQueryEscape(value) {
  return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
}

async function refreshGoogleAccessToken() {
  if (!driveTokens?.refresh_token) throw new Error('Google Drive 연결이 만료됐어요. 계정을 다시 연결해 주세요.');
  if (driveTokens.access_token && driveTokens.expires_at > Date.now() + 60_000) return driveTokens.access_token;
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: driveTokens.refresh_token, grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(20_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.access_token) {
    await saveDriveSyncState({ status: 'error', message: 'Google 인증이 만료됐어요. 계정을 다시 연결해 주세요.' });
    throw new Error('Google 인증이 만료됐어요. 계정을 다시 연결해 주세요.');
  }
  driveTokens = { ...driveTokens, access_token: result.access_token, expires_at: Date.now() + (result.expires_in || 3600) * 1000 };
  await persistDriveTokens(driveTokens);
  return driveTokens.access_token;
}

async function driveApi(url, options = {}) {
  const token = await refreshGoogleAccessToken();
  const response = await fetch(url, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) }, signal: options.signal || AbortSignal.timeout(60_000) });
  if (response.status === 401) {
    driveTokens = null;
    await rm(driveTokenFile, { force: true });
    throw new Error('Google Drive 권한이 만료됐어요. 계정을 다시 연결해 주세요.');
  }
  return response;
}

async function driveListFiles(query, fields = 'files(id,name,mimeType,modifiedTime,size)') {
  const url = new URL('https://www.googleapis.com/drive/v3/files');
  url.searchParams.set('q', query);
  url.searchParams.set('fields', fields);
  url.searchParams.set('pageSize', '100');
  const response = await driveApi(url);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error('Google Drive 파일 목록을 가져오지 못했어요. Drive 권한을 확인해 주세요.');
  return body.files || [];
}

async function findOrCreateDriveFolder() {
  if (driveTokens.folder_id) return driveTokens.folder_id;
  const query = `name = '${googleQueryEscape('배움기록 백업')}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const existing = await driveListFiles(query);
  if (existing[0]?.id) {
    driveTokens = { ...driveTokens, folder_id: existing[0].id };
    await persistDriveTokens(driveTokens);
    return existing[0].id;
  }
  const response = await driveApi('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '배움기록 백업', mimeType: 'application/vnd.google-apps.folder' }),
  });
  const folder = await response.json().catch(() => ({}));
  if (!response.ok || !folder.id) throw new Error('Google Drive에 백업 폴더를 만들지 못했어요.');
  driveTokens = { ...driveTokens, folder_id: folder.id };
  await persistDriveTokens(driveTokens);
  return folder.id;
}

async function uploadDriveFile(folderId, name, mimeType, contents, existingId = null) {
  if (existingId) {
    const response = await driveApi(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingId)}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': mimeType }, body: contents });
    if (!response.ok) throw new Error('Google Drive 백업 파일을 갱신하지 못했어요.');
    return existingId;
  }
  const boundary = `baum_${randomUUID().replaceAll('-', '')}`;
  const metadata = JSON.stringify({ name, parents: [folderId], mimeType });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
    contents,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const response = await driveApi('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.id) throw new Error('Google Drive에 백업 파일을 만들지 못했어요.');
  return result.id;
}

async function downloadDriveFile(fileId) {
  const response = await driveApi(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`);
  if (!response.ok) throw new Error('Google Drive 백업을 내려받지 못했어요.');
  return Buffer.from(await response.arrayBuffer());
}

function packDriveBackup(databaseContents) {
  const magic = Buffer.from('BAUMDRIVE1');
  const keyEnvelope = Buffer.from(JSON.stringify(wrapDataKey()));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(keyEnvelope.length);
  return Buffer.concat([magic, length, keyEnvelope, databaseContents]);
}

function unpackDriveBackup(backup) {
  const magic = Buffer.from('BAUMDRIVE1');
  if (backup.length < magic.length + 4 || !backup.subarray(0, magic.length).equals(magic)) throw new Error('Drive 백업 파일 형식이 올바르지 않습니다.');
  const keyLength = backup.readUInt32BE(magic.length);
  const keyStart = magic.length + 4;
  const dataStart = keyStart + keyLength;
  if (dataStart >= backup.length) throw new Error('Drive 백업 내용이 손상되었습니다.');
  const envelope = JSON.parse(backup.subarray(keyStart, dataStart).toString('utf8'));
  return { key: unwrapDataKey(envelope), database: backup.subarray(dataStart) };
}

async function syncDatabaseToDrive({ restoreIfEmpty = false } = {}) {
  if (!driveTokens) throw new Error('먼저 Google Drive 계정을 연결해 주세요.');
  const folderId = await findOrCreateDriveFolder();
  const backups = await driveListFiles(`'${googleQueryEscape(folderId)}' in parents and name = '${googleQueryEscape('배움기록-암호화백업.baum')}' and trashed = false`);
  const localCounts = { records: db.prepare('SELECT COUNT(*) AS count FROM records').get().count, rubrics: db.prepare('SELECT COUNT(*) AS count FROM rubrics').get().count };
  let restored = false;
  if (restoreIfEmpty && backups[0]?.id) {
    const { key: restoredKey, database } = unpackDriveBackup(await downloadDriveFile(backups[0].id));
    const restoreFile = path.join(privateTempDir, `drive-restore-${randomUUID()}.sqlite`);
    await writeFile(restoreFile, database, { mode: 0o600 });
    let restoredDb;
    try {
      restoredDb = new Database(restoreFile, { readonly: true, fileMustExist: true });
      const remoteRecords = restoredDb.prepare('SELECT id,data FROM records').all().map(row => ({ id: row.id, data: decryptWithKey(row.data, restoredKey) }));
      const remoteRubrics = restoredDb.prepare('SELECT id,data FROM rubrics').all().map(row => ({ id: row.id, data: decryptWithKey(row.data, restoredKey) }));
      const merge = db.transaction(() => {
        const insertRecord = db.prepare('INSERT OR IGNORE INTO records (id, data) VALUES (?, ?)');
        const insertRubric = db.prepare('INSERT OR IGNORE INTO rubrics (id, data) VALUES (?, ?)');
        for (const record of remoteRecords) insertRecord.run(record.id, encryptData(record.data));
        for (const rubric of remoteRubrics) insertRubric.run(rubric.id, encryptData(rubric.data));
      });
      merge();
      restored = true;
    } finally {
      restoredDb?.close();
      await rm(restoreFile, { force: true }).catch(() => {});
    }
  }
  const checkpoint = db.pragma('wal_checkpoint(FULL)');
  if (checkpoint[0]?.busy) throw new Error('저장 중인 기록이 있어 동기화를 잠시 뒤 다시 시도해 주세요.');
  const snapshotPath = path.join(privateTempDir, `drive-backup-${randomUUID()}.sqlite`);
  try {
    await db.backup(snapshotPath);
    const dbContents = await readFile(snapshotPath);
    const packageContents = packDriveBackup(dbContents);
    const backupId = await uploadDriveFile(folderId, '배움기록-암호화백업.baum', 'application/octet-stream', packageContents, backups[0]?.id);
    driveTokens = { ...driveTokens, folder_id: folderId, backup_file_id: backupId };
    await persistDriveTokens(driveTokens);
    return { restored, records: db.prepare('SELECT COUNT(*) AS count FROM records').get().count, rubrics: db.prepare('SELECT COUNT(*) AS count FROM rubrics').get().count };
  } finally {
    await rm(snapshotPath, { force: true }).catch(() => {});
  }
}

function enqueueDriveSync(options = {}) {
  const task = driveSyncPromise.then(async () => {
    await saveDriveSyncState({ status: 'syncing', message: 'Google Drive에 암호화 백업을 저장하고 있어요.' });
    const result = await syncDatabaseToDrive(options);
    await saveDriveSyncState({ status: 'connected', lastSyncAt: new Date().toISOString(), message: result.restored ? `Drive 백업에서 복구했어요 · 기록 ${result.records}건, 평가 기준 ${result.rubrics}건` : `동기화 완료 · 기록 ${result.records}건, 평가 기준 ${result.rubrics}건` });
    return { ...driveSyncState, ...result };
  });
  driveSyncPromise = task.catch(async error => {
    await saveDriveSyncState({ status: driveTokens ? 'error' : 'disconnected', message: error.message || 'Google Drive 동기화에 실패했어요.' });
  });
  return task;
}

function scheduleDriveSync() {
  if (!driveTokens) return;
  clearTimeout(scheduleDriveSync.timer);
  scheduleDriveSync.timer = setTimeout(() => {
    enqueueDriveSync().catch(() => {});
  }, 1200);
}

function encryptData(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dataEncryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function decryptData(value) {
  const packed = Buffer.from(value, 'base64');
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(12, 28);
  const encrypted = packed.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', dataEncryptionKey, iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8'));
}

function decryptWithKey(value, key) {
  const packed = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8'));
}

function signedSessionId(id) {
  const signature = createHmac('sha256', adminAccount.salt).update(id).digest('hex');
  return `${id}.${signature}`;
}

function getSession(req) {
  const raw = req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(`${sessionCookie}=`))?.slice(sessionCookie.length + 1);
  if (!raw) return null;
  const [id, signature] = raw.split('.');
  if (!id || !signature) return null;
  const expected = createHmac('sha256', adminAccount.salt).update(id).digest();
  let provided;
  try { provided = Buffer.from(signature, 'hex'); } catch { return null; }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  const session = sessions.get(id);
  if (!session || session.expiresAt <= Date.now()) {
    sessions.delete(id);
    return null;
  }
  session.expiresAt = Date.now() + sessionLifetimeMs;
  return { id, session };
}

function setSessionCookie(res, req, id) {
  const secure = req.secure ? '; Secure' : '';
  // OAuth returns through a top-level cross-site GET; Lax sends the HttpOnly session cookie on that callback.
  res.setHeader('Set-Cookie', `${sessionCookie}=${signedSessionId(id)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(sessionLifetimeMs / 1000)}${secure}`);
}

function clearSessionCookie(res, req) {
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${sessionCookie}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

function requireLogin(req, res, next) {
  const auth = getSession(req);
  if (!auth) {
    if (req.path.startsWith('/api/')) {
      res.status(401).json({ error: '로그인이 필요해요.', redirect: '/' });
    } else {
      res.redirect('/');
    }
    return;
  }
  req.adminAuth = auth;
  next();
}

function requireChangedPassword(req, res, next) {
  if (adminAccount.mustChangePassword) {
    res.status(403).json({ error: '먼저 새 비밀번호를 설정해 주세요.', redirect: '/change-password' });
    return;
  }
  next();
}

const loginLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: '로그인 시도가 너무 많아요. 15분 뒤 다시 시도해 주세요.' },
});

app.get('/', (req, res) => {
  const auth = getSession(req);
  if (auth) {
    res.redirect(adminAccount.mustChangePassword ? '/change-password' : '/app');
    return;
  }
  res.sendFile(path.join(__dirname, 'login.html'));
});

app.get('/change-password', requireLogin, (_req, res) => {
  res.sendFile(path.join(__dirname, 'change-password.html'));
});

app.get('/app', requireLogin, requireChangedPassword, (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/__preview-bridge.js', (_req, res) => {
  res.sendFile(path.join(__dirname, '__preview-bridge.js'));
});

app.get('/api/auth/status', (req, res) => {
  const auth = getSession(req);
  res.json({ authenticated: Boolean(auth), mustChangePassword: Boolean(auth && adminAccount.mustChangePassword) });
});

app.post('/api/login', loginLimit, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  let valid = false;
  if (username === adminAccount.username && password.length <= 256) {
    const candidate = await scrypt(password, adminAccount.salt, 64);
    const expected = Buffer.from(adminAccount.hash, 'hex');
    valid = candidate.length === expected.length && timingSafeEqual(candidate, expected);
  }
  if (!valid) {
    res.status(401).json({ error: '계정 또는 비밀번호를 확인해 주세요.' });
    return;
  }
  const id = randomBytes(32).toString('hex');
  sessions.set(id, { expiresAt: Date.now() + sessionLifetimeMs });
  setSessionCookie(res, req, id);
  res.json({ redirect: adminAccount.mustChangePassword ? '/change-password' : '/app' });
});

app.post('/api/change-password', requireLogin, async (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password.length < 12 || password.length > 256) {
    res.status(400).json({ error: '새 비밀번호는 12자 이상으로 설정해 주세요.' });
    return;
  }
  if (password === '1234') {
    res.status(400).json({ error: '초기 비밀번호와 다른 비밀번호를 설정해 주세요.' });
    return;
  }
  const credential = await hashPassword(password);
  await saveAdminAccount({ username: adminAccount.username, ...credential, mustChangePassword: false });
  sessions.clear();
  const id = randomBytes(32).toString('hex');
  sessions.set(id, { expiresAt: Date.now() + sessionLifetimeMs });
  setSessionCookie(res, req, id);
  res.json({ redirect: '/app' });
});

app.post('/api/logout', requireLogin, (req, res) => {
  sessions.delete(req.adminAuth.id);
  clearSessionCookie(res, req);
  res.json({ redirect: '/' });
});

app.get('/auth/google', requireLogin, requireChangedPassword, (req, res) => {
  if (!driveConfigured()) {
    res.redirect('/app?drive=not-configured');
    return;
  }
  const state = randomBytes(32).toString('hex');
  oauthStates.set(state, { sessionId: req.adminAuth.id, expiresAt: Date.now() + 10 * 60 * 1000 });
  const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authorization.searchParams.set('client_id', process.env.GOOGLE_CLIENT_ID);
  authorization.searchParams.set('redirect_uri', googleRedirectUri(req));
  authorization.searchParams.set('response_type', 'code');
  authorization.searchParams.set('scope', 'openid email https://www.googleapis.com/auth/drive.file');
  authorization.searchParams.set('access_type', 'offline');
  authorization.searchParams.set('prompt', 'consent');
  authorization.searchParams.set('include_granted_scopes', 'true');
  authorization.searchParams.set('state', state);
  res.redirect(authorization.toString());
});

app.get('/auth/google/callback', async (req, res) => {
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const pending = oauthStates.get(state);
  oauthStates.delete(state);
  const session = getSession(req);
  if (!pending || pending.expiresAt <= Date.now() || !session || pending.sessionId !== session.id) {
    await saveDriveSyncState({ status: 'error', message: 'Google 인증 후 세션을 확인하지 못했어요. 로그인한 뒤 Drive 연결을 다시 눌러주세요.' });
    res.redirect('/app?drive=connection-expired');
    return;
  }
  if (req.query.error || typeof req.query.code !== 'string') {
    await saveDriveSyncState({ status: driveTokens ? 'connected' : 'disconnected', message: 'Google Drive 권한 승인이 취소되었어요. 연결하려면 다시 승인해 주세요.' });
    res.redirect('/app?drive=cancelled');
    return;
  }
  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: req.query.code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: googleRedirectUri(req), grant_type: 'authorization_code' }),
      signal: AbortSignal.timeout(20_000),
    });
    const tokenResult = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenResult.access_token) throw new Error('Google 계정 인증을 완료하지 못했어요. OAuth 설정을 확인해 주세요.');
    const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${tokenResult.access_token}` }, signal: AbortSignal.timeout(20_000) });
    const profile = await profileResponse.json().catch(() => ({}));
    if (!profileResponse.ok || !profile.email) throw new Error('Google 계정 정보를 확인하지 못했어요.');
    const sameGoogleAccount = driveTokens?.email === profile.email;
    driveTokens = {
      access_token: tokenResult.access_token,
      refresh_token: tokenResult.refresh_token || (sameGoogleAccount ? driveTokens?.refresh_token : null),
      expires_at: Date.now() + (tokenResult.expires_in || 3600) * 1000,
      email: profile.email,
      folder_id: sameGoogleAccount ? driveTokens?.folder_id || null : null,
    };
    if (!driveTokens.refresh_token) throw new Error('장기 동기화 권한을 받지 못했어요. Google 계정을 다시 연결해 주세요.');
    await persistDriveTokens(driveTokens);
    await saveDriveSyncState({ status: 'connected', email: profile.email, message: 'Google Drive 백업을 준비하고 있어요.' });
    await enqueueDriveSync({ restoreIfEmpty: true });
    res.redirect('/app?drive=connected');
  } catch (error) {
    await saveDriveSyncState({ status: driveTokens ? 'error' : 'disconnected', email: driveTokens?.email || '', message: error.message || 'Google Drive 연결에 실패했어요.' });
    res.redirect('/app?drive=error');
  }
});

app.get('/api/drive/status', requireLogin, requireChangedPassword, (_req, res) => {
  res.json({ configured: driveConfigured(), connected: Boolean(driveTokens?.refresh_token), email: driveTokens?.email || driveSyncState.email || '', status: driveSyncState.status, lastSyncAt: driveSyncState.lastSyncAt, message: driveSyncState.message, redirectUri: driveConfigured() ? googleRedirectUri(_req) : '' });
});

app.post('/api/drive/sync', requireLogin, requireChangedPassword, async (_req, res) => {
  try {
    res.json(await enqueueDriveSync());
  } catch (error) {
    await saveDriveSyncState({ status: driveTokens ? 'error' : 'disconnected', message: error.message || 'Google Drive 동기화에 실패했어요.' });
    res.status(502).json({ error: driveSyncState.message });
  }
});

app.post('/api/drive/disconnect', requireLogin, requireChangedPassword, async (_req, res) => {
  if (driveTokens?.refresh_token) {
    fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: driveTokens.refresh_token }), signal: AbortSignal.timeout(10_000) }).catch(() => {});
  }
  driveTokens = null;
  await rm(driveTokenFile, { force: true });
  await saveDriveSyncState({ status: 'disconnected', email: '', lastSyncAt: driveSyncState.lastSyncAt, message: 'Google Drive 연결을 해제했어요. Drive 백업 파일은 그대로 남아 있습니다.' });
  res.json(driveSyncState);
});

async function initializeDatabase() {
  db = new Database(databaseFile);
  await chmod(databaseFile, 0o600);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS records (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS rubrics (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function cleanText(value, maxLength = 2000) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function cleanRecord(input, id = randomUUID()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const record = {
    id: cleanText(input.id, 80) || id,
    student: cleanText(input.student, 30),
    gender: cleanText(input.gender, 40) || '미기록',
    date: cleanText(input.date, 10),
    category: cleanText(input.category, 30),
    place: cleanText(input.place, 200),
    title: cleanText(input.title, 300),
    observation: cleanText(input.observation, 50000),
    transcript: cleanText(input.transcript, 100000),
    support: cleanText(input.support, 20000),
    followup: cleanText(input.followup, 20000),
    status: input.status === 'pending' ? 'pending' : 'done',
  };
  if (!record.student || !/^\d{4}-\d{2}-\d{2}$/.test(record.date) || !categoriesForServer.has(record.category) || !record.title || !record.observation) return null;
  return record;
}

const categoriesForServer = new Set(['교과 지도', '생활 지도', '평가', '상담', '기타']);

function cleanRubric(input, id = randomUUID()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const rubric = {
    id: cleanText(input.id, 80) || id,
    subject: cleanText(input.subject, 100),
    title: cleanText(input.title, 500),
    standard: cleanText(input.standard, 10000),
    scale: cleanText(input.scale, 10000),
  };
  if (!rubric.subject || !rubric.title) return null;
  return rubric;
}

function readRecords() {
  return db.prepare('SELECT data FROM records ORDER BY created_at DESC').all().map(row => decryptData(row.data)).sort((a,b)=>b.date.localeCompare(a.date));
}
function readRubrics() {
  return db.prepare('SELECT data FROM rubrics ORDER BY created_at DESC').all().map(row => decryptData(row.data));
}

app.get('/api/records', requireLogin, requireChangedPassword, (_req, res) => {
  res.json({ records: readRecords() });
});

app.post('/api/records', requireLogin, requireChangedPassword, (req, res) => {
  const record = cleanRecord(req.body);
  if (!record) {
    res.status(400).json({ error: '학생 번호, 날짜, 기록 유형, 제목, 관찰 내용을 확인해 주세요.' });
    return;
  }
  db.prepare('INSERT INTO records (id, data) VALUES (?, ?)')
    .run(record.id, encryptData(record));
  scheduleDriveSync();
  res.status(201).json({ record });
});

app.patch('/api/records/:id', requireLogin, requireChangedPassword, (req, res) => {
  if (!['pending', 'done'].includes(req.body?.status)) {
    res.status(400).json({ error: '기록 상태를 확인해 주세요.' });
    return;
  }
  const row = db.prepare('SELECT data FROM records WHERE id = ?').get(req.params.id);
  if (!row) {
    res.status(404).json({ error: '기록을 찾을 수 없습니다.' });
    return;
  }
  const record = { ...decryptData(row.data), status: req.body.status };
  db.prepare('UPDATE records SET data = ? WHERE id = ?')
    .run(encryptData(record), req.params.id);
  scheduleDriveSync();
  res.json({ record });
});

app.delete('/api/records/:id', requireLogin, requireChangedPassword, (req, res) => {
  const result = db.prepare('DELETE FROM records WHERE id = ?').run(req.params.id);
  if (!result.changes) {
    res.status(404).json({ error: '기록을 찾을 수 없습니다.' });
    return;
  }
  scheduleDriveSync();
  res.status(204).end();
});

app.get('/api/rubrics', requireLogin, requireChangedPassword, (_req, res) => {
  res.json({ rubrics: readRubrics() });
});

app.post('/api/rubrics', requireLogin, requireChangedPassword, (req, res) => {
  const rubric = cleanRubric(req.body);
  if (!rubric) {
    res.status(400).json({ error: '교과와 평가 항목을 입력해 주세요.' });
    return;
  }
  db.prepare('INSERT INTO rubrics (id, data) VALUES (?, ?)')
    .run(rubric.id, encryptData(rubric));
  scheduleDriveSync();
  res.status(201).json({ rubric });
});

app.post('/api/migrate-local-data', requireLogin, requireChangedPassword, (req, res) => {
  const { records = [], rubrics = [] } = req.body || {};
  if (!Array.isArray(records) || !Array.isArray(rubrics) || records.length > 10000 || rubrics.length > 2000) {
    res.status(400).json({ error: '이전할 자료 형식을 확인해 주세요.' });
    return;
  }
  if (db.prepare('SELECT COUNT(*) AS count FROM records').get().count || db.prepare('SELECT COUNT(*) AS count FROM rubrics').get().count) {
    res.status(409).json({ error: '서버에 이미 자료가 있어 자동 이전을 중단했어요.' });
    return;
  }
  const cleanRecords = records.map(item => cleanRecord(item)).filter(Boolean);
  const cleanRubrics = rubrics.map(item => cleanRubric(item)).filter(Boolean);
  const transaction = db.transaction(() => {
    const saveRecord = db.prepare('INSERT OR IGNORE INTO records (id, data) VALUES (?, ?)');
    const saveRubric = db.prepare('INSERT OR IGNORE INTO rubrics (id, data) VALUES (?, ?)');
    for (const record of cleanRecords) saveRecord.run(record.id, encryptData(record));
    for (const rubric of cleanRubrics) saveRubric.run(rubric.id, encryptData(rubric));
  });
  transaction();
  scheduleDriveSync();
  res.json({ records: cleanRecords.length, rubrics: cleanRubrics.length });
});

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-4000); });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr || `ffmpeg exited with ${code}`)));
  });
}

async function transcribeChunk(filePath, originalName) {
  const form = new FormData();
  const audioBlob = new Blob([await readFile(filePath)], { type: 'audio/mpeg' });
  form.append('file', audioBlob, path.basename(originalName, path.extname(originalName)) + '.mp3');
  form.append('model', 'gpt-4o-mini-transcribe');
  form.append('language', 'ko');
  form.append('response_format', 'json');

  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(response.status === 429
      ? '전사 서비스 사용량이 많거나 한도에 도달했어요. 잠시 후 다시 시도해 주세요.'
      : '전사에 실패했어요. 파일 형식과 녹음 상태를 확인한 뒤 다시 시도해 주세요.');
    error.status = response.status === 429 ? 429 : 502;
    throw error;
  }
  if (typeof result.text !== 'string') throw new Error('전사 결과를 읽지 못했어요.');
  return result.text.trim();
}

app.post('/api/transcribe', requireLogin, requireChangedPassword, transcriptionLimit, upload.single('audio'), async (req, res) => {
  let workDir;
  if (!process.env.OPENAI_API_KEY) {
    if (req.file?.path) await rm(req.file.path, { force: true });
    res.status(503).json({ error: '전사 기능이 아직 설정되지 않았어요. 관리자에게 문의해 주세요.' });
    return;
  }
  if (!req.file) {
    res.status(400).json({ error: '녹음 파일을 선택해 주세요.' });
    return;
  }

  try {
    workDir = await mkdtemp(path.join(privateTempDir, 'transcribe-'));
    const outputPattern = path.join(workDir, 'part-%04d.mp3');
    await runFfmpeg([
      '-y', '-i', req.file.path, '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'libmp3lame', '-b:a', '48k', '-f', 'segment', '-segment_time', '480',
      '-reset_timestamps', '1', outputPattern,
    ]);
    const chunks = (await readdir(workDir)).filter(name => name.endsWith('.mp3')).sort();
    if (!chunks.length) {
      res.status(422).json({ error: '음성에서 전사할 내용을 찾지 못했어요.' });
      return;
    }
    const transcriptions = [];
    for (const chunk of chunks) {
      const text = await transcribeChunk(path.join(workDir, chunk), req.file.originalname);
      if (text) transcriptions.push(text);
    }
    const text = transcriptions.join('\n').trim();
    if (!text) {
      res.status(422).json({ error: '음성에서 전사할 내용을 찾지 못했어요.' });
      return;
    }
    res.json({ text, parts: chunks.length });
  } catch (error) {
    if (error.status) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    res.status(timedOut ? 504 : 502).json({
      error: timedOut ? '전사 처리 시간이 길어졌어요. 파일을 나눠 다시 시도해 주세요.' : '녹음 파일을 처리하지 못했어요. 파일 형식과 상태를 확인해 주세요.',
    });
  } finally {
    if (req.file?.path) await rm(req.file.path, { force: true }).catch(() => {});
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

app.use((error, _req, res, _next) => {
  if (error) {
    res.status(400).json({ error: error.message || '파일을 처리하지 못했어요.' });
  }
});

const cliPortIndex = process.argv.indexOf('--port');
const cliPort = cliPortIndex >= 0 ? Number(process.argv[cliPortIndex + 1]) : undefined;
const port = Number(process.env.PORT) || cliPort || 3000;

await initializeAdminAccount();
await initializeEncryptionKey();
await initializeDatabase();
await loadDriveState();
app.listen(port, '0.0.0.0', () => {
  console.log(`배움기록 서버가 ${port}번 포트에서 실행 중입니다.`);
});
