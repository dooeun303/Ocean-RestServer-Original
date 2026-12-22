const express = require('express');
const router = express.Router();
const { pool } = require('./db');

// 알람 조회·확인·처리 (기능 정의서 AL_01 알림 목록, AL_02 알림 상세)
//   확인(acknowledge): 그 플랫폼의 notification.is_read = true
//   처리(resolve):     alarm.is_active = false
//   둘 다 alarm_log 에 기록한다 (DB 정의서 기준).
// 알림은 사람마다가 아니라 플랫폼(MR / AR / monitoring)마다 하나씩 생긴다 (DB 트리거 fn_create_notifications).

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLATFORMS = ['MR', 'AR', 'monitoring'];

// 목록 쿼리. $1 = 플랫폼(없으면 NULL) - 주면 그 플랫폼 알림의 읽음 여부(is_read)를 함께 준다.
const ALARM_LIST_QUERY =
  'SELECT a.id, a.alarm_code, a.severity, a.description, a.is_active, a.triggered_at,' +
  ' e.id AS equipment_id, e.name AS equipment_name, e.mr_space_id,' +
  ' n.is_read' +
  ' FROM alarm a JOIN equipment e ON e.id = a.equipment_id' +
  ' LEFT JOIN notification n ON n.alarm_id = a.id AND n.platform = $1' +
  ' WHERE ($2::boolean IS NOT TRUE OR a.is_active = true)' +
  '   AND ($3::uuid IS NULL OR a.equipment_id = $3)' +
  ' ORDER BY a.triggered_at DESC';

const ALARM_DETAIL_QUERY =
  'SELECT a.id, a.alarm_code, a.severity, a.description, a.is_active, a.triggered_at,' +
  ' e.id AS equipment_id, e.name AS equipment_name, e.equipment_type, e.model, e.mr_space_id' +
  ' FROM alarm a JOIN equipment e ON e.id = a.equipment_id' +
  ' WHERE a.id = $1';

const ALARM_LOG_QUERY =
  'SELECT l.event_type, l.handled_by, u.user_nm AS handled_by_name, l.note, l.created_at' +
  ' FROM alarm_log l LEFT JOIN user_info u ON u.user_id = l.handled_by' +
  ' WHERE l.alarm_id = $1 ORDER BY l.created_at ASC';

const NOTIFICATION_QUERY =
  'SELECT platform, is_read, sent_at FROM notification WHERE alarm_id = $1 ORDER BY platform';

const INSERT_LOG =
  'INSERT INTO alarm_log (alarm_id, event_type, handled_by, note, created_at) VALUES ($1, $2, $3, $4, NOW())';

function toAlarm(row) {
  return {
    id: row.id,
    alarm_code: row.alarm_code,
    severity: row.severity,
    description: row.description,
    is_active: row.is_active,
    triggered_at: row.triggered_at,
    equipment: {
      id: row.equipment_id,
      name: row.equipment_name,
      mr_space_id: row.mr_space_id,
    },
  };
}

// GET /api/alarms?active=true&platform=MR&equipment_id=<uuid>
//   active=true  : 활성 알람만 (없으면 전체)
//   platform     : 그 플랫폼 기준 읽음 여부(is_read) 포함
//   equipment_id : 그 설비의 알람만 (AR 작업 화면의 관련 알람)
router.get('/', async (req, res) => {
  const activeOnly = req.query.active === 'true';
  const platform = PLATFORMS.includes(req.query.platform) ? req.query.platform : null;
  const equipmentId = UUID_REGEX.test(req.query.equipment_id || '') ? req.query.equipment_id : null;

  try {
    const { rows } = await pool.query(ALARM_LIST_QUERY, [platform, activeOnly, equipmentId]);
    return res.status(200).json({
      success: true,
      data: rows.map(row => ({
        ...toAlarm(row),
        ...(platform ? { is_read: row.is_read === true } : {}),
      })),
    });
  } catch (err) {
    console.error('[ALARM] 목록 조회 오류', err.message);
    return res.status(500).json({ success: false, message: '서버 오류 발생' });
  }
});

// GET /api/alarms/:id  - 설비·심각도·설명·발생 이력(alarm_log)·플랫폼별 읽음 여부
router.get('/:id', async (req, res, next) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) return next(); // /trigger-status 등 다른 라우터로 넘긴다

  try {
    const { rows } = await pool.query(ALARM_DETAIL_QUERY, [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: '해당 알람을 찾을 수 없습니다.' });
    }
    const row = rows[0];
    const [{ rows: logs }, { rows: notifications }] = await Promise.all([
      pool.query(ALARM_LOG_QUERY, [id]),
      pool.query(NOTIFICATION_QUERY, [id]),
    ]);

    const alarm = toAlarm(row);
    alarm.equipment.equipment_type = row.equipment_type;
    alarm.equipment.model = row.model;

    return res.status(200).json({
      success: true,
      data: { ...alarm, logs, notifications },
    });
  } catch (err) {
    console.error('[ALARM] 상세 조회 오류', err.message);
    return res.status(500).json({ success: false, message: '서버 오류 발생' });
  }
});

// PATCH /api/alarms/:id/acknowledge   body: { platform, user_id?, note? }
//   그 플랫폼의 알림을 읽음 처리하고 alarm_log 에 'acknowledged' 기록
router.patch('/:id/acknowledge', async (req, res) => {
  const { id } = req.params;
  const { platform, user_id, note } = req.body || {};
  if (!UUID_REGEX.test(id)) return res.status(400).json({ success: false, message: '유효한 알람 ID가 아닙니다.' });
  if (!PLATFORMS.includes(platform)) {
    return res.status(400).json({ success: false, message: `platform 값이 필요합니다 (${PLATFORMS.join(' / ')})` });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount: found } = await client.query('SELECT 1 FROM alarm WHERE id = $1', [id]);
    if (!found) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: '해당 알람을 찾을 수 없습니다.' });
    }
    const { rowCount } = await client.query(
      'UPDATE notification SET is_read = true WHERE alarm_id = $1 AND platform = $2', [id, platform]);
    await client.query(INSERT_LOG, [id, 'acknowledged', user_id || null, note || `${platform} 확인`]);
    await client.query('COMMIT');
    return res.status(200).json({ success: true, data: { alarm_id: id, platform, updated: rowCount } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[ALARM] 확인 저장 오류', err.message);
    return res.status(500).json({ success: false, message: '서버 오류 발생' });
  } finally {
    client.release();
  }
});

// PATCH /api/alarms/:id/resolve   body: { user_id?, note? }
//   알람을 비활성(is_active = false)으로 바꾸고 alarm_log 에 'resolved' 기록
router.patch('/:id/resolve', async (req, res) => {
  const { id } = req.params;
  const { user_id, note } = req.body || {};
  if (!UUID_REGEX.test(id)) return res.status(400).json({ success: false, message: '유효한 알람 ID가 아닙니다.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'UPDATE alarm SET is_active = false WHERE id = $1 RETURNING id, is_active', [id]);
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: '해당 알람을 찾을 수 없습니다.' });
    }
    await client.query(INSERT_LOG, [id, 'resolved', user_id || null, note || null]);
    await client.query('COMMIT');
    return res.status(200).json({ success: true, data: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[ALARM] 처리 저장 오류', err.message);
    return res.status(500).json({ success: false, message: '서버 오류 발생' });
  } finally {
    client.release();
  }
});

module.exports = router;
