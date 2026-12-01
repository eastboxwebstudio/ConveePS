import { all, first, run } from './db.js';

export interface VapidKeys {
  publicKey: string;
  privateKeyJwk: JsonWebKey;
  subject: string;
}

export interface PushSubscriptionRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushPayload {
  id?: string;
  title: string;
  body: string;
  category: 'red_alert' | 'medication_refuse' | 'inventory_restock' | 'appointment' | 'system';
  severity: 'critical' | 'warning' | 'info';
  patientId?: string | null;
  targetTab?: string | null;
  url?: string;
  tag?: string;
}

const subtle = globalThis.crypto.subtle;

function base64UrlEncode(data: Uint8Array | ArrayBuffer): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str: string): Uint8Array {
  const padding = '='.repeat((4 - (str.length % 4)) % 4);
  const base64 = (str + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

function concatUint8Arrays(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const res = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    res.set(a, offset);
    offset += a.length;
  }
  return res;
}

export async function getOrCreateVapidKeys(): Promise<VapidKeys> {
  const envPublic = process.env.VAPID_PUBLIC_KEY;
  const envPrivateJwk = process.env.VAPID_PRIVATE_KEY_JWK;
  const envSubject = process.env.VAPID_SUBJECT || 'mailto:admin@convee-carepulse.local';

  if (envPublic && envPrivateJwk) {
    try {
      return {
        publicKey: envPublic.trim(),
        privateKeyJwk: JSON.parse(envPrivateJwk),
        subject: envSubject,
      };
    } catch {
      // Fallback to DB config
    }
  }

  const existing = await first<{
    public_key: string;
    private_key_jwk: string;
    subject: string;
  }>("SELECT public_key, private_key_jwk, subject FROM push_config WHERE id = 'default'");

  if (existing) {
    return {
      publicKey: existing.public_key,
      privateKeyJwk: JSON.parse(existing.private_key_jwk),
      subject: existing.subject || envSubject,
    };
  }

  const keyPair = await subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );

  const rawPublic = await subtle.exportKey('raw', keyPair.publicKey);
  const privateJwk = await subtle.exportKey('jwk', keyPair.privateKey);
  const publicKey = base64UrlEncode(rawPublic);

  await run(
    "INSERT OR REPLACE INTO push_config (id, public_key, private_key_jwk, subject) VALUES ('default', ?, ?, ?)",
    [publicKey, JSON.stringify(privateJwk), envSubject]
  );

  return {
    publicKey,
    privateKeyJwk: privateJwk,
    subject: envSubject,
  };
}

async function createVapidJwt(audience: string, vapid: VapidKeys): Promise<string> {
  const enc = new TextEncoder();
  const header = base64UrlEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const claims = base64UrlEncode(
    enc.encode(
      JSON.stringify({
        aud: audience,
        exp,
        sub: vapid.subject,
      })
    )
  );
  const unsignedToken = `${header}.${claims}`;

  const privateKey = await subtle.importKey(
    'jwk',
    vapid.privateKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const signature = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    enc.encode(unsignedToken)
  );

  return `${unsignedToken}.${base64UrlEncode(signature)}`;
}

async function encryptWebPushPayload(
  payloadText: string,
  p256dhBase64Url: string,
  authBase64Url: string
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const uaPublicBytes = base64UrlDecode(p256dhBase64Url);
  const authSecretBytes = base64UrlDecode(authBase64Url);

  const uaPublicKey = await subtle.importKey(
    'raw',
    uaPublicBytes.buffer as ArrayBuffer,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const asKeyPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );

  const asPublicRaw = new Uint8Array(await subtle.exportKey('raw', asKeyPair.publicKey));
  const sharedSecret = await subtle.deriveBits(
    { name: 'ECDH', public: uaPublicKey },
    asKeyPair.privateKey,
    256
  );

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));

  const ikmKey = await subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveBits']);
  const keyInfo = concatUint8Arrays(enc.encode('WebPush: info\0'), uaPublicBytes, asPublicRaw);
  const ikmBits = await subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: authSecretBytes.buffer as ArrayBuffer,
      info: keyInfo.buffer as ArrayBuffer,
    },
    ikmKey,
    256
  );

  const prkKey = await subtle.importKey('raw', ikmBits, 'HKDF', false, ['deriveBits']);
  const cekInfo = enc.encode('Content-Encoding: aes128gcm\0');
  const cekBits = await subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: salt.buffer as ArrayBuffer,
      info: cekInfo.buffer as ArrayBuffer,
    },
    prkKey,
    128
  );

  const nonceInfo = enc.encode('Content-Encoding: nonce\0');
  const nonceBits = await subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: salt.buffer as ArrayBuffer,
      info: nonceInfo.buffer as ArrayBuffer,
    },
    prkKey,
    96
  );

  const aesKey = await subtle.importKey('raw', cekBits, 'AES-GCM', false, ['encrypt']);
  const plaintext = concatUint8Arrays(enc.encode(payloadText), new Uint8Array([0x02]));
  const encrypted = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv: nonceBits },
      aesKey,
      plaintext.buffer as ArrayBuffer
    )
  );

  const recordSize = new Uint8Array([0x00, 0x00, 0x10, 0x00]); // 4096
  const keyLen = new Uint8Array([asPublicRaw.length]);
  return concatUint8Arrays(salt, recordSize, keyLen, asPublicRaw, encrypted);
}

export async function sendWebPush(
  subscription: PushSubscriptionRow,
  payload: PushPayload,
  vapid: VapidKeys
): Promise<{ ok: boolean; status: number; expired: boolean }> {
  try {
    const endpointUrl = new URL(subscription.endpoint);
    const audience = `${endpointUrl.protocol}//${endpointUrl.host}`;
    const jwt = await createVapidJwt(audience, vapid);
    const body = await encryptWebPushPayload(
      JSON.stringify(payload),
      subscription.p256dh,
      subscription.auth
    );

    const res = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '86400',
        Urgency: payload.severity === 'critical' ? 'high' : 'normal',
      },
      body: body.buffer as ArrayBuffer,
    });

    const expired = res.status === 404 || res.status === 410;
    if (expired) {
      await run('DELETE FROM push_subscriptions WHERE endpoint = ?', [subscription.endpoint]).catch(() => {});
    }

    return { ok: res.ok, status: res.status, expired };
  } catch (err) {
    console.warn('Web Push delivery error:', err);
    return { ok: false, status: 0, expired: false };
  }
}

export async function createNotificationAndBroadcast(
  params: PushPayload & { createdByUserId?: string | null; onlyUserId?: string | null; idempotent?: boolean }
): Promise<{ notificationId: string; sent: number; failed: number }> {
  const notificationId = params.id || 'ntf_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);

  if (params.idempotent && params.id) {
    const existing = await first<{ id: string }>('SELECT id FROM notifications WHERE id = ?', [notificationId]).catch(() => null);
    if (existing) {
      return { notificationId, sent: 0, failed: 0 };
    }
  }

  await run(
    `INSERT INTO notifications (id, title, body, category, severity, patient_id, target_tab, created_by_user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    [
      notificationId,
      params.title,
      params.body,
      params.category,
      params.severity,
      params.patientId || null,
      params.targetTab || null,
      params.createdByUserId || null,
    ]
  );

  let sent = 0;
  let failed = 0;

  try {
    const subs = params.onlyUserId
      ? await all<PushSubscriptionRow>('SELECT * FROM push_subscriptions WHERE user_id = ?', [
          params.onlyUserId,
        ])
      : await all<PushSubscriptionRow>('SELECT * FROM push_subscriptions');

    if (subs.length > 0) {
      const vapid = await getOrCreateVapidKeys();
      const pushPayload: PushPayload = {
        id: notificationId,
        title: params.title,
        body: params.body,
        category: params.category,
        severity: params.severity,
        patientId: params.patientId || null,
        targetTab: params.targetTab || null,
        url: '/',
        tag: params.tag || `carepulse-${params.category}-${notificationId}`,
      };

      const results = await Promise.all(subs.map((sub) => sendWebPush(sub, pushPayload, vapid)));
      for (const r of results) {
        if (r.ok) sent++;
        else failed++;
      }
    }
  } catch (err) {
    console.warn('Broadcast Web Push error:', err);
  }

  return { notificationId, sent, failed };
}

export function getMalaysiaDates(): { todayMy: string; tomorrowMy: string } {
  const myNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const todayMy = myNow.toISOString().split('T')[0];
  const tomorrowMy = new Date(myNow.getTime() + 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  return { todayMy, tomorrowMy };
}

let lastTcaScanAt = 0;

export async function checkDueTcaReminders(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastTcaScanAt < 60_000) {
    return;
  }
  lastTcaScanAt = now;

  try {
    const { todayMy, tomorrowMy } = getMalaysiaDates();
    const rows = await all<{
      admission_id: string;
      patient_id: string;
      tca_date: string;
      tca_location?: string | null;
      tca_remarks?: string | null;
      full_name: string;
      room_bed?: string | null;
    }>(
      `SELECT a.id as admission_id, a.patient_id, a.tca_date, a.tca_location, a.tca_remarks,
              p.full_name, p.room_bed
       FROM admissions a
       JOIN patients p ON p.id = a.patient_id
       WHERE a.lifecycle_status = 'Active'
         AND p.status = 'Active'
         AND a.tca_date IN (?, ?)`,
      [todayMy, tomorrowMy]
    );

    for (const row of rows) {
      const isToday = row.tca_date === todayMy;
      const reminderId = `${isToday ? 'ntf_tca_0d' : 'ntf_tca_1d'}_${row.admission_id}_${row.tca_date}`;
      await createNotificationAndBroadcast({
        id: reminderId,
        idempotent: true,
        title: isToday
          ? `🚨 TCA HARI INI: ${row.full_name}${row.room_bed ? ` (${row.room_bed})` : ''}`
          : `🔔 TCA ESOK (1 Hari Lagi): ${row.full_name}${row.room_bed ? ` (${row.room_bed})` : ''}`,
        body: isToday
          ? `Temujanji hospital hari ini (${row.tca_date}) di ${row.tca_location || 'Hospital'}.${row.tca_remarks ? ` Catatan: ${row.tca_remarks}` : ''}`
          : `Temujanji hospital esok (${row.tca_date}) di ${row.tca_location || 'Hospital'}. Sila sediakan rekod DAPUD & bekalan ubat.`,
        category: 'appointment',
        severity: isToday ? 'critical' : 'warning',
        patientId: row.patient_id,
        targetTab: 'kanban',
        tag: `carepulse-tca-${row.admission_id}-${row.tca_date}-${isToday ? 'today' : 'tomorrow'}`,
      });
    }
  } catch (err) {
    console.warn('TCA reminder check skipped:', err);
  }
}
