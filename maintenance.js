const express = require('express');
const router = express.Router();
const { pool } = require('./db');

// 전체 유지보수 이력 조회
const LIST_QUERY = 'SELECT m.id, m.equipment_id, m.work_type, m.description, m.result, m.result_category_id, rc.code_nm AS result_category_nm, m.ai_summary, m.status, m.scheduled_at, m.completed_at, m.ar_user_id, t.user_nm AS ar_user_name,' +
    'e.name AS equipment_name, e.mr_space_id, ' +
    'mn.title AS manual_title, mn.category AS manual_category, mn.content_url, ' +
    'a.id AS alarm_id, a.alarm_code, a.severity, a.description AS alarm_desc, a.triggered_at' +
    ' FROM maintenance m' +
    ' JOIN equipment e ON e.id = m.equipment_id' +
    ' LEFT JOIN user_info t ON t.user_id = m.ar_user_id' +
    ' LEFT JOIN system_code rc ON rc.code = m.result_category_id' +
    ' LEFT JOIN manual mn ON mn.id = m.manual_id' +
    ' LEFT JOIN LATERAL (' +
    '   SELECT id, alarm_code, severity, description, triggered_at' +
    '   FROM alarm' +
    '   WHERE equipment_id = m.equipment_id AND is_active = true' +
    '   ORDER BY triggered_at DESC LIMIT 1' +
    ' ) a ON true' +
    ' ORDER BY m.scheduled_at ASC';

// 상태로 유지보수 이력 조회
const LIST_BY_STATUS_QUERY = 'SELECT m.id, m.equipment_id, m.work_type, m.description, m.result, m.result_category_id, rc.code_nm AS result_category_nm, m.ai_summary, m.status, m.scheduled_at, m.completed_at, m.ar_user_id, t.user_nm AS ar_user_name,' +
    'e.name AS equipment_name, e.mr_space_id, ' +
    'mn.title AS manual_title, mn.category AS manual_category, mn.content_url, ' +
    'a.id AS alarm_id, a.alarm_code, a.severity, a.description AS alarm_desc, a.triggered_at' +
    ' FROM maintenance m' +
    ' JOIN equipment e ON e.id = m.equipment_id' +
    ' LEFT JOIN user_info t ON t.user_id = m.ar_user_id' +
    ' LEFT JOIN system_code rc ON rc.code = m.result_category_id' +
    ' LEFT JOIN manual mn ON mn.id = m.manual_id' +
    ' LEFT JOIN LATERAL (' +
    '   SELECT id, alarm_code, severity, description, triggered_at' +
    '   FROM alarm' +
    '   WHERE equipment_id = m.equipment_id AND is_active = true' +
    '   ORDER BY triggered_at DESC LIMIT 1' +
    ' ) a ON true' +
    ' WHERE m.status = $1' +
    ' ORDER BY m.scheduled_at ASC';

// 유지보수 이력 상세 정보 쿼리
const DETAIL_QUERY = 'SELECT m.id, m.work_type, m.description, m.result, m.result_category_id, rc.code_nm AS result_category_nm, m.ai_summary, m.status,' +
    ' m.scheduled_at, m.completed_at, m.ar_user_id, t.user_nm AS ar_user_name,' +
    ' e.id AS equipment_id, e.name AS equipment_name, e.mr_space_id,' +
    ' mn.id AS manual_id, mn.title AS manual_title,' +
    ' mn.category AS manual_category, mn.content_url,' +
    ' a.id AS alarm_id, a.alarm_code, a.severity, a.description AS alarm_desc,' +
    ' a.triggered_at' +
    ' FROM maintenance m' +
    ' JOIN equipment e ON e.id = m.equipment_id' +
    ' LEFT JOIN user_info t ON t.user_id = m.ar_user_id' +
    ' LEFT JOIN system_code rc ON rc.code = m.result_category_id' +
    ' LEFT JOIN manual mn ON mn.id = m.manual_id' +
    ' LEFT JOIN alarm a ON a.equipment_id = m.equipment_id AND a.is_active = true' +
    ' WHERE m.id = $1' +
    ' LIMIT 1';

// 유지보수 이력 업데이트 쿼리
// result에는 결과 이름(예: 조치완료), result_category_id에는 결과 분류 코드(RSLT01~05)를 저장한다.
// status 비교($5 = 'completed')는 text 파라미터로 따로 넘긴다(status 값을 두 번 전달).
const UPDATE_QUERY = 'UPDATE maintenance ' +
    'SET status = $1, result = $2, result_category_id = $3, ai_summary = $4, ' +
    'completed_at = CASE WHEN $5 = \'completed\' THEN NOW() ELSE completed_at END ' +
    'WHERE id = $6 ' +
    'RETURNING *';

// 유지보수 결과 분류(공통코드 RESP10: 정상/조치완료/부품교체/경과관찰/추가정비필요)
const RESULT_CODE_QUERY =
    "SELECT code, code_nm FROM system_code WHERE group_cd = 'RESP10' AND (code = $1 OR code_nm = $1)";


