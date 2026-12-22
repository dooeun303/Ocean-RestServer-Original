const express = require('express');
const router = express.Router();
const { pool } =require('./db');

// 같은 /api/alarms 주소를 trigger_alarm.js도 쓴다. id 모양(UUID)이 아니면 그쪽으로 넘긴다.
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const onlyAlarmId = (req, res, next) => UUID.test(req.params.id) ? next() : next('route');

// 알람 + 설비. is_read는 요청한 플랫폼(MR/AR/monitoring)의 알림을 읽었는지
const ALARM_SELECT =
    `SELECT a.id, a.alarm_code, a.severity, a.description, a.is_active, a.triggered_at,
        e.id AS equipment_id, e.name AS equipment_name, e.mr_space_id,
        NOT EXISTS (SELECT 1 FROM notification n
                    WHERE n.alarm_id = a.id AND n.platform = $1 AND n.is_read = false) AS is_read
     FROM alarm a JOIN equipment e ON e.id = a.equipment_id`;

function toAlarm(row) {
    return {
        id: row.id,
        alarm_code: row.alarm_code,
        severity: row.severity,
        description: row.description,
        is_active: row.is_active,
        is_read: row.is_read,
        triggered_at: row.triggered_at,
        equipment: {
            id: row.equipment_id,
            name: row.equipment_name,
            mr_space_id: row.mr_space_id
        },
    };
}

function serverError(res, err) {
    console.error('[ALARM] 쿼리 오류', err.message);
    return res.status(500).json({ success: false, message: '서버 오류 발생' });
}

// GET /api/alarms            전체 알람
// GET /api/alarms?active=true 활성 알람만
router.get('/', async (req, res) => {
    const where = req.query.active === 'true' ? ' WHERE a.is_active = true' : '';
    try {
        const { rows } = await pool.query(
            ALARM_SELECT + where + ' ORDER BY a.triggered_at DESC', [req.query.platform || 'MR']);
        return res.json({ success: true, data: rows.map(toAlarm) });
    } catch (err) { return serverError(res, err); }
});

// GET /api/alarms/:id  상세
//   history     이 알람의 발생 → 확인 → 처리 이력(alarm_log)
//   occurrences 같은 설비에서 같은 알람이 발생한 시각(최근 것부터)
router.get('/:id', onlyAlarmId, async (req, res) => {
    try {
        const { rows } = await pool.query(ALARM_SELECT + ' WHERE a.id = $2', [req.query.platform || 'MR', req.params.id]);
        if (rows.length === 0) return res.status(404).json({ success: false, message: '알람을 찾을 수 없습니다' });

        const { rows: logs } = await pool.query(
            `SELECT l.event_type, l.created_at, l.note, COALESCE(u.user_nm, l.handled_by) AS handled_by
             FROM alarm_log l LEFT JOIN user_info u ON u.user_id = l.handled_by
             WHERE l.alarm_id = $1 ORDER BY l.created_at`, [req.params.id]);

        // 발생 기록은 alarm.triggered_at에 있다 - alarm_log에 triggered가 없으면 맨 앞에 넣어 준다.
        const history = logs.some(l => l.event_type === 'triggered') ? logs
            : [{ event_type: 'triggered', created_at: rows[0].triggered_at, note: null, handled_by: null }, ...logs];

        const { rows: same } = await pool.query(
            `SELECT triggered_at FROM alarm WHERE equipment_id = $1 AND alarm_code = $2
             ORDER BY triggered_at DESC`, [rows[0].equipment_id, rows[0].alarm_code]);
        return res.json({ success: true, data: { ...toAlarm(rows[0]), history, occurrences: same.map(s => s.triggered_at) } });
    } catch (err) { return serverError(res, err); }
});

// 확인·처리 공통: 알림을 읽음으로 바꾸고 이력을 남긴다. 처리(resolved)면 알람도 비활성으로.
// 이미 같은 상태면 이력을 또 쌓지 않는다. body: { platform, handled_by }
async function handleAlarmAction(req, res, eventType) {
    const { platform = 'MR', handled_by = null } = req.body || {};
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const { rows } = await client.query('SELECT is_active FROM alarm WHERE id = $1 FOR UPDATE', [req.params.id]);
        if (rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: '알람을 찾을 수 없습니다' });
        }

        await client.query('UPDATE notification SET is_read = true WHERE alarm_id = $1 AND platform = $2', [req.params.id, platform]);
        if (eventType === 'resolved')
            await client.query('UPDATE alarm SET is_active = false WHERE id = $1', [req.params.id]);
        await client.query(
            `INSERT INTO alarm_log (alarm_id, event_type, handled_by)
             SELECT $1::uuid, $2::varchar, $3::varchar
             WHERE NOT EXISTS (SELECT 1 FROM alarm_log WHERE alarm_id = $1::uuid AND event_type = $2::varchar)`,
            [req.params.id, eventType, handled_by]);
        await client.query('COMMIT');
        return res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        return serverError(res, err);
    } finally {
        client.release();
    }
}

// PATCH /api/alarms/:id/acknowledge  확인
router.patch('/:id/acknowledge', onlyAlarmId, (req, res) => handleAlarmAction(req, res, 'acknowledged'));
// PATCH /api/alarms/:id/resolve      처리
router.patch('/:id/resolve', onlyAlarmId, (req, res) => handleAlarmAction(req, res, 'resolved'));

module.exports = router;