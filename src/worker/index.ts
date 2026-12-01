import crypto from 'node:crypto';
import {
  checkDueWorkerTcaReminders,
  createWorkerNotificationAndBroadcast,
  ensureNotificationTables,
  getMalaysiaDates,
  getOrCreateWorkerVapidKeys,
} from './push.js';

export interface Env {
  DB: any;
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  R2_BUCKET?: any;
  'convee-carepulse-assets'?: any;
  ENVIRONMENT: string;
  FACILITY_NAME: string;
  TIMEZONE: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY_JWK?: string;
  VAPID_SUBJECT?: string;
}

interface WorkerAuthUser {
  id: string;
  username: string;
  full_name: string;
  role: 'admin' | 'staff_nurse' | 'caregiver';
  status: 'active' | 'inactive';
  must_change_passcode: number;
}

const STANDARD_PERSONAL_ITEMS = [
  'Diaper',
  'Wet Tissue',
  'Tissue',
  'Underpad',
  'Adult Wipes',
  'Gloves',
  'Lotion / Cream',
  'Milk',
  'Dressing item',
  'Toiletries',
  'Shaver',
  'Tooth Brush',
  'Tube',
  'Snacking Food',
];

function jsonResponse(data: any, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    'Content-Type': 'application/json',
    ...extraHeaders,
  });
  return new Response(JSON.stringify(data), { status, headers });
}

function hashPasscode(passcode: string, salt: string): string {
  return crypto.pbkdf2Sync(passcode, salt, 10000, 32, 'sha256').toString('hex');
}

function generateSalt(): string {
  return crypto.randomBytes(16).toString('hex');
}

function extractToken(request: Request, url: URL, allowQueryToken = false): string | null {
  const authHeader = request.headers.get('authorization');
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (bearerToken) return bearerToken;

  const cookie = request.headers.get('cookie') || '';
  const cookieMatch = cookie.match(/(?:^|;\s*)convee_session=([^;]+)/);
  if (cookieMatch && cookieMatch[1]) {
    try {
      return decodeURIComponent(cookieMatch[1]);
    } catch {
      return cookieMatch[1];
    }
  }

  if (allowQueryToken) {
    const qToken = url.searchParams.get('token');
    if (qToken) return qToken;
  }

  return null;
}

async function getAuthUser(
  request: Request,
  env: Env,
  allowQueryToken = false
): Promise<WorkerAuthUser | null> {
  try {
    const url = new URL(request.url);
    const token = extractToken(request, url, allowQueryToken);
    if (!token) return null;

    const session: any = await env.DB.prepare(
      "SELECT user_id FROM sessions WHERE token = ? AND datetime(expires_at) > datetime('now')"
    )
      .bind(token)
      .first();

    if (!session) return null;

    const user: any = await env.DB.prepare(
      'SELECT id, username, full_name, role, status, must_change_passcode FROM users WHERE id = ?'
    )
      .bind(session.user_id)
      .first();

    if (!user || user.status !== 'active') return null;
    return user as WorkerAuthUser;
  } catch {
    return null;
  }
}