// 1. GET /api/maintenance?status=scheduled (상태별 조회) 또는 GET /api/maintenance (전체 조회)
router.get('/', async (req, res) => {
    const { status } = req.query;

    try {
        const { rows } = status
            ? await pool.query(LIST_BY_STATUS_QUERY, [status])
            : await pool.query(LIST_QUERY);

        return res.status(200).json({
            success: true,
            data: rows.map(row => ({
                id:           row.id,
                work_type:    row.work_type,
                description:  row.description,
                result:       row.result,
                result_category_id: row.result_category_id,
                result_category_nm: row.result_category_nm,
                ai_summary:   row.ai_summary,
                status:       row.status,
                scheduled_at: row.scheduled_at,
                completed_at: row.completed_at,
                ar_user_id:      row.ar_user_id,
                ar_user_name:    row.ar_user_name,
                equipment: {
                    id:          row.equipment_id,
                    name:        row.equipment_name,
                    mr_space_id: row.mr_space_id,
                },
                manual: row.manual_title ? {
                    title:       row.manual_title,
                    category:    row.manual_category,
                    content_url: row.content_url,
                } : null,
                latest_alarm: row.alarm_id ? {
                    id:           row.alarm_id,
                    alarm_code:   row.alarm_code,
                    severity:     row.severity,
                    description:  row.alarm_desc,
                    triggered_at: row.triggered_at,
                } : null,
            })),
        });
    } catch (err) {
        console.error('[MAINTENANCE] 목록 조회 오류: ', err.message);
        return res.status(500).json({ success: false, message: '서버오류발생' });
    }
});



// (정비 결과 대분류 조회는 GET /api/codes?group=RESP10 으로 이동)

// GET /api/maintenances/:id (상세 조회)
router.get('/:id', async (req, res) => {
    const { id } = req.params;

    try {
        const { rows } = await pool.query(DETAIL_QUERY, [id]);

        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: '해당 유지보수 찾을 수 없음' });
        }

        const row = rows[0];
        return res.status(200).json({
            success: true,
            data: {
                id:            row.id,
                work_type:     row.work_type,
                description:   row.description,
                result:        row.result,
                result_category_id: row.result_category_id,
                result_category_nm: row.result_category_nm,
                ai_summary:    row.ai_summary,
                status:        row.status,
                scheduled_at:  row.scheduled_at,
                completed_at:  row.completed_at,
                ar_user_id: row.ar_user_id,
                ar_user_name:    row.ar_user_name,
                equipment: {
                    id:          row.equipment_id,
                    name:        row.equipment_name,
                    mr_space_id: row.mr_space_id,
                },
                manual: row.manual_id ? {
                    id:          row.manual_id,
                    title:       row.manual_title,
                    category:    row.manual_category,
                    content_url: row.content_url,
                } : null,
                latest_alarm: row.alarm_id ? {
                    id:          row.alarm_id,
                    alarm_code:  row.alarm_code,
                    severity:    row.severity,
                    description: row.alarm_desc,
                    triggered_at: row.triggered_at,
                } : null,
            },
        });
    } catch (err) {
        console.error('[MAINTENANCE] 상세 조회 오류: ', err.message);
        return res.status(500).json({ success: false, message: '서버오류발생' });
    }
});




// 5. PATCH /api/maintenances/:id (상태/결과 저장)
//    body: { status, result_category_id?, result?, ai_summary? }
//    - result_category_id: RSLT01~05. 없으면 result 값(코드 또는 이름)으로 찾는다.
//    - 저장 시 result = 결과 이름, result_category_id = 코드
//    - status='completed' 이면 결과 분류가 반드시 있어야 하고 completed_at = NOW()
router.patch('/:id', async (req, res) => {
    const { id } = req.params;
    const { status, result_category_id, result, ai_summary } = req.body;

    if (!status) {
        return res.status(400).json({ success: false, message: 'status 값 필요' });
    }

    try {
        const key = (result_category_id || result || '').trim();
        let category = null;
        if (key) {
            const { rows: codes } = await pool.query(RESULT_CODE_QUERY, [key]);
            category = codes[0] || null;
            if (!category) {
                return res.status(400).json({ success: false, message: `알 수 없는 결과 분류: ${key}` });
            }
        }
        if (status === 'completed' && !category) {
            return res.status(400).json({ success: false, message: '완료 저장에는 결과 분류(result_category_id)가 필요합니다.' });
        }

        const { rows } = await pool.query(UPDATE_QUERY, [
            status,
            category ? category.code_nm : null,
            category ? category.code : null,
            ai_summary || null,
            status,
            id,
        ]);

        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: '해당 유지보수를 찾을 수 없음' });
        }

        return res.status(200).json({ success: true, data: rows[0] });
    } catch (err) {
        console.error('[MAINTENANCE] 업데이트 오류: ', err.message);
        return res.status(500).json({ success: false, message: '서버오류발생' });
    }
});


// POST /api/maintenances (유지보수 작업 등록, API 목록 #10)
//   body: { equipment_id, work_type, scheduled_at, description?, ar_user_id?, manual_id?, alarm_id? }
router.post('/', async (req, res) => {
    const { equipment_id, work_type, description, scheduled_at, ar_user_id, manual_id, alarm_id } = req.body || {};

    if (!equipment_id || !work_type || !scheduled_at) {
        return res.status(400).json({
            success: false,
            message: 'equipment_id, work_type, scheduled_at 은 필수입니다.',
        });
    }

    try {
        const { rows } = await pool.query(
            `INSERT INTO maintenance
                (equipment_id, manual_id, alarm_id, work_type, description, scheduled_at, ar_user_id, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'scheduled')
             RETURNING *`,
            [equipment_id, manual_id || null, alarm_id || null, work_type, description || null,
                scheduled_at, ar_user_id || null]
        );
        return res.status(201).json({ success: true, data: rows[0] });
    } catch (err) {
        console.error('[MAINTENANCE] 등록 오류:', err.message);
        // 22P02: uuid 형식 오류, 23503: 없는 설비·매뉴얼·사용자
        if (err.code === '22P02' || err.code === '23503') {
            return res.status(400).json({ success: false, message: '설비·매뉴얼·사용자 값을 확인하세요.' });
        }
        return res.status(500).json({ success: false, message: '서버 오류' });
    }
});


module.exports = router;