async function logWorkerAudit(
  db: any,
  actor: { id: string; full_name: string; role: string },
  action: string,
  targetEntity: string,
  targetId: string | null,
  details: string,
  ipAddress = ''
): Promise<void> {
  try {
    const id = 'aud_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    await db
      .prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_name, actor_role, action, target_entity, target_id, details, ip_address, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .bind(id, actor.id, actor.full_name, actor.role, action, targetEntity, targetId || null, details, ipAddress)
      .run();
  } catch (err) {
    console.warn('Worker audit log error:', err);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isHttps = url.protocol === 'https:';
    const clientIp = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '';

    // ==========================================
    // 1. AUTH: LOGIN
    // ==========================================
    if (url.pathname === '/api/auth/login' && request.method === 'POST') {
      try {
        const body: any = await request.json().catch(() => ({}));
        const { username, passcode } = body;

        if (!username || !passcode) {
          return jsonResponse({ error: 'Sila masukkan nama pengguna dan kata laluan.' }, 400);
        }

        const user: any = await env.DB.prepare(
          'SELECT * FROM users WHERE LOWER(username) = LOWER(?)'
        )
          .bind(String(username).trim())
          .first();

        if (!user) {
          return jsonResponse({ error: 'Nama pengguna atau kata laluan tidak sah.' }, 401);
        }

        if (user.status !== 'active') {
          return jsonResponse({ error: 'Akaun ini telah dinonaktifkan oleh Pentadbir.' }, 403);
        }

        const calculatedHash = hashPasscode(String(passcode), user.passcode_salt);
        if (calculatedHash !== user.passcode_hash) {
          return jsonResponse({ error: 'Nama pengguna atau kata laluan tidak sah.' }, 401);
        }

        const token = crypto.randomBytes(32).toString('hex');
        const sessionId = 'ses_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

        await env.DB.prepare('INSERT INTO sessions (id, user_id, token, expires_at) VALUES (?, ?, ?, ?)')
          .bind(sessionId, user.id, token, expiresAt)
          .run();

        await env.DB.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?")
          .bind(user.id)
          .run()
          .catch(() => {});

        await logWorkerAudit(
          env.DB,
          { id: user.id, full_name: user.full_name, role: user.role },
          'LOGIN',
          'users',
          user.id,
          `Pengguna ${user.username} (${user.role}) berjaya log masuk.`,
          clientIp
        );

        const cookieFlags = `convee_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${isHttps ? '; Secure' : ''}`;

        return jsonResponse(
          {
            success: true,
            token,
            user: {
              id: user.id,
              username: user.username,
              full_name: user.full_name,
              role: user.role,
              must_change_passcode: user.must_change_passcode,
            },
          },
          200,
          { 'Set-Cookie': cookieFlags }
        );
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Ralat pelayan semasa log masuk.' }, 500);
      }
    }

    // ==========================================
    // 1.1 AUTH: LOGOUT
    // ==========================================
    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      try {
        const token = extractToken(request, url);
        if (token) {
          await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run().catch(() => {});
        }
      } catch {}

      if (user) {
        await logWorkerAudit(
          env.DB,
          user,
          'LOGOUT',
          'users',
          user.id,
          `User ${user.username} logged out.`,
          clientIp
        );
      }

      const clearCookie = `convee_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${isHttps ? '; Secure' : ''}`;
      return jsonResponse(
        { success: true, message: 'Successfully logged out.' },
        200,
        { 'Set-Cookie': clearCookie }
      );
    }

    // ==========================================
    // 1.2 AUTH: ME
    // ==========================================
    if (url.pathname === '/api/auth/me' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }
      return jsonResponse({ user });
    }

    // ==========================================
    // 1.3 AUTH: CHANGE PASSCODE
    // ==========================================
    if (url.pathname === '/api/auth/change-passcode' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const { currentPasscode, newPasscode } = body;

        if (!newPasscode || String(newPasscode).length < 6) {
          return jsonResponse({ error: 'Kata laluan baru mestilah sekurang-kurangnya 6 aksara.' }, 400);
        }

        const row: any = await env.DB.prepare('SELECT passcode_hash, passcode_salt FROM users WHERE id = ?')
          .bind(user.id)
          .first();

        if (!row) {
          return jsonResponse({ error: 'Pengguna tidak dijumpai.' }, 404);
        }

        const currentHash = hashPasscode(String(currentPasscode || ''), row.passcode_salt);
        if (currentHash !== row.passcode_hash) {
          return jsonResponse({ error: 'Kata laluan semasa tidak tepat.' }, 400);
        }

        const newSalt = generateSalt();
        const newHash = hashPasscode(String(newPasscode), newSalt);

        await env.DB.prepare(
          "UPDATE users SET passcode_hash = ?, passcode_salt = ?, must_change_passcode = 0, updated_at = datetime('now') WHERE id = ?"
        )
          .bind(newHash, newSalt, user.id)
          .run();

        await logWorkerAudit(env.DB, user, 'CHANGE_PASSCODE', 'users', user.id, 'Menukar kata laluan persendirian.', clientIp);

        return jsonResponse({ success: true, message: 'Kata laluan berjaya dikemas kini.' });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mengemas kini kata laluan.' }, 500);
      }
    }

    // ==========================================
    // 2. API: DASHBOARD SUMMARY
    // ==========================================
    if (url.pathname === '/api/dashboard/summary' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const totalPatients =
          (await env.DB.prepare("SELECT COUNT(*) as count FROM patients WHERE status = 'Active'").first())?.count || 0;

        const maleCount =
          (
            await env.DB.prepare(
              "SELECT COUNT(*) as count FROM patients WHERE status = 'Active' AND zone = 'Zon Lelaki'"
            ).first()
          )?.count || 0;

        const femaleCount =
          (
            await env.DB.prepare(
              "SELECT COUNT(*) as count FROM patients WHERE status = 'Active' AND zone = 'Zon Perempuan'"
            ).first()
          )?.count || 0;

        const newAdmissions7d =
          (
            await env.DB.prepare(
              "SELECT COUNT(*) as count FROM admissions WHERE date(admission_date) >= date('now', '-7 days')"
            ).first()
          )?.count || 0;

        const dischargesTotal =
          (await env.DB.prepare('SELECT COUNT(*) as count FROM discharge_records').first())?.count || 0;

        const redAlertToday =
          (
            await env.DB.prepare(
              "SELECT COUNT(DISTINCT patient_id) as count FROM monitoring_records WHERE clinical_status = 'Red Alert' AND date(timestamp) = date('now')"
            ).first()
          )?.count || 0;

        const refuseMedsToday =
          (
            await env.DB.prepare(
              "SELECT COUNT(DISTINCT patient_id) as count FROM monitoring_records WHERE medication_intake = 'REFUSE' AND date(timestamp) = date('now')"
            ).first()
          )?.count || 0;

        const poorAppetiteToday =
          (
            await env.DB.prepare(
              "SELECT COUNT(DISTINCT patient_id) as count FROM monitoring_records WHERE appetite = 'POOR' AND date(timestamp) = date('now')"
            ).first()
          )?.count || 0;

        const amUpdatesToday =
          (
            await env.DB.prepare(
              "SELECT COUNT(*) as count FROM monitoring_records WHERE (shift LIKE 'Morning%' OR shift LIKE 'AM%') AND date(timestamp) = date('now')"
            ).first()
          )?.count || 0;

        const pmUpdatesToday =
          (
            await env.DB.prepare(
              "SELECT COUNT(*) as count FROM monitoring_records WHERE (shift LIKE 'Petang%' OR shift LIKE 'PM%') AND date(timestamp) = date('now')"
            ).first()
          )?.count || 0;

        const nightUpdatesToday =
          (
            await env.DB.prepare(
              "SELECT COUNT(*) as count FROM monitoring_records WHERE shift LIKE 'Night%' AND date(timestamp) = date('now')"
            ).first()
          )?.count || 0;

        const avgStay = await env.DB.prepare(
          "SELECT AVG(julianday('now') - julianday(admission_date)) as avg_days FROM admissions WHERE lifecycle_status = 'Active'"
        ).first();

        const recentActs =
          (
            await env.DB.prepare(`
              SELECT m.*, p.full_name as patient_name, p.mrn, p.zone, p.room_bed
              FROM monitoring_records m
              JOIN patients p ON m.patient_id = p.id
              ORDER BY m.timestamp DESC
              LIMIT 5
            `).all()
          )?.results || [];

        return jsonResponse({
          total_active_patients: totalPatients,
          male_zone_count: maleCount,
          female_zone_count: femaleCount,
          new_admissions_7d: newAdmissions7d,
          discharges_total: dischargesTotal,
          avg_length_of_stay: Math.round(avgStay?.avg_days || 0),
          alerts: {
            red_alert_today: redAlertToday,
            refuse_meds_today: refuseMedsToday,
            poor_appetite_today: poorAppetiteToday,
          },
          updates_today: {
            am_shift: amUpdatesToday,
            pm_shift: pmUpdatesToday,
            night_shift: nightUpdatesToday,
            total: amUpdatesToday + pmUpdatesToday + nightUpdatesToday,
          },
          recent_activities: recentActs,
        });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mendapatkan ringkasan papan pemuka.' }, 500);
      }
    }

    // ==========================================
    // 3. API: PATIENTS LIST (GET /api/patients)
    // ==========================================
    if (url.pathname === '/api/patients' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const zone = url.searchParams.get('zone');
        const status = url.searchParams.get('status');
        const kanban_stage = url.searchParams.get('kanban_stage');
        const search = url.searchParams.get('search');

        const buildQuery = (withEnhancedCols: boolean) => {
          let query = `
            SELECT p.*,
                   a.id as admission_id,
                   a.admission_number,
                   a.admission_date,
                   a.admission_time,
                   a.lifecycle_status,
                   a.kanban_stage,
                   ${withEnhancedCols ? 'a.tca_date, a.tca_location, a.tca_remarks,' : ''}
                   CAST(julianday(COALESCE(d.discharge_date, 'now')) - julianday(a.admission_date) AS INTEGER) as length_of_stay,
                   (SELECT clinical_status FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_clinical_status,
                   (SELECT blood_pressure FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_bp,
                   (SELECT pulse_rate FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_pulse,
                   (SELECT temperature FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_temp,
                   (SELECT spo2 FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_spo2,
                   (SELECT appetite FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_appetite,
                   (SELECT medication_intake FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_med_status,
                   (SELECT timestamp FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_monitoring_time
                   ${
                     withEnhancedCols
                       ? `, (SELECT nurse_advice FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_nurse_advice,
                          (SELECT diet_plan FROM monitoring_records WHERE patient_id = p.id ORDER BY timestamp DESC LIMIT 1) as latest_diet_plan`
                       : ''
                   }
            FROM patients p
            LEFT JOIN admissions a ON a.patient_id = p.id AND a.lifecycle_status = 'Active'
            LEFT JOIN discharge_records d ON d.admission_id = a.id
            WHERE 1=1
          `;
          const params: any[] = [];
          if (zone) {
            query += ' AND p.zone = ?';
            params.push(zone);
          }
          if (status) {
            query += ' AND p.status = ?';
            params.push(status);
          } else {
            query += " AND p.status = 'Active'";
          }
          if (kanban_stage) {
            query += ' AND a.kanban_stage = ?';
            params.push(kanban_stage);
          }
          if (search) {
            query += ' AND (p.full_name LIKE ? OR p.mrn LIKE ? OR p.room_bed LIKE ? OR p.primary_diagnosis LIKE ?)';
            const s = `%${search}%`;
            params.push(s, s, s, s);
          }
          query += ' ORDER BY p.room_bed ASC, p.created_at DESC';
          return { query, params };
        };

        let patients: any[] = [];
        try {
          const { query, params } = buildQuery(true);
          let stmt = env.DB.prepare(query);
          if (params.length > 0) stmt = stmt.bind(...params);
          patients = (await stmt.all())?.results || [];
        } catch {
          const { query, params } = buildQuery(false);
          let stmt = env.DB.prepare(query);
          if (params.length > 0) stmt = stmt.bind(...params);
          patients = (await stmt.all())?.results || [];
        }

        return jsonResponse({ patients });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal memuat senarai pesakit.' }, 500);
      }
    }

    // ==========================================
    // 3.1 API: PATIENT DETAILS (GET /api/patients/:id)
    // ==========================================
    const patientDetailMatch = url.pathname.match(/^\/api\/patients\/([^\/]+)$/);
    if (patientDetailMatch && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const patientId = patientDetailMatch[1];
        const patient = await env.DB.prepare('SELECT * FROM patients WHERE id = ?').bind(patientId).first();

        if (!patient) {
          return jsonResponse({ error: 'Rekod pesakit tidak dijumpai.' }, 404);
        }

        const { results: admissions } = await env.DB.prepare(
          `SELECT a.*, u.full_name as admitted_by_name
           FROM admissions a
           LEFT JOIN users u ON a.admitted_by = u.id
           WHERE a.patient_id = ?
           ORDER BY a.admission_date DESC`
        )
          .bind(patientId)
          .all();

        const { results: monitoring } = await env.DB.prepare(
          'SELECT * FROM monitoring_records WHERE patient_id = ? ORDER BY timestamp DESC'
        )
          .bind(patientId)
          .all();

        const discharge = await env.DB.prepare(
          `SELECT d.*, u.full_name as discharged_by_name
           FROM discharge_records d
           LEFT JOIN users u ON d.discharged_by = u.id
           WHERE d.patient_id = ?
           ORDER BY d.discharge_date DESC LIMIT 1`
        )
          .bind(patientId)
          .first();

        return jsonResponse({
          patient,
          admissions: admissions || [],
          monitoring: monitoring || [],
          discharge: discharge || undefined,
        });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal memuatkan butiran pesakit.' }, 500);
      }
    }

    // ==========================================
    // 3.2 API: CREATE PATIENT & ADMISSION (POST /api/patients)
    // ==========================================
    if (url.pathname === '/api/patients' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const {
          full_name,
          gender,
          age,
          date_of_birth,
          zone,
          room_bed,
          primary_diagnosis,
          prescribed_medications,
          follow_up_facility,
          emergency_contact_name,
          emergency_contact_phone,
          care_level,
          baseline_mobility,
          feeding_method,
          admission_date,
          admission_time,
          admission_remarks,
        } = body;

        if (!full_name || !gender || !zone || !primary_diagnosis) {
          return jsonResponse(
            { error: 'Sila lengkapkan nama pesakit, jantina, zon (lelaki/perempuan) dan diagnosis utama.' },
            400
          );
        }

        // Generate unique MRN & Admission Number avoiding collisions
        const countRecord = await env.DB.prepare('SELECT COUNT(*) as count FROM patients').first();
        let nextSeq = ((countRecord?.count as number) || 0) + 1;
        let mrn = `PT-${String(nextSeq).padStart(3, '0')}`;
        while (await env.DB.prepare('SELECT id FROM patients WHERE mrn = ?').bind(mrn).first()) {
          nextSeq += 1;
          mrn = `PT-${String(nextSeq).padStart(3, '0')}`;
        }

        let admNumber = `ADM-${new Date().getFullYear()}-${String(nextSeq).padStart(3, '0')}`;
        let admSeq = nextSeq;
        while (await env.DB.prepare('SELECT id FROM admissions WHERE admission_number = ?').bind(admNumber).first()) {
          admSeq += 1;
          admNumber = `ADM-${new Date().getFullYear()}-${String(admSeq).padStart(3, '0')}`;
        }

        const patientId = 'pt_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
        const admissionId = 'adm_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
        const admDate = admission_date || new Date().toISOString().split('T')[0];
        const admTime = admission_time || new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

        await env.DB.prepare(
          `INSERT INTO patients (
            id, mrn, full_name, gender, age, date_of_birth, zone, room_bed,
            primary_diagnosis, prescribed_medications, follow_up_facility,
            emergency_contact_name, emergency_contact_phone, care_level,
            baseline_mobility, feeding_method, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', datetime('now'), datetime('now'))`
        )
          .bind(
            patientId,
            mrn,
            String(full_name).trim(),
            gender,
            Number(age) || 0,
            date_of_birth || null,
            zone,
            room_bed || null,
            String(primary_diagnosis).trim(),
            prescribed_medications || null,
            follow_up_facility || null,
            emergency_contact_name || null,
            emergency_contact_phone || null,
            care_level || 'Partial Assist',
            baseline_mobility || 'Able to ambulate',
            feeding_method || 'Oral'
          )
          .run();

        await env.DB.prepare(
          `INSERT INTO admissions (
            id, patient_id, admission_number, admission_date, admission_time, zone, room_bed,
            admitted_by, lifecycle_status, kanban_stage, admission_remarks, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Active', 'New Admission', ?, datetime('now'), datetime('now'))`
        )
          .bind(
            admissionId,
            patientId,
            admNumber,
            admDate,
            admTime,
            zone,
            room_bed || null,
            user.id,
            admission_remarks || 'Pendaftaran kemasukan pesakit baru.'
          )
          .run();

        for (let i = 0; i < STANDARD_PERSONAL_ITEMS.length; i++) {
          try {
            const itemId = 'inv_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6);
            await env.DB.prepare(
              `INSERT INTO patient_inventory_items (
                id, patient_id, category, item_order, item_name, stock_balance, stock_necessity,
                restock_date, restock_qty, remark, created_at, updated_at
              ) VALUES (?, ?, 'personal', ?, ?, 'Cukup', 'NO', '', '', '', datetime('now'), datetime('now'))`
            )
              .bind(itemId, patientId, i + 1, STANDARD_PERSONAL_ITEMS[i])
              .run();
          } catch {}
        }

        if (prescribed_medications) {
          const medList = String(prescribed_medications)
            .split(/[,;\n]+/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);

          for (let i = 0; i < medList.length; i++) {
            try {
              const medId = 'inv_m_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6);
              await env.DB.prepare(
                `INSERT INTO patient_inventory_items (
                  id, patient_id, category, item_order, item_name, stock_balance, stock_necessity,
                  restock_date, restock_qty, remark, created_at, updated_at
                ) VALUES (?, ?, 'medication', ?, ?, '14 tab', 'NO', '', '', 'Mencukupi', datetime('now'), datetime('now'))`
              )
                .bind(medId, patientId, i + 1, medList[i])
                .run();
            } catch {}
          }
        }

        await logWorkerAudit(
          env.DB,
          user,
          'CREATE_PATIENT',
          'patients',
          patientId,
          `Mendaftarkan pesakit ${full_name} (${mrn}) di ${zone} - ${room_bed || 'Tanpa Katil'}.`,
          clientIp
        );

        return jsonResponse(
          {
            success: true,
            message: 'Pesakit berjaya didaftarkan.',
            patientId,
            mrn,
          },
          201
        );
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mendaftarkan pesakit baru.' }, 500);
      }
    }

    // ==========================================
    // 3.3 API: UPDATE PATIENT (PATCH /api/patients/:id)
    // ==========================================
    if (patientDetailMatch && request.method === 'PATCH') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const id = patientDetailMatch[1];
        const existing: any = await env.DB.prepare('SELECT * FROM patients WHERE id = ?').bind(id).first();
        if (!existing) {
          return jsonResponse({ error: 'Pesakit tidak dijumpai.' }, 404);
        }

        const body: any = await request.json().catch(() => ({}));
        const allowed = [
          'full_name',
          'gender',
          'age',
          'date_of_birth',
          'zone',
          'room_bed',
          'primary_diagnosis',
          'prescribed_medications',
          'follow_up_facility',
          'emergency_contact_name',
          'emergency_contact_phone',
          'care_level',
          'baseline_mobility',
          'feeding_method',
        ];
        const sets: string[] = [];
        const vals: any[] = [];
        for (const k of allowed) {
          if (body[k] !== undefined) {
            sets.push(`${k} = ?`);
            vals.push(k === 'age' ? Number(body[k]) : body[k]);
          }
        }
        if (sets.length === 0) {
          return jsonResponse({ error: 'Tiada medan untuk dikemas kini.' }, 400);
        }

        sets.push("updated_at = datetime('now')");
        vals.push(id);
        await env.DB.prepare(`UPDATE patients SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();

        if (body.zone || body.room_bed) {
          await env.DB.prepare(
            `UPDATE admissions SET zone = COALESCE(?, zone), room_bed = COALESCE(?, room_bed), updated_at = datetime('now')
             WHERE patient_id = ? AND lifecycle_status = 'Active'`
          )
            .bind(body.zone || null, body.room_bed || null, id)
            .run()
            .catch(() => {});
        }

        await logWorkerAudit(
          env.DB,
          user,
          'UPDATE_PATIENT',
          'patients',
          id,
          `Mengemas kini profil pesakit ${existing.full_name} (${existing.mrn}).`,
          clientIp
        );

        return jsonResponse({ success: true, message: 'Maklumat pesakit berjaya dikemaskini.' });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mengemaskini maklumat pesakit.' }, 500);
      }
    }

    // ==========================================
    // 4. API: CREATE MONITORING (POST /api/monitoring)
    // ==========================================
    if (url.pathname === '/api/monitoring' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const {
          admission_id,
          patient_id,
          shift,
          clinical_status,
          blood_pressure,
          pulse_rate,
          temperature,
          spo2,
          blood_sugar,
          pain_level,
          general_condition,
          consciousness,
          mobility_status,
          appetite,
          urine_output,
          urine_other,
          bowel_movement,
          medication_intake,
          hygiene_care,
          feeding_care,
          wound_dressing,
          repositioning,
          mobilisation,
          nursing_report,
          rehab_assessment,
          visitor_log,
          diet_plan,
          tube_has_ngt,
          tube_has_cbd,
          tube_type,
          tube_material,
          tube_replacement_date,
          tube_size,
          patient_behavior,
          attachment_image,
          nurse_advice,
        } = body;

        if (!patient_id || !shift) {
          return jsonResponse({ error: 'Sila pilih pesakit dan syif pemantauan.' }, 400);
        }

        const validShifts = [
          'Morning (7:00am-5:00pm)',
          'Petang (2:00pm-12:00am)',
          'Night (9:00pm-7:00am)',
          'AM (7:00-5:00)',
          'PM (5:00-9:00)',
        ];
        if (!validShifts.includes(shift)) {
          return jsonResponse(
            {
              error:
                'Syif tidak sah. Pilihan: Morning (7:00am-5:00pm), Petang (2:00pm-12:00am), Night (9:00pm-7:00am).',
            },
            400
          );
        }

        const isVitalShift = shift.startsWith('AM') || shift.startsWith('Morning') || shift.startsWith('Night');
        if (isVitalShift && (!blood_pressure || !pulse_rate || !temperature || !spo2)) {
          return jsonResponse(
            { error: 'Bagi syif Morning dan Night, pemeriksaan tanda vital (BP, Nadi, Suhu, SpO2) adalah wajib.' },
            400
          );
        }

        let activeAdmissionId = admission_id;
        if (!activeAdmissionId) {
          const activeAdm: any = await env.DB.prepare(
            "SELECT id FROM admissions WHERE patient_id = ? AND lifecycle_status = 'Active' ORDER BY admission_date DESC LIMIT 1"
          )
            .bind(patient_id)
            .first();
          if (activeAdm?.id) {
            activeAdmissionId = activeAdm.id;
          } else {
            const anyAdm: any = await env.DB.prepare(
              'SELECT id FROM admissions WHERE patient_id = ? ORDER BY created_at DESC LIMIT 1'
            )
              .bind(patient_id)
              .first();
            if (anyAdm?.id) {
              activeAdmissionId = anyAdm.id;
            } else {
              activeAdmissionId = 'adm_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
              const admNum = `ADM-${new Date().getFullYear()}-${Date.now().toString().slice(-4)}`;
              const pt: any = await env.DB.prepare('SELECT zone, room_bed FROM patients WHERE id = ?')
                .bind(patient_id)
                .first();
              await env.DB.prepare(
                `INSERT INTO admissions (id, patient_id, admission_number, admission_date, admission_time, zone, room_bed, admitted_by, lifecycle_status, kanban_stage, created_at, updated_at)
                 VALUES (?, ?, ?, date('now'), time('now'), ?, ?, ?, 'Active', 'New Admission', datetime('now'), datetime('now'))`
              )
                .bind(
                  activeAdmissionId,
                  patient_id,
                  admNum,
                  pt?.zone || 'Zon Lelaki',
                  pt?.room_bed || 'Katil L-01',
                  user.id
                )
                .run();
            }
          }
        }

        const id = 'mon_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
        const timestamp = body.timestamp || new Date().toISOString();

        let evaluatedStatus = clinical_status === 'Red Alert' ? 'Red Alert' : 'Stable';
        if (temperature && Number(temperature) >= 38.0) evaluatedStatus = 'Red Alert';
        if (spo2 && Number(spo2) < 92) evaluatedStatus = 'Red Alert';
        if (pulse_rate && (Number(pulse_rate) > 120 || Number(pulse_rate) < 50)) evaluatedStatus = 'Red Alert';

        const normalizedAppetite = appetite ? String(appetite).toUpperCase() : 'GOOD';
        const validAppetite = ['GOOD', 'FAIR', 'POOR'].includes(normalizedAppetite) ? normalizedAppetite : 'GOOD';
        const validMedIntake = ['SERVED', 'REFUSE', 'WITHHELD'].includes(medication_intake)
          ? medication_intake
          : 'SERVED';

        try {
          await env.DB.prepare(
            `INSERT INTO monitoring_records (
              id, admission_id, patient_id, staff_user_id, staff_name, timestamp, shift,
              clinical_status, blood_pressure, pulse_rate, temperature, spo2, blood_sugar,
              pain_level, general_condition, consciousness, mobility_status, appetite,
              urine_output, urine_other, bowel_movement, medication_intake, hygiene_care, feeding_care,
              wound_dressing, repositioning, mobilisation, nursing_report, rehab_assessment, visitor_log,
              diet_plan, tube_has_ngt, tube_has_cbd, tube_type, tube_material, tube_replacement_date, tube_size,
              patient_behavior, attachment_image, nurse_advice, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
          )
            .bind(
              id,
              activeAdmissionId,
              patient_id,
              user.id,
              user.full_name,
              timestamp,
              shift,
              evaluatedStatus,
              blood_pressure || null,
              pulse_rate ? Number(pulse_rate) : null,
              temperature ? Number(temperature) : null,
              spo2 ? Number(spo2) : null,
              blood_sugar || '-',
              pain_level !== undefined && pain_level !== '' ? Number(pain_level) : 0,
              general_condition || 'Stable',
              consciousness || 'Alert',
              mobility_status || 'Independent',
              validAppetite,
              urine_output || 'Normal',
              urine_other || null,
              bowel_movement !== undefined && bowel_movement !== '' ? Number(bowel_movement) : 0,
              validMedIntake,
              hygiene_care || 'Normal shower',
              feeding_care || 'DONE',
              wound_dressing || 'N/A',
              repositioning || 'N/A',
              mobilisation || '1',
              nursing_report || null,
              rehab_assessment || null,
              visitor_log || null,
              diet_plan || null,
              tube_has_ngt ? 1 : 0,
              tube_has_cbd ? 1 : 0,
              tube_type || null,
              tube_material || null,
              tube_replacement_date || null,
              tube_size || null,
              patient_behavior || null,
              attachment_image || null,
              nurse_advice || null
            )
            .run();
        } catch {
          await env.DB.prepare(
            `INSERT INTO monitoring_records (
              id, admission_id, patient_id, staff_user_id, staff_name, timestamp, shift,
              clinical_status, blood_pressure, pulse_rate, temperature, spo2, blood_sugar,
              pain_level, general_condition, consciousness, mobility_status, appetite,
              urine_output, bowel_movement, medication_intake, hygiene_care, feeding_care,
              wound_dressing, repositioning, mobilisation, nursing_report, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
          )
            .bind(
              id,
              activeAdmissionId,
              patient_id,
              user.id,
              user.full_name,
              timestamp,
              shift,
              evaluatedStatus,
              blood_pressure || null,
              pulse_rate ? Number(pulse_rate) : null,
              temperature ? Number(temperature) : null,
              spo2 ? Number(spo2) : null,
              blood_sugar || '-',
              pain_level !== undefined && pain_level !== '' ? Number(pain_level) : 0,
              general_condition || 'Stable',
              consciousness || 'Alert',
              mobility_status || 'Independent',
              validAppetite,
              urine_output || 'Normal',
              bowel_movement !== undefined && bowel_movement !== '' ? Number(bowel_movement) : 0,
              validMedIntake,
              hygiene_care || 'Normal shower',
              feeding_care || 'DONE',
              wound_dressing || 'N/A',
              repositioning || 'N/A',
              mobilisation || '1',
              nursing_report || null
            )
            .run();
        }

        const pt: any = await env.DB.prepare('SELECT full_name, mrn, room_bed FROM patients WHERE id = ?')
          .bind(patient_id)
          .first()
          .catch(() => null);

        if (evaluatedStatus === 'Red Alert') {
          await env.DB.prepare("UPDATE admissions SET kanban_stage = 'Red Alert', updated_at = datetime('now') WHERE id = ?")
            .bind(activeAdmissionId)
            .run()
            .catch(() => {});

          const vitalsSummary = [
            temperature ? `Suhu ${temperature}°C` : null,
            spo2 ? `SpO2 ${spo2}%` : null,
            pulse_rate ? `Nadi ${pulse_rate} bpm` : null,
            blood_pressure ? `BP ${blood_pressure}` : null,
          ]
            .filter(Boolean)
            .join(', ');

          await createWorkerNotificationAndBroadcast(env.DB, env, {
            title: `RED ALERT: ${pt?.full_name || 'Pesakit'}${pt?.room_bed ? ` (${pt.room_bed})` : ''}`,
            body: `${vitalsSummary ? vitalsSummary + ' — ' : ''}Direkod oleh ${user.full_name} (${shift}). Sila semak segera.`,
            category: 'red_alert',
            severity: 'critical',
            patientId: patient_id,
            targetTab: 'patients',
            createdByUserId: user.id,
          }).catch((e) => console.warn('Red alert push failed:', e));
        } else if (validMedIntake === 'REFUSE') {
          await env.DB.prepare(
            "UPDATE admissions SET kanban_stage = 'Refuse Medication', updated_at = datetime('now') WHERE id = ?"
          )
            .bind(activeAdmissionId)
            .run()
            .catch(() => {});

          await createWorkerNotificationAndBroadcast(env.DB, env, {
            title: `Refuse Medication: ${pt?.full_name || 'Pesakit'}`,
            body: `Pesakit menolak ubat pada syif ${shift} (direkod oleh ${user.full_name}).`,
            category: 'medication_refuse',
            severity: 'warning',
            patientId: patient_id,
            targetTab: 'patients',
            createdByUserId: user.id,
          }).catch((e) => console.warn('Refuse meds push failed:', e));
        }

        await logWorkerAudit(
          env.DB,
          user,
          'ADD_MONITORING',
          'monitoring_records',
          id,
          `Merekod pemerhatian ${shift} untuk ${pt?.full_name || patient_id} (${pt?.mrn || '-'}). Status: ${evaluatedStatus}.`,
          clientIp
        );

        return jsonResponse(
          {
            success: true,
            message: 'Rekod pemerhatian berjaya disimpan.',
            monitoringId: id,
            clinicalStatus: evaluatedStatus,
          },
          201
        );
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal menyimpan rekod pemantauan.' }, 500);
      }
    }

    // ==========================================
    // 5. API: UPDATE KANBAN STAGE
    // ==========================================
    if (url.pathname.match(/^\/api\/admissions\/[^/]+\/stage$/) && request.method === 'PATCH') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const admissionId = url.pathname.split('/')[3];
        const body: any = await request.json().catch(() => ({}));
        const stage = body.kanban_stage || body.stage;

        const allowedStages = [
          'New Admission',
          'Hospitalisation',
          'Red Alert',
          'TCA',
          'Home Leave',
          'Refuse Medication',
          'Discharged',
        ];
        if (!allowedStages.includes(stage)) {
          return jsonResponse({ error: 'Peringkat Kanban tidak sah.' }, 400);
        }

        const admission: any = await env.DB.prepare(
          'SELECT patient_id, kanban_stage FROM admissions WHERE id = ?'
        )
          .bind(admissionId)
          .first();

        if (!admission) {
          return jsonResponse({ error: 'Rekod kemasukan tidak dijumpai.' }, 404);
        }

        await env.DB.prepare("UPDATE admissions SET kanban_stage = ?, updated_at = datetime('now') WHERE id = ?")
          .bind(stage, admissionId)
          .run();

        if (stage !== admission.kanban_stage) {
          const pt: any = await env.DB.prepare('SELECT full_name, mrn, room_bed FROM patients WHERE id = ?')
            .bind(admission.patient_id)
            .first()
            .catch(() => null);

          if (stage === 'Red Alert') {
            await createWorkerNotificationAndBroadcast(env.DB, env, {
              title: `RED ALERT: ${pt?.full_name || 'Pesakit'}${pt?.room_bed ? ` (${pt.room_bed})` : ''}`,
              body: `Status pesakit ditukar kepada Red Alert oleh ${user.full_name}. Sila semak segera.`,
              category: 'red_alert',
              severity: 'critical',
              patientId: admission.patient_id,
              targetTab: 'kanban',
              createdByUserId: user.id,
            }).catch((e) => console.warn('Kanban Red Alert push failed:', e));
          } else if (stage === 'Refuse Medication') {
            await createWorkerNotificationAndBroadcast(env.DB, env, {
              title: `Refuse Medication: ${pt?.full_name || 'Pesakit'}${pt?.room_bed ? ` (${pt.room_bed})` : ''}`,
              body: `Status pesakit ditukar kepada Refuse Medication oleh ${user.full_name}.`,
              category: 'medication_refuse',
              severity: 'warning',
              patientId: admission.patient_id,
              targetTab: 'kanban',
              createdByUserId: user.id,
            }).catch((e) => console.warn('Kanban Refuse Medication push failed:', e));
          } else if (stage === 'Hospitalisation') {
            await createWorkerNotificationAndBroadcast(env.DB, env, {
              title: `Hospitalisation Alert: ${pt?.full_name || 'Pesakit'}${pt?.room_bed ? ` (${pt.room_bed})` : ''}`,
              body: `Status pesakit ditukar kepada Hospitalisation oleh ${user.full_name}.`,
              category: 'red_alert',
              severity: 'warning',
              patientId: admission.patient_id,
              targetTab: 'kanban',
              createdByUserId: user.id,
            }).catch((e) => console.warn('Kanban Hospitalisation push failed:', e));
          }
        }

        await logWorkerAudit(
          env.DB,
          user,
          'UPDATE_KANBAN_STAGE',
          'admissions',
          admissionId,
          `Menukar fasa Kanban daripada ${admission.kanban_stage} kepada ${stage}.`,
          clientIp
        );

        return jsonResponse({ success: true, message: `Fasa dikemaskini kepada ${stage}.` });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mengemas kini peringkat Kanban.' }, 500);
      }
    }

    // ==========================================
    // 5.1 API: UPDATE TCA (PATCH /api/admissions/:id/tca)
    // ==========================================
    if (url.pathname.match(/^\/api\/admissions\/[^/]+\/tca$/) && request.method === 'PATCH') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const admissionId = url.pathname.split('/')[3];
        const admission: any = await env.DB.prepare(
          'SELECT patient_id, kanban_stage, tca_date, tca_location FROM admissions WHERE id = ?'
        )
          .bind(admissionId)
          .first();

        if (!admission) {
          return jsonResponse({ error: 'Rekod kemasukan tidak dijumpai.' }, 404);
        }

        const body: any = await request.json().catch(() => ({}));
        const { tca_date, tca_location, tca_remarks, set_stage_tca } = body;

        const updates: string[] = ['tca_date = ?', 'tca_location = ?', 'tca_remarks = ?'];
        const params: any[] = [tca_date || null, tca_location || null, tca_remarks || null];

        if (set_stage_tca) {
          updates.push("kanban_stage = 'TCA'");
        }
        updates.push("updated_at = datetime('now')");
        params.push(admissionId);

        await env.DB.prepare(`UPDATE admissions SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();

        await logWorkerAudit(
          env.DB,
          user,
          'UPDATE_TCA_SCHEDULE',
          'admissions',
          admissionId,
          `Mengemaskini jadual TCA: ${tca_date || 'Tiada tarikh'} di ${tca_location || 'Hospital'}.`,
          clientIp
        );

        const pt: any = await env.DB.prepare('SELECT full_name, room_bed FROM patients WHERE id = ?')
          .bind(admission.patient_id)
          .first()
          .catch(() => null);

        if (tca_date) {
          const { todayMy, tomorrowMy } = getMalaysiaDates();
          const isToday = tca_date === todayMy;
          const isTomorrow = tca_date === tomorrowMy;
          const deterministicId = isToday
            ? `ntf_tca_0d_${admissionId}_${tca_date}`
            : isTomorrow
            ? `ntf_tca_1d_${admissionId}_${tca_date}`
            : undefined;

          let useId = deterministicId;
          if (deterministicId) {
            const existingNtf = await env.DB.prepare('SELECT id FROM notifications WHERE id = ?')
              .bind(deterministicId)
              .first()
              .catch(() => null);
            if (existingNtf) {
              useId =
                admission.tca_date !== tca_date || admission.tca_location !== (tca_location || null)
                  ? undefined
                  : deterministicId;
            }
          }

          await createWorkerNotificationAndBroadcast(env.DB, env, {
            id: useId,
            idempotent: Boolean(useId && deterministicId && useId === deterministicId),
            title: isToday
              ? `🚨 TCA HARI INI: ${pt?.full_name || 'Pesakit'}${pt?.room_bed ? ` (${pt.room_bed})` : ''}`
              : isTomorrow
              ? `🔔 TCA ESOK (1 Hari Lagi): ${pt?.full_name || 'Pesakit'}${pt?.room_bed ? ` (${pt.room_bed})` : ''}`
              : `📅 Jadual TCA: ${pt?.full_name || 'Pesakit'}${pt?.room_bed ? ` (${pt.room_bed})` : ''}`,
            body: isToday
              ? `Temujanji hospital hari ini (${tca_date}) di ${tca_location || 'Hospital'}. Ditetapkan oleh ${user.full_name}.`
              : isTomorrow
              ? `Temujanji hospital esok (${tca_date}) di ${tca_location || 'Hospital'}. Sila sediakan rekod DAPUD & bekalan ubat.`
              : `Temujanji hospital ditetapkan pada ${tca_date} di ${tca_location || 'Hospital'} (oleh ${user.full_name}).`,
            category: 'appointment',
            severity: isToday ? 'critical' : isTomorrow ? 'warning' : 'info',
            patientId: admission.patient_id,
            targetTab: 'kanban',
            createdByUserId: user.id,
          }).catch((e) => console.warn('TCA schedule push failed:', e));
        } else if (set_stage_tca) {
          await createWorkerNotificationAndBroadcast(env.DB, env, {
            title: `📅 Fasa TCA Diaktifkan: ${pt?.full_name || 'Pesakit'}${pt?.room_bed ? ` (${pt.room_bed})` : ''}`,
            body: `Status pesakit dipindahkan ke fasa TCA oleh ${user.full_name}.`,
            category: 'appointment',
            severity: 'info',
            patientId: admission.patient_id,
            targetTab: 'kanban',
            createdByUserId: user.id,
          }).catch((e) => console.warn('TCA stage push failed:', e));
        }

        return jsonResponse({ success: true, message: 'Maklumat temujanji TCA berjaya dikemaskini.' });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mengemaskini maklumat temujanji TCA.' }, 500);
      }
    }

    // ==========================================
    // 5.2 API: DISCHARGE PATIENT (POST /api/admissions/:id/discharge)
    // ==========================================
    if (url.pathname.match(/^\/api\/admissions\/[^/]+\/discharge$/) && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const admissionId = url.pathname.split('/')[3];
        const body: any = await request.json().catch(() => ({}));
        const { discharge_destination, discharge_summary, emergency_contact_notified, medications_given } = body;

        const admission: any = await env.DB.prepare(
          'SELECT patient_id, lifecycle_status FROM admissions WHERE id = ?'
        )
          .bind(admissionId)
          .first();

        if (!admission) {
          return jsonResponse({ error: 'Rekod kemasukan tidak dijumpai.' }, 404);
        }

        if (admission.lifecycle_status === 'Discharged') {
          return jsonResponse({ error: 'Pesakit ini telah pun didiscaj sebelum ini.' }, 400);
        }

        const dischargeId = 'dis_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
        const now = new Date();
        const dischargeDate = now.toISOString().split('T')[0];
        const dischargeTime = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

        await env.DB.prepare(
          `INSERT INTO discharge_records (
            id, admission_id, patient_id, discharge_date, discharge_time, discharged_by,
            discharge_destination, discharge_summary, emergency_contact_notified, medications_given, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
        )
          .bind(
            dischargeId,
            admissionId,
            admission.patient_id,
            dischargeDate,
            dischargeTime,
            user.id,
            discharge_destination || 'Home',
            discharge_summary || 'Pesakit discaj dalam keadaan stabil mengikut prosedur.',
            emergency_contact_notified ? 1 : 0,
            medications_given || null
          )
          .run();

        await env.DB.prepare(
          "UPDATE admissions SET lifecycle_status = 'Discharged', kanban_stage = 'Discharged', updated_at = datetime('now') WHERE id = ?"
        )
          .bind(admissionId)
          .run();

        await env.DB.prepare("UPDATE patients SET status = 'Discharged', updated_at = datetime('now') WHERE id = ?")
          .bind(admission.patient_id)
          .run();

        const patient: any = await env.DB.prepare('SELECT full_name, mrn FROM patients WHERE id = ?')
          .bind(admission.patient_id)
          .first();

        await logWorkerAudit(
          env.DB,
          user,
          'DISCHARGE_PATIENT',
          'discharge_records',
          dischargeId,
          `Memproses discaj bagi pesakit ${patient?.full_name || admission.patient_id} (${patient?.mrn || '-'}) ke ${discharge_destination || 'Rumah'}.`,
          clientIp
        );

        return jsonResponse({
          success: true,
          message: `Pesakit ${patient?.full_name || ''} berjaya didiscaj.`,
          dischargeId,
        });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal memproses pelepasan pesakit.' }, 500);
      }
    }

    // ==========================================
    // 6. API: STAFF MANAGEMENT (Admin Only)
    // ==========================================
    if (url.pathname === '/api/staff' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }
      if (user.role !== 'admin') {
        return jsonResponse({ error: 'Akses ditolak. Tindakan ini memerlukan kebenaran Pentadbir (Admin).' }, 403);
      }

      try {
        const { results: staff } = await env.DB.prepare(
          'SELECT id, username, full_name, role, status, must_change_passcode, created_at, last_login_at FROM users ORDER BY created_at DESC'
        ).all();
        return jsonResponse({ staff: staff || [] });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal memuat senarai staf.' }, 500);
      }
    }

    if (url.pathname === '/api/staff' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }
      if (user.role !== 'admin') {
        return jsonResponse({ error: 'Akses ditolak. Tindakan ini memerlukan kebenaran Pentadbir (Admin).' }, 403);
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const { username, full_name, role, temporary_passcode } = body;

        if (!username || !full_name || !role || !temporary_passcode) {
          return jsonResponse(
            { error: 'Sila lengkapkan nama pengguna, nama penuh, peranan dan kata laluan sementara.' },
            400
          );
        }

        if (!['admin', 'staff_nurse', 'caregiver'].includes(role)) {
          return jsonResponse({ error: 'Peranan pengguna tidak sah.' }, 400);
        }

        if (String(temporary_passcode).length < 6) {
          return jsonResponse({ error: 'Kata laluan sementara mestilah sekurang-kurangnya 6 aksara.' }, 400);
        }

        const cleanUsername = String(username).trim().toLowerCase();
        const existing = await env.DB.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)')
          .bind(cleanUsername)
          .first();
        if (existing) {
          return jsonResponse({ error: 'Nama pengguna ini telah digunakan.' }, 400);
        }

        const salt = generateSalt();
        const hash = hashPasscode(String(temporary_passcode), salt);
        const id = 'usr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);

        await env.DB.prepare(
          `INSERT INTO users (id, username, full_name, role, passcode_hash, passcode_salt, status, must_change_passcode, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', 1, datetime('now'), datetime('now'))`
        )
          .bind(id, cleanUsername, String(full_name).trim(), role, hash, salt)
          .run();

        await logWorkerAudit(
          env.DB,
          user,
          'CREATE_STAFF',
          'users',
          id,
          `Mencipta akaun staf ${cleanUsername} (${role} - ${String(full_name).trim()}).`,
          clientIp
        );

        return jsonResponse({ success: true, message: 'Akaun staf berjaya dicipta.' }, 201);
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mencipta akaun staf.' }, 500);
      }
    }

    if (url.pathname.match(/^\/api\/staff\/[^/]+\/reset-passcode$/) && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }
      if (user.role !== 'admin') {
        return jsonResponse({ error: 'Akses ditolak. Tindakan ini memerlukan kebenaran Pentadbir (Admin).' }, 403);
      }

      try {
        const staffId = url.pathname.split('/')[3];
        const body: any = await request.json().catch(() => ({}));
        const { temporary_passcode } = body;

        if (!temporary_passcode || String(temporary_passcode).length < 6) {
          return jsonResponse({ error: 'Kata laluan sementara baharu mestilah sekurang-kurangnya 6 aksara.' }, 400);
        }

        const target: any = await env.DB.prepare('SELECT username, full_name FROM users WHERE id = ?')
          .bind(staffId)
          .first();
        if (!target) {
          return jsonResponse({ error: 'Akaun staf tidak dijumpai.' }, 404);
        }

        const salt = generateSalt();
        const hash = hashPasscode(String(temporary_passcode), salt);

        await env.DB.prepare(
          "UPDATE users SET passcode_hash = ?, passcode_salt = ?, must_change_passcode = 1, updated_at = datetime('now') WHERE id = ?"
        )
          .bind(hash, salt, staffId)
          .run();

        await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(staffId).run();

        await logWorkerAudit(
          env.DB,
          user,
          'RESET_STAFF_PASSCODE',
          'users',
          staffId,
          `Mereset kata laluan untuk ${target.username} dan membatalkan semua sesi aktif.`,
          clientIp
        );

        return jsonResponse({ success: true, message: `Kata laluan bagi ${target.username} berjaya direset.` });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal menetapkan semula kata laluan.' }, 500);
      }
    }

    if (url.pathname.match(/^\/api\/staff\/[^/]+\/toggle-status$/) && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }
      if (user.role !== 'admin') {
        return jsonResponse({ error: 'Akses ditolak. Tindakan ini memerlukan kebenaran Pentadbir (Admin).' }, 403);
      }

      try {
        const staffId = url.pathname.split('/')[3];
        const target: any = await env.DB.prepare('SELECT id, username, role, status FROM users WHERE id = ?')
          .bind(staffId)
          .first();

        if (!target) {
          return jsonResponse({ error: 'Staf tidak dijumpai.' }, 404);
        }

        if (target.role === 'admin' && target.status === 'active') {
          const activeAdmins: any = await env.DB.prepare(
            "SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND status = 'active'"
          ).first();
          if ((activeAdmins?.count || 0) <= 1) {
            return jsonResponse({ error: 'Sistem mesti mempunyai sekurang-kurangnya satu Pentadbir aktif.' }, 400);
          }
        }

        const newStatus = target.status === 'active' ? 'inactive' : 'active';
        await env.DB.prepare("UPDATE users SET status = ?, updated_at = datetime('now') WHERE id = ?")
          .bind(newStatus, staffId)
          .run();

        if (newStatus === 'inactive') {
          await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(staffId).run();
        }

        await logWorkerAudit(
          env.DB,
          user,
          'TOGGLE_STAFF_STATUS',
          'users',
          staffId,
          `Menukar status staf ${target.username} kepada ${newStatus}.`,
          clientIp
        );

        return jsonResponse({ success: true, message: `Status staf ditukar kepada ${newStatus}.`, newStatus });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal menukar status akaun staf.' }, 500);
      }
    }

    // ==========================================
    // 7. API: AUDIT LOGS (Admin Only)
    // ==========================================
    if (url.pathname === '/api/audit-logs' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }
      if (user.role !== 'admin') {
        return jsonResponse({ error: 'Akses ditolak. Tindakan ini memerlukan kebenaran Pentadbir (Admin).' }, 403);
      }

      try {
        const entity = url.searchParams.get('entity');
        let stmt;
        if (entity) {
          stmt = env.DB.prepare(
            'SELECT * FROM audit_logs WHERE target_entity = ? ORDER BY created_at DESC LIMIT 150'
          ).bind(entity);
        } else {
          stmt = env.DB.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 150');
        }
        const { results: logs } = await stmt.all();
        return jsonResponse({ logs: logs || [] });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal memuat log audit.' }, 500);
      }
    }

    // ==========================================
    // 8. API: REPORTS & CSV EXPORT
    // ==========================================
    if (url.pathname === '/api/reports/export-csv' && request.method === 'GET') {
      const user = await getAuthUser(request, env, true);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const type = url.searchParams.get('type');
        let filename = `convee_report_${Date.now()}.csv`;
        let csvContent = '';

        if (type === 'monitoring') {
          filename = `convee_dapud_monitoring_${Date.now()}.csv`;
          const { results: rows } = await env.DB.prepare(`
            SELECT m.timestamp, m.shift, m.staff_name, p.full_name as patient_name, p.age,
                   p.primary_diagnosis, a.admission_date,
                   CAST(julianday('now') - julianday(a.admission_date) AS INTEGER) as length_of_stay,
                   m.clinical_status, m.blood_pressure, m.pulse_rate, m.temperature, m.spo2,
                   m.blood_sugar, m.pain_level, m.general_condition, m.consciousness, m.mobility_status,
                   m.appetite, m.urine_output, m.bowel_movement, m.medication_intake, m.hygiene_care,
                   m.feeding_care, m.wound_dressing, m.repositioning, m.mobilisation, m.nursing_report
            FROM monitoring_records m
            JOIN patients p ON m.patient_id = p.id
            JOIN admissions a ON m.admission_id = a.id
            ORDER BY m.timestamp DESC
          `).all();

          const headers = [
            'Timestamp', 'Shift', 'Staff Name', 'Patient Name', 'Age', 'Illness/Diagnosis', 'DOA',
            'Length of Stay (Days)', 'Patient Status', 'Blood Pressure', 'Pulse', 'Temperature', 'SPO2',
            'Blood Sugar', 'Pain Level', 'General Condition', 'Consciousness', 'Mobility', 'Appetite',
            'Urine', 'Bowel', 'Medication Intake', 'Hygiene Care', 'Feeding Care', 'Wound Dressing',
            'Repositioning', 'Mobilisation', 'Nursing Report',
          ];

          csvContent = headers.join(',') + '\n';
          for (const r of rows || []) {
            const rowVals = [
              `"${r.timestamp || ''}"`,
              `"${r.shift || ''}"`,
              `"${r.staff_name || ''}"`,
              `"${r.patient_name || ''}"`,
              r.age || '',
              `"${String(r.primary_diagnosis || '').replace(/"/g, '""')}"`,
              `"${r.admission_date || ''}"`,
              r.length_of_stay ?? '',
              `"${r.clinical_status || ''}"`,
              `"${r.blood_pressure || ''}"`,
              r.pulse_rate ?? '',
              r.temperature ?? '',
              r.spo2 ?? '',
              `"${r.blood_sugar || ''}"`,
              r.pain_level ?? 0,
              `"${r.general_condition || ''}"`,
              `"${r.consciousness || ''}"`,
              `"${r.mobility_status || ''}"`,
              `"${r.appetite || ''}"`,
              `"${r.urine_output || ''}"`,
              r.bowel_movement ?? 0,
              `"${r.medication_intake || ''}"`,
              `"${r.hygiene_care || ''}"`,
              `"${r.feeding_care || ''}"`,
              `"${r.wound_dressing || ''}"`,
              `"${r.repositioning || ''}"`,
              `"${r.mobilisation || ''}"`,
              `"${String(r.nursing_report || '').replace(/"/g, '""')}"`,
            ];
            csvContent += rowVals.join(',') + '\n';
          }
        } else {
          filename = `convee_patients_admissions_${Date.now()}.csv`;
          const { results: rows } = await env.DB.prepare(`
            SELECT p.mrn, p.full_name, p.gender, p.age, p.zone, p.room_bed, p.primary_diagnosis,
                   p.follow_up_facility, p.care_level, p.status,
                   a.admission_number, a.admission_date, a.kanban_stage,
                   CAST(julianday(COALESCE(d.discharge_date, 'now')) - julianday(a.admission_date) AS INTEGER) as length_of_stay,
                   d.discharge_date, d.discharge_destination
            FROM patients p
            LEFT JOIN admissions a ON a.patient_id = p.id
            LEFT JOIN discharge_records d ON d.admission_id = a.id
            ORDER BY p.zone ASC, p.room_bed ASC
          `).all();

          const headers = [
            'Patient ID (MRN)', 'Full Name', 'Gender', 'Age', 'Care Zone', 'Bed/Room', 'Diagnosis',
            'TCA Facility', 'Care Level', 'Status', 'Admission No', 'DOA', 'Kanban Stage',
            'Length of Stay (Days)', 'Discharge Date', 'Discharge Destination',
          ];

          csvContent = headers.join(',') + '\n';
          for (const r of rows || []) {
            const rowVals = [
              `"${r.mrn || ''}"`,
              `"${r.full_name || ''}"`,
              `"${r.gender || ''}"`,
              r.age ?? '',
              `"${r.zone || ''}"`,
              `"${r.room_bed || ''}"`,
              `"${String(r.primary_diagnosis || '').replace(/"/g, '""')}"`,
              `"${String(r.follow_up_facility || '').replace(/"/g, '""')}"`,
              `"${r.care_level || ''}"`,
              `"${r.status || ''}"`,
              `"${r.admission_number || ''}"`,
              `"${r.admission_date || ''}"`,
              `"${r.kanban_stage || ''}"`,
              r.length_of_stay ?? 0,
              `"${r.discharge_date || ''}"`,
              `"${r.discharge_destination || ''}"`,
            ];
            csvContent += rowVals.join(',') + '\n';
          }
        }

        await logWorkerAudit(
          env.DB,
          user,
          'EXPORT_CSV',
          'reports',
          null,
          `Mengeksport laporan CSV jenis: ${type || 'patients'}.`,
          clientIp
        );

        return new Response(csvContent, {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="${filename}"`,
          },
        });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal menjana fail eksport CSV.' }, 500);
      }
    }

    // ==========================================
    // 9. API: INVENTORY & WEEKLY STOCK CHECK
    // ==========================================
    if (url.pathname === '/api/inventory/summary' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const totalPatients = await env.DB.prepare(
          'SELECT COUNT(DISTINCT patient_id) as cnt FROM patient_inventory_items'
        ).first();
        const totalItems = await env.DB.prepare('SELECT COUNT(*) as cnt FROM patient_inventory_items').first();
        const totalRestock = await env.DB.prepare(
          "SELECT COUNT(*) as cnt FROM patient_inventory_items WHERE stock_necessity = 'YES'"
        ).first();
        const personalRestock = await env.DB.prepare(
          "SELECT COUNT(*) as cnt FROM patient_inventory_items WHERE stock_necessity = 'YES' AND category = 'personal'"
        ).first();
        const medsRestock = await env.DB.prepare(
          "SELECT COUNT(*) as cnt FROM patient_inventory_items WHERE stock_necessity = 'YES' AND category = 'medication'"
        ).first();

        const { results: urgentAlerts } = await env.DB.prepare(
          `SELECT i.patient_id, p.full_name as patient_name, p.room_bed, i.item_name, i.category, i.stock_balance, i.remark
           FROM patient_inventory_items i
           JOIN patients p ON p.id = i.patient_id
           WHERE i.stock_necessity = 'YES'
           ORDER BY i.category DESC, p.full_name ASC`
        ).all();

        return jsonResponse({
          total_patients: totalPatients?.cnt || 0,
          total_items_tracked: totalItems?.cnt || 0,
          total_restock_needed: totalRestock?.cnt || 0,
          personal_restock_needed: personalRestock?.cnt || 0,
          meds_restock_needed: medsRestock?.cnt || 0,
          urgent_alerts: urgentAlerts || [],
        });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mendapatkan ringkasan inventori.' }, 500);
      }
    }

    if (url.pathname.startsWith('/api/inventory/patient/') && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const patientId = url.pathname.split('/')[4];
        const patient: any = await env.DB.prepare('SELECT * FROM patients WHERE id = ?').bind(patientId).first();
        if (!patient) {
          return jsonResponse({ error: 'Pesakit tidak dijumpai.' }, 404);
        }

        let { results: items } = await env.DB.prepare(
          'SELECT * FROM patient_inventory_items WHERE patient_id = ? ORDER BY category ASC, item_order ASC, item_name ASC'
        )
          .bind(patientId)
          .all();

        const hasPersonal = (items || []).some((i: any) => i.category === 'personal');
        if (!hasPersonal) {
          for (let idx = 0; idx < STANDARD_PERSONAL_ITEMS.length; idx++) {
            const itemId = 'inv_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6);
            await env.DB.prepare(
              `INSERT INTO patient_inventory_items (id, patient_id, category, item_order, item_name, stock_balance, stock_necessity, restock_date, restock_qty, remark)
               VALUES (?, ?, 'personal', ?, ?, 'Cukup', 'NO', '', '', '')`
            )
              .bind(itemId, patientId, idx + 1, STANDARD_PERSONAL_ITEMS[idx])
              .run();
          }
        }

        const hasMeds = (items || []).some((i: any) => i.category === 'medication');
        if (!hasMeds && patient.prescribed_medications) {
          const medList = String(patient.prescribed_medications)
            .split(/[,;\n]+/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          for (let idx = 0; idx < medList.length; idx++) {
            const itemId = 'inv_m_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6);
            await env.DB.prepare(
              `INSERT INTO patient_inventory_items (id, patient_id, category, item_order, item_name, stock_balance, stock_necessity, restock_date, restock_qty, remark)
               VALUES (?, ?, 'medication', ?, ?, '14 tab', 'NO', '', '', 'Mencukupi')`
            )
              .bind(itemId, patientId, idx + 1, medList[idx])
              .run();
          }
        }

        if (!hasPersonal || (!hasMeds && patient.prescribed_medications)) {
          const refreshed = await env.DB.prepare(
            'SELECT * FROM patient_inventory_items WHERE patient_id = ? ORDER BY category ASC, item_order ASC, item_name ASC'
          )
            .bind(patientId)
            .all();
          items = refreshed.results;
        }

        const personalItems = (items || []).filter((i: any) => i.category === 'personal');
        const medicationItems = (items || []).filter((i: any) => i.category === 'medication');

        const latestCheck = await env.DB.prepare(
          'SELECT * FROM patient_inventory_checks WHERE patient_id = ? ORDER BY check_date DESC, created_at DESC LIMIT 1'
        )
          .bind(patientId)
          .first();

        const { results: checkHistory } = await env.DB.prepare(
          'SELECT * FROM patient_inventory_checks WHERE patient_id = ? ORDER BY check_date DESC LIMIT 10'
        )
          .bind(patientId)
          .all();

        return jsonResponse({
          patient,
          personal_items: personalItems,
          medication_items: medicationItems,
          latest_check: latestCheck,
          check_history: checkHistory || [],
        });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal memuatkan data inventori pesakit.' }, 500);
      }
    }

    if (url.pathname.startsWith('/api/inventory/items/') && request.method === 'PUT') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const itemId = url.pathname.split('/')[4];
        const body: any = await request.json().catch(() => ({}));
        const { stock_balance, stock_necessity, restock_date, restock_qty, remark, item_name, image_url } = body;

        const existing: any = await env.DB.prepare('SELECT * FROM patient_inventory_items WHERE id = ?')
          .bind(itemId)
          .first();
        if (!existing) {
          return jsonResponse({ error: 'Item inventori tidak dijumpai.' }, 404);
        }

        try {
          await env.DB.prepare(
            `UPDATE patient_inventory_items
             SET stock_balance = COALESCE(?, stock_balance),
                 stock_necessity = COALESCE(?, stock_necessity),
                 restock_date = COALESCE(?, restock_date),
                 restock_qty = COALESCE(?, restock_qty),
                 remark = COALESCE(?, remark),
                 item_name = COALESCE(?, item_name),
                 image_url = COALESCE(?, image_url),
                 updated_at = datetime('now')
             WHERE id = ?`
          )
            .bind(
              stock_balance !== undefined ? String(stock_balance) : null,
              stock_necessity || null,
              restock_date !== undefined ? String(restock_date) : null,
              restock_qty !== undefined ? String(restock_qty) : null,
              remark !== undefined ? String(remark) : null,
              item_name || null,
              image_url !== undefined ? image_url : null,
              itemId
            )
            .run();
        } catch {
          await env.DB.prepare(
            `UPDATE patient_inventory_items
             SET stock_balance = COALESCE(?, stock_balance),
                 stock_necessity = COALESCE(?, stock_necessity),
                 restock_date = COALESCE(?, restock_date),
                 restock_qty = COALESCE(?, restock_qty),
                 remark = COALESCE(?, remark),
                 item_name = COALESCE(?, item_name),
                 updated_at = datetime('now')
             WHERE id = ?`
          )
            .bind(
              stock_balance !== undefined ? String(stock_balance) : null,
              stock_necessity || null,
              restock_date !== undefined ? String(restock_date) : null,
              restock_qty !== undefined ? String(restock_qty) : null,
              remark !== undefined ? String(remark) : null,
              item_name || null,
              itemId
            )
            .run();
        }

        await logWorkerAudit(
          env.DB,
          user,
          'UPDATE_INVENTORY_ITEM',
          'patient_inventory_items',
          itemId,
          `Mengemas kini stok ${existing.item_name}: Baki="${stock_balance}", Perlu="${stock_necessity}".`,
          clientIp
        );

        const updated: any = await env.DB.prepare('SELECT * FROM patient_inventory_items WHERE id = ?')
          .bind(itemId)
          .first();

        if (updated && updated.stock_necessity === 'YES' && existing.stock_necessity !== 'YES') {
          const pt: any = await env.DB.prepare('SELECT full_name FROM patients WHERE id = ?')
            .bind(updated.patient_id)
            .first()
            .catch(() => null);
          await createWorkerNotificationAndBroadcast(env.DB, env, {
            title: `Restock Alert: ${pt?.full_name || 'Pesakit'}`,
            body: `${updated.item_name} (${updated.category === 'medication' ? 'Ubatan' : 'Barangan Peribadi'}) perlu ditambah stok (${updated.stock_balance ?? '-'}).`,
            category: 'inventory_restock',
            severity: 'warning',
            patientId: updated.patient_id,
            targetTab: 'inventory',
            createdByUserId: user.id,
          }).catch(() => {});
        }

        return jsonResponse({ success: true, item: updated });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mengemas kini item inventori.' }, 500);
      }
    }

    if (url.pathname === '/api/inventory/restock' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const { itemId, restockQty, restockDate, newStockBalance, stockNecessity = 'NO', remark } = body;

        if (!itemId) {
          return jsonResponse({ error: 'Item ID diperlukan untuk restock.' }, 400);
        }

        const existing: any = await env.DB.prepare('SELECT * FROM patient_inventory_items WHERE id = ?')
          .bind(itemId)
          .first();
        if (!existing) {
          return jsonResponse({ error: 'Item tidak dijumpai.' }, 404);
        }

        const todayDate = restockDate || new Date().toISOString().split('T')[0];

        await env.DB.prepare(
          `UPDATE patient_inventory_items
           SET stock_balance = COALESCE(?, stock_balance),
               stock_necessity = ?,
               restock_date = ?,
               restock_qty = COALESCE(?, restock_qty),
               remark = COALESCE(?, remark),
               updated_at = datetime('now')
           WHERE id = ?`
        )
          .bind(
            newStockBalance !== undefined ? String(newStockBalance) : null,
            stockNecessity,
            todayDate,
            restockQty !== undefined ? String(restockQty) : null,
            remark !== undefined ? String(remark) : null,
            itemId
          )
          .run();

        await logWorkerAudit(
          env.DB,
          user,
          'RESTOCK_INVENTORY_ITEM',
          'patient_inventory_items',
          itemId,
          `Restock item ${existing.item_name}: Kuantiti ditambah ${restockQty || '-'}, baki baharu ${newStockBalance || existing.stock_balance}.`,
          clientIp
        );

        const updated = await env.DB.prepare('SELECT * FROM patient_inventory_items WHERE id = ?').bind(itemId).first();
        return jsonResponse({ success: true, item: updated });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal merekod penambahan stok.' }, 500);
      }
    }

    if (url.pathname === '/api/inventory/checks' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const { patient_id, check_date, personal_staff_name, med_staff_name, general_remarks, items = [] } = body;

        if (!patient_id || !check_date || !personal_staff_name) {
          return jsonResponse(
            { error: 'Sila lengkapkan maklumat semakan mingguan (Pesakit, Tarikh, Nama Staf).' },
            400
          );
        }

        const checkId = 'chk_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6);
        const totalItems = items.length;
        let totalRestockNeeded = 0;

        for (const it of items) {
          if (it.stock_necessity === 'YES') totalRestockNeeded++;
        }

        await env.DB.prepare(
          `INSERT INTO patient_inventory_checks (id, patient_id, check_date, personal_staff_name, med_staff_name, status, total_items, total_restock_needed, general_remarks)
           VALUES (?, ?, ?, ?, ?, 'Completed', ?, ?, ?)`
        )
          .bind(
            checkId,
            patient_id,
            check_date,
            String(personal_staff_name).trim(),
            med_staff_name ? String(med_staff_name).trim() : null,
            totalItems,
            totalRestockNeeded,
            general_remarks || null
          )
          .run();

        for (const it of items) {
          const detailId = 'det_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6);
          await env.DB.prepare(
            `INSERT INTO patient_inventory_check_details (id, check_id, patient_id, category, item_name, stock_balance, stock_necessity, restock_date, restock_qty, remark)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              detailId,
              checkId,
              patient_id,
              it.category || 'personal',
              it.item_name,
              String(it.stock_balance || '0'),
              it.stock_necessity || 'NO',
              String(it.restock_date || ''),
              String(it.restock_qty || ''),
              String(it.remark || '')
            )
            .run();

          if (it.id) {
            await env.DB.prepare(
              `UPDATE patient_inventory_items
               SET stock_balance = ?, stock_necessity = ?, restock_date = ?, restock_qty = ?, remark = ?, updated_at = datetime('now')
               WHERE id = ?`
            )
              .bind(
                String(it.stock_balance || '0'),
                it.stock_necessity || 'NO',
                String(it.restock_date || ''),
                String(it.restock_qty || ''),
                String(it.remark || ''),
                it.id
              )
              .run();
          }
        }

        await logWorkerAudit(
          env.DB,
          user,
          'RECORD_WEEKLY_CHECK',
          'patient_inventory_checks',
          checkId,
          `Menyimpan semakan mingguan inventori pesakit ID ${patient_id} (${totalRestockNeeded} item perlu topup).`,
          clientIp
        );

        if (totalRestockNeeded > 0) {
          const pt: any = await env.DB.prepare('SELECT full_name FROM patients WHERE id = ?')
            .bind(patient_id)
            .first()
            .catch(() => null);
          await createWorkerNotificationAndBroadcast(env.DB, env, {
            title: `Semakan Stok: ${pt?.full_name || 'Pesakit'}`,
            body: `${totalRestockNeeded} item inventori/ubat perlu ditambah stok (semakan oleh ${String(personal_staff_name).trim()}).`,
            category: 'inventory_restock',
            severity: 'warning',
            patientId: patient_id,
            targetTab: 'inventory',
            createdByUserId: user.id,
          }).catch(() => {});
        }

        return jsonResponse(
          { success: true, check_id: checkId, total_items: totalItems, total_restock_needed: totalRestockNeeded },
          201
        );
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal merekod semakan mingguan.' }, 500);
      }
    }

    if (url.pathname === '/api/inventory/items' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const {
          patient_id,
          category = 'personal',
          item_name,
          stock_balance = '0',
          stock_necessity = 'NO',
          restock_date = '',
          restock_qty = '',
          remark = '',
          image_url = null,
        } = body;

        if (!patient_id || !item_name) {
          return jsonResponse({ error: 'Sila lengkapkan nama item dan pesakit.' }, 400);
        }

        const itemId =
          'inv_' + (category === 'medication' ? 'm_' : '') + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6);
        const count = await env.DB.prepare(
          'SELECT COUNT(*) as cnt FROM patient_inventory_items WHERE patient_id = ? AND category = ?'
        )
          .bind(patient_id, category)
          .first();
        const order = ((count?.cnt as number) || 0) + 1;

        try {
          await env.DB.prepare(
            `INSERT INTO patient_inventory_items (
              id, patient_id, category, item_order, item_name, stock_balance, stock_necessity,
              restock_date, restock_qty, remark, image_url, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
          )
            .bind(
              itemId,
              patient_id,
              category,
              order,
              String(item_name).trim(),
              String(stock_balance),
              stock_necessity,
              String(restock_date),
              String(restock_qty),
              String(remark),
              image_url
            )
            .run();
        } catch {
          await env.DB.prepare(
            `INSERT INTO patient_inventory_items (
              id, patient_id, category, item_order, item_name, stock_balance, stock_necessity,
              restock_date, restock_qty, remark, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
          )
            .bind(
              itemId,
              patient_id,
              category,
              order,
              String(item_name).trim(),
              String(stock_balance),
              stock_necessity,
              String(restock_date),
              String(restock_qty),
              String(remark)
            )
            .run();
        }

        await logWorkerAudit(
          env.DB,
          user,
          'ADD_INVENTORY_ITEM',
          'patient_inventory_items',
          itemId,
          `Menambah item inventori ${item_name} (${category}) untuk pesakit ID ${patient_id}.`,
          clientIp
        );

        const newItem = await env.DB.prepare('SELECT * FROM patient_inventory_items WHERE id = ?')
          .bind(itemId)
          .first();

        if (stock_necessity === 'YES') {
          const pt: any = await env.DB.prepare('SELECT full_name FROM patients WHERE id = ?')
            .bind(patient_id)
            .first()
            .catch(() => null);
          await createWorkerNotificationAndBroadcast(env.DB, env, {
            title: `Restock Alert: ${pt?.full_name || 'Pesakit'}`,
            body: `${String(item_name).trim()} (${category === 'medication' ? 'Ubatan' : 'Barangan Peribadi'}) ditanda perlu restock (${stock_balance}).`,
            category: 'inventory_restock',
            severity: 'warning',
            patientId: patient_id,
            targetTab: 'inventory',
            createdByUserId: user.id,
          }).catch(() => {});
        }

        return jsonResponse({ success: true, item: newItem }, 201);
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal menambah item inventori.' }, 500);
      }
    }

    if (url.pathname.startsWith('/api/inventory/items/') && request.method === 'DELETE') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const itemId = url.pathname.split('/')[4];
        const existing: any = await env.DB.prepare('SELECT * FROM patient_inventory_items WHERE id = ?')
          .bind(itemId)
          .first();
        if (!existing) {
          return jsonResponse({ error: 'Item tidak dijumpai.' }, 404);
        }

        await env.DB.prepare('DELETE FROM patient_inventory_items WHERE id = ?').bind(itemId).run();

        await logWorkerAudit(
          env.DB,
          user,
          'DELETE_INVENTORY_ITEM',
          'patient_inventory_items',
          itemId,
          `Memadam item inventori ${existing.item_name} (${existing.category}) bagi pesakit ${existing.patient_id}.`,
          clientIp
        );

        return jsonResponse({ success: true, message: 'Item berjaya dipadam.' });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal memadam item inventori.' }, 500);
      }
    }

    if (url.pathname.startsWith('/api/inventory/export-csv/') && request.method === 'GET') {
      const user = await getAuthUser(request, env, true);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const patientId = url.pathname.split('/')[4];
        const patient: any = await env.DB.prepare('SELECT * FROM patients WHERE id = ?').bind(patientId).first();
        if (!patient) {
          return jsonResponse({ error: 'Pesakit tidak dijumpai.' }, 404);
        }

        const { results: items } = await env.DB.prepare(
          'SELECT * FROM patient_inventory_items WHERE patient_id = ? ORDER BY category ASC, item_order ASC'
        )
          .bind(patientId)
          .all();

        const headers = ['Kategori', 'No', 'Item / Nama Ubat', 'Stock Balance', 'Stock Necessity', 'Restock Date', 'Qty', 'Remark'];
        let csv = `CECC - PATIENT PERSONAL ITEM - WEEKLY STOCK UPDATE\n`;
        csv += `Pesakit: "${patient.full_name}", MRN: "${patient.mrn}", Katil: "${patient.room_bed || '-'}"\n\n`;
        csv += headers.join(',') + '\n';

        let personalIdx = 1;
        let medIdx = 1;

        for (const it of items || []) {
          const isPersonal = it.category === 'personal';
          const num = isPersonal ? personalIdx++ : medIdx++;
          const row = [
            `"${isPersonal ? 'Barangan Peribadi' : '15. Ubatan Pesakit'}"`,
            num,
            `"${String(it.item_name || '').replace(/"/g, '""')}"`,
            `"${String(it.stock_balance || '').replace(/"/g, '""')}"`,
            `"${it.stock_necessity || 'NO'}"`,
            `"${it.restock_date || ''}"`,
            `"${it.restock_qty || ''}"`,
            `"${String(it.remark || '').replace(/"/g, '""')}"`,
          ];
          csv += row.join(',') + '\n';
        }

        const filename = `Inventori_${String(patient.full_name).replace(/\s+/g, '_')}_${new Date().toISOString().split('T')[0]}.csv`;
        return new Response(csv, {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="${filename}"`,
          },
        });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Gagal mengeksport CSV inventori.' }, 500);
      }
    }

    // ==========================================
    // 10. API: CLOUDFLARE R2 STORAGE
    // ==========================================
    if (url.pathname === '/api/storage/upload' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const { imageBase64, prefix = 'convee' } = body;
        if (!imageBase64) {
          return jsonResponse({ error: 'Sila sertakan data imej Base64.' }, 400);
        }

        const matches = String(imageBase64).match(/^data:([A-Za-z-+/]+);base64,(.+)$/);
        const mimeType = matches ? matches[1] : 'image/jpeg';
        const base64Data = matches ? matches[2] : String(imageBase64);
        const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';
        const key = `${prefix}/${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;

        const r2 = env.R2_BUCKET || env['convee-carepulse-assets'] || (env as any).BUCKET;
        if (r2 && typeof r2.put === 'function') {
          const binary = Uint8Array.from(atob(base64Data), (c) => c.charCodeAt(0));
          await r2.put(key, binary, { httpMetadata: { contentType: mimeType } });
          return jsonResponse({
            success: true,
            url: `/api/storage/file/${key}`,
            key,
            storageType: 'cloudflare_r2',
            sizeBytes: binary.length,
          });
        }

        return jsonResponse({
          success: true,
          url: imageBase64,
          key,
          storageType: 'local_fallback',
          sizeBytes: String(imageBase64).length,
        });
      } catch (err: any) {
        return jsonResponse({ error: err.message || 'Ralat storan' }, 500);
      }
    }

    if (url.pathname.startsWith('/api/storage/file/') && request.method === 'GET') {
      try {
        const key = url.pathname.replace('/api/storage/file/', '');
        const r2 = env.R2_BUCKET || env['convee-carepulse-assets'] || (env as any).BUCKET;
        if (r2 && typeof r2.get === 'function') {
          const object = await r2.get(key);
          if (!object) return new Response('File not found', { status: 404 });
          const headers = new Headers();
          object.writeHttpMetadata(headers);
          headers.set('etag', object.httpEtag);
          return new Response(object.body, { headers });
        }
        return new Response('R2 not available', { status: 404 });
      } catch (err: any) {
        return new Response(err.message, { status: 500 });
      }
    }

    if (url.pathname === '/api/storage/r2/status' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }

      const r2 = env.R2_BUCKET || env['convee-carepulse-assets'] || (env as any).BUCKET;
      const configured = Boolean(r2);
      return jsonResponse({
        configured,
        bucketName: 'convee-carepulse-assets',
        publicDomain: 'Cloudflare Worker R2 Binding',
        hasAccountId: configured,
        hasAccessKey: configured,
        hasSecretKey: configured,
        provider: configured ? 'Cloudflare R2 Object Storage' : 'Base64 Fallback Storage',
      });
    }

    if (url.pathname === '/api/storage/r2/test' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }
      if (user.role !== 'admin') {
        return jsonResponse({ error: 'Akses ditolak. Tindakan ini memerlukan kebenaran Pentadbir (Admin).' }, 403);
      }
      const r2 = env.R2_BUCKET || env['convee-carepulse-assets'] || (env as any).BUCKET;
      return jsonResponse({
        success: Boolean(r2),
        message: r2
          ? 'Sambungan Cloudflare R2 Worker binding aktif.'
          : 'Binding R2 tidak ditemui pada Worker.',
      });
    }

    if (url.pathname === '/api/storage/r2/save' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Sesi tidak sah atau telah tamat. Sila log masuk semula.' }, 401);
      }
      if (user.role !== 'admin') {
        return jsonResponse({ error: 'Akses ditolak. Tindakan ini memerlukan kebenaran Pentadbir (Admin).' }, 403);
      }
      const r2 = env.R2_BUCKET || env['convee-carepulse-assets'] || (env as any).BUCKET;
      return jsonResponse({
        success: true,
        message: 'Konfigurasi R2 pada Cloudflare Workers diuruskan melalui wrangler.toml.',
        testResult: {
          success: Boolean(r2),
          message: r2 ? 'Binding R2 aktif.' : 'Binding R2 belum dikonfigurasi.',
        },
        config: {
          accountId: '',
          accessKeyId: '',
          bucketName: 'convee-carepulse-assets',
          publicDomain: 'Cloudflare Worker R2 Binding',
          isConfigured: Boolean(r2),
        },
      });
    }

    // ==========================================
    // 11. API: APPOINTMENTS & VISITORS
    // ==========================================
    if (url.pathname === '/api/appointments' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        const date = url.searchParams.get('date');
        const status = url.searchParams.get('status');
        const search = url.searchParams.get('search');
        const patient_id = url.searchParams.get('patient_id');

        let query = `
          SELECT a.*,
                 p.full_name as patient_name,
                 p.mrn as patient_mrn,
                 p.zone as patient_zone,
                 p.room_bed,
                 u.full_name as staff_name
          FROM appointments a
          LEFT JOIN patients p ON a.patient_id = p.id
          LEFT JOIN users u ON a.staff_user_id = u.id
          WHERE 1=1
        `;
        const binds: any[] = [];

        if (patient_id) {
          query += ' AND a.patient_id = ?';
          binds.push(patient_id);
        }

        if (status && status !== 'all') {
          query += ' AND a.status = ?';
          binds.push(status);
        }

        if (date === 'today') {
          query += " AND date(a.scheduled_date) = date('now')";
        } else if (date === 'upcoming') {
          query += " AND (date(a.scheduled_date) >= date('now') OR a.status = 'Checked-In')";
        } else if (date && date !== 'all') {
          query += ' AND date(a.scheduled_date) = date(?)';
          binds.push(date);
        }

        if (search) {
          const term = `%${search.trim()}%`;
          query +=
            ' AND (a.visitor_name LIKE ? OR a.visitor_phone LIKE ? OR a.visitor_ic_passport LIKE ? OR p.full_name LIKE ? OR p.mrn LIKE ?)';
          binds.push(term, term, term, term, term);
        }

        query += `
          ORDER BY
            CASE
              WHEN a.status = 'Checked-In' THEN 1
              WHEN a.status = 'Scheduled' THEN 2
              WHEN a.status = 'Completed' THEN 3
              ELSE 4
            END,
            a.scheduled_date ASC,
            a.scheduled_time ASC
        `;

        let stmt = env.DB.prepare(query);
        if (binds.length > 0) stmt = stmt.bind(...binds);
        const appointments = (await stmt.all())?.results || [];

        const statsQuery = `
          SELECT
            SUM(CASE WHEN date(scheduled_date) = date('now') THEN 1 ELSE 0 END) as today_total,
            SUM(CASE WHEN status = 'Checked-In' THEN 1 ELSE 0 END) as currently_checked_in,
            SUM(CASE WHEN status = 'Scheduled' AND date(scheduled_date) >= date('now') THEN 1 ELSE 0 END) as upcoming_scheduled,
            SUM(CASE WHEN status = 'Completed' AND date(scheduled_date) = date('now') THEN 1 ELSE 0 END) as completed_today
          FROM appointments
        `;
        const stats: any = (await env.DB.prepare(statsQuery).first()) || {};

        return jsonResponse({
          appointments,
          stats: {
            today_total: Number(stats.today_total || 0),
            currently_checked_in: Number(stats.currently_checked_in || 0),
            upcoming_scheduled: Number(stats.upcoming_scheduled || 0),
            completed_today: Number(stats.completed_today || 0),
          },
        });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === '/api/appointments' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        const body: any = await request.json().catch(() => ({}));
        const {
          patient_id,
          visitor_name,
          visitor_ic_passport,
          visitor_phone,
          relationship,
          purpose,
          scheduled_date,
          scheduled_time,
          duration_minutes = 45,
          pax_count = 1,
          notes,
          health_declaration = 1,
          temperature,
          is_walk_in = false,
        } = body;

        if (!visitor_name || !visitor_phone || !relationship || !purpose) {
          return jsonResponse({ error: 'Sila lengkapkan maklumat wajib pelawat.' }, 400);
        }

        const todayDate = new Date().toISOString().split('T')[0];
        const finalDate = scheduled_date || todayDate;
        const finalTime = scheduled_time || new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
        const id = `apt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const status = is_walk_in ? 'Checked-In' : 'Scheduled';
        const checkInTime = is_walk_in ? new Date().toISOString() : null;

        await env.DB.prepare(`
          INSERT INTO appointments (
            id, patient_id, visitor_name, visitor_ic_passport, visitor_phone,
            relationship, purpose, scheduled_date, scheduled_time, duration_minutes,
            pax_count, status, check_in_time, check_out_time, health_declaration,
            temperature, notes, staff_user_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
        `)
          .bind(
            id,
            patient_id || null,
            String(visitor_name).trim(),
            visitor_ic_passport ? String(visitor_ic_passport).trim() : null,
            String(visitor_phone).trim(),
            String(relationship).trim(),
            String(purpose).trim(),
            finalDate,
            finalTime,
            Number(duration_minutes) || 45,
            Number(pax_count) || 1,
            status,
            checkInTime,
            Number(health_declaration) ? 1 : 0,
            temperature ? Number(temperature) : null,
            notes ? String(notes).trim() : null,
            user.id
          )
          .run();

        await logWorkerAudit(
          env.DB,
          user,
          is_walk_in ? 'WALKIN_VISITOR_CHECK_IN' : 'CREATE_APPOINTMENT',
          'appointments',
          id,
          `${is_walk_in ? 'Daftar masuk walk-in pelawat' : 'Mendaftar temujanji pelawat'}: "${String(visitor_name).trim()}" (${String(relationship).trim()}) untuk tujuan "${String(purpose).trim()}".`,
          clientIp
        );

        const created: any = await env.DB.prepare(`
          SELECT a.*,
                 p.full_name as patient_name,
                 p.mrn as patient_mrn,
                 p.zone as patient_zone,
                 p.room_bed,
                 u.full_name as staff_name
          FROM appointments a
          LEFT JOIN patients p ON a.patient_id = p.id
          LEFT JOIN users u ON a.staff_user_id = u.id
          WHERE a.id = ?
        `)
          .bind(id)
          .first();

        if (is_walk_in) {
          await createWorkerNotificationAndBroadcast(env.DB, env, {
            title: `Pelawat Walk-In: ${String(visitor_name).trim()}`,
            body: `Daftar masuk untuk ${created?.patient_name || 'Fasiliti'} (${String(relationship).trim()} — ${String(purpose).trim()}).`,
            category: 'appointment',
            severity: 'info',
            patientId: patient_id || null,
            targetTab: 'appointments',
            createdByUserId: user.id,
          }).catch(() => {});
        }

        return jsonResponse(
          {
            success: true,
            message: is_walk_in ? 'Pelawat berjaya didaftarkan masuk terus (Walk-in).' : 'Temujanji berjaya dijadualkan.',
            appointment: created,
          },
          201
        );
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname.match(/^\/api\/appointments\/[^/]+\/check-in$/) && request.method === 'PATCH') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        const id = url.pathname.split('/')[3];
        const aptRow: any = await env.DB.prepare('SELECT visitor_name, relationship, patient_id FROM appointments WHERE id = ?')
          .bind(id)
          .first();
        if (!aptRow) return jsonResponse({ error: 'Rekod temujanji tidak ditemui.' }, 404);

        const body: any = await request.json().catch(() => ({}));
        const { temperature, health_declaration = 1 } = body;

        const checkInTime = new Date().toISOString();
        await env.DB.prepare(`
          UPDATE appointments
          SET status = 'Checked-In',
              check_in_time = ?,
              temperature = COALESCE(?, temperature),
              health_declaration = ?,
              staff_user_id = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `)
          .bind(checkInTime, temperature ? Number(temperature) : null, Number(health_declaration) ? 1 : 0, user.id, id)
          .run();

        await logWorkerAudit(
          env.DB,
          user,
          'VISITOR_CHECK_IN',
          'appointments',
          id,
          `Daftar masuk pelawat "${aptRow.visitor_name}" pada ${checkInTime}.`,
          clientIp
        );

        const ptRow: any = aptRow.patient_id
          ? await env.DB.prepare('SELECT full_name FROM patients WHERE id = ?').bind(aptRow.patient_id).first().catch(() => null)
          : null;

        await createWorkerNotificationAndBroadcast(env.DB, env, {
          title: `Pelawat Tiba: ${aptRow.visitor_name}`,
          body: `Telah daftar masuk untuk melawat ${ptRow?.full_name || 'fasiliti'} (${aptRow.relationship}).`,
          category: 'appointment',
          severity: 'info',
          patientId: aptRow.patient_id || null,
          targetTab: 'appointments',
          createdByUserId: user.id,
        }).catch(() => {});

        return jsonResponse({ success: true, message: 'Pelawat berjaya didaftarkan masuk.' });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname.match(/^\/api\/appointments\/[^/]+\/check-out$/) && request.method === 'PATCH') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        const id = url.pathname.split('/')[3];
        const aptRow: any = await env.DB.prepare('SELECT visitor_name FROM appointments WHERE id = ?').bind(id).first();
        if (!aptRow) return jsonResponse({ error: 'Rekod temujanji tidak ditemui.' }, 404);

        const checkOutTime = new Date().toISOString();

        await env.DB.prepare(`
          UPDATE appointments
          SET status = 'Completed',
              check_out_time = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `)
          .bind(checkOutTime, id)
          .run();

        await logWorkerAudit(
          env.DB,
          user,
          'VISITOR_CHECK_OUT',
          'appointments',
          id,
          `Daftar keluar pelawat "${aptRow.visitor_name}" pada ${checkOutTime}. Lawatan selesai.`,
          clientIp
        );

        return jsonResponse({ success: true, message: 'Pelawat berjaya didaftarkan keluar.' });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname.match(/^\/api\/appointments\/[^/]+\/status$/) && request.method === 'PATCH') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        const id = url.pathname.split('/')[3];
        const body: any = await request.json().catch(() => ({}));
        const { status } = body;

        const validStatuses = ['Scheduled', 'Checked-In', 'Completed', 'Cancelled', 'No-Show'];
        if (!validStatuses.includes(status)) {
          return jsonResponse({ error: 'Status temujanji tidak sah.' }, 400);
        }

        await env.DB.prepare(`
          UPDATE appointments
          SET status = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `)
          .bind(status, id)
          .run();

        await logWorkerAudit(
          env.DB,
          user,
          'UPDATE_APPOINTMENT_STATUS',
          'appointments',
          id,
          `Mengemas kini status temujanji kepada "${status}".`,
          clientIp
        );

        return jsonResponse({ success: true, message: 'Status temujanji berjaya dikemaskini.' });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname.match(/^\/api\/appointments\/[^/]+$/) && request.method === 'DELETE') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        const id = url.pathname.split('/')[3];
        const aptRow: any = await env.DB.prepare('SELECT visitor_name FROM appointments WHERE id = ?').bind(id).first();
        if (!aptRow) return jsonResponse({ error: 'Rekod temujanji tidak ditemui.' }, 404);

        await env.DB.prepare('DELETE FROM appointments WHERE id = ?').bind(id).run();

        await logWorkerAudit(
          env.DB,
          user,
          'DELETE_APPOINTMENT',
          'appointments',
          id,
          `Memadam rekod temujanji pelawat "${aptRow.visitor_name}".`,
          clientIp
        );

        return jsonResponse({ success: true, message: 'Temujanji berjaya dipadam.' });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // ==========================================
    // 12. API: NOTIFICATIONS & WEB PUSH (VAPID)
    // ==========================================
    if (url.pathname === '/api/notifications' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        await ensureNotificationTables(env.DB);
        await checkDueWorkerTcaReminders(env.DB, env).catch(() => {});
        const { results: rows } = await env.DB.prepare(`
          SELECT n.*,
                 CASE WHEN nr.user_id IS NOT NULL THEN 1 ELSE 0 END as is_read
          FROM notifications n
          LEFT JOIN notification_reads nr
            ON nr.notification_id = n.id AND nr.user_id = ?
          ORDER BY n.created_at DESC
          LIMIT 40
        `)
          .bind(user.id)
          .all();

        const notifications = (rows || []).map((r: any) => ({ ...r, is_read: Boolean(r.is_read) }));
        const unread_count = notifications.filter((n: any) => !n.is_read).length;
        return jsonResponse({ notifications, unread_count });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === '/api/notifications/read-all' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        await ensureNotificationTables(env.DB);
        await env.DB.prepare(`
          INSERT OR IGNORE INTO notification_reads (notification_id, user_id, read_at)
          SELECT id, ?, datetime('now') FROM notifications
        `)
          .bind(user.id)
          .run();
        return jsonResponse({ success: true });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname.match(/^\/api\/notifications\/[^/]+\/read$/) && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        await ensureNotificationTables(env.DB);
        const id = url.pathname.split('/')[3];
        await env.DB.prepare(
          "INSERT OR IGNORE INTO notification_reads (notification_id, user_id, read_at) VALUES (?, ?, datetime('now'))"
        )
          .bind(id, user.id)
          .run();
        return jsonResponse({ success: true });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === '/api/notifications/vapid-public-key' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        const vapid = await getOrCreateWorkerVapidKeys(env.DB, env);
        return jsonResponse({ publicKey: vapid.publicKey });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === '/api/notifications/push-status' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        await ensureNotificationTables(env.DB);
        const total = await env.DB.prepare('SELECT COUNT(*) as cnt FROM push_subscriptions').first();
        const mine = await env.DB.prepare('SELECT COUNT(*) as cnt FROM push_subscriptions WHERE user_id = ?')
          .bind(user.id)
          .first();
        return jsonResponse({
          subscribedDevicesCount: total?.cnt || 0,
          userSubscribedCount: mine?.cnt || 0,
        });
      } catch {
        return jsonResponse({ subscribedDevicesCount: 0, userSubscribedCount: 0 });
      }
    }

    if (url.pathname === '/api/notifications/subscribe' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        await ensureNotificationTables(env.DB);
        const body: any = await request.json().catch(() => ({}));
        const { endpoint, keys } = body;
        if (!endpoint || !keys?.p256dh || !keys?.auth) {
          return jsonResponse({ error: 'Langganan push tidak sah.' }, 400);
        }
        const id = 'sub_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
        const ua = (request.headers.get('user-agent') || '').slice(0, 250);
        await env.DB.prepare(`
          INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
          ON CONFLICT(endpoint) DO UPDATE SET
            user_id = excluded.user_id,
            p256dh = excluded.p256dh,
            auth = excluded.auth,
            user_agent = excluded.user_agent,
            updated_at = datetime('now')
        `)
          .bind(id, user.id, endpoint, keys.p256dh, keys.auth, ua)
          .run();

        return jsonResponse({ success: true, message: 'Peranti berjaya didaftarkan untuk notifikasi push.' });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === '/api/notifications/unsubscribe' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        await ensureNotificationTables(env.DB);
        const body: any = await request.json().catch(() => ({}));
        if (body.endpoint) {
          await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?')
            .bind(body.endpoint, user.id)
            .run();
        }
        return jsonResponse({ success: true });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === '/api/notifications/test' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Tidak dibenarkan.' }, 401);

      try {
        const body: any = await request.json().catch(() => ({}));
        const result = await createWorkerNotificationAndBroadcast(env.DB, env, {
          title: 'Ujian Notifikasi CarePulse',
          body: `Notifikasi ujian dihantar oleh ${user.full_name}. Sistem amaran klinikal aktif.`,
          category: 'system',
          severity: 'info',
          targetTab: 'dashboard',
          createdByUserId: user.id,
          onlyUserId: body.scope === 'all' && user.role === 'admin' ? null : user.id,
        });
        return jsonResponse({ success: true, ...result });
      } catch (err: any) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // Never pass unmatched /api/* routes to SPA static assets
    if (url.pathname.startsWith('/api/')) {
      return jsonResponse({ error: 'Endpoint API tidak dijumpai.' }, 404);
    }

    // Static Assets fallback (Frontend UI)
    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller: any, env: Env, ctx: any) {
    ctx.waitUntil(checkDueWorkerTcaReminders(env.DB, env, true));
  },
};
