const express = require('express');
const router = express.Router();
const { pool } = require('./db');
const { MSG } = require('./ws_messages');

// 지원 요청(AR이 걸고 MR이 받는 원격지원 통화) - remote_support 테이블 사용 (구 video_call)
// (initiator/receiver platform이 이미 AR/MR/monitoring 뭐든 되게 설계돼 있었는데 실제로 쓰인 적은
// 없었음). MR이 항상 헤드셋을 쓰고 있는 게 아니라서 1회성 팝업 알림 대신, 수락되기 전까지
// status='ringing'으로 DB에 남아있는 큐 방식으로 구현한다 - MR은 아무 때나 목록을 열어 확인 가능.

const LIST_QUERY =
    `SELECT vc.id, vc.initiator_id, vc.receiver_id, vc.initiator_platform, vc.receiver_platform,
        vc.status, vc.channel_name, vc.created_at, vc.started_at, vc.ended_at, vc.maintenance_log_id,
        m.description AS maintenance_description, m.work_type, m.manual_id,
        mn.title AS manual_title,
        e.id AS equipment_id, e.name AS equipment_name,
        t.user_nm AS initiator_name
     FROM remote_support vc
     LEFT JOIN maintenance m ON m.id = vc.maintenance_log_id
     LEFT JOIN manual mn ON mn.id = m.manual_id
     LEFT JOIN equipment e ON e.id = m.equipment_id
     LEFT JOIN user_info t ON t.user_id = vc.initiator_id
     WHERE vc.receiver_platform = 'MR'`;

// 2026-08-26: "이미 끝난 지원요청 말고 새로 수신된 지원요청이 1페이지에 떠야 해" - started_at은
// 수락(accept)돼야만 채워져서, 정렬 기준으로 쓰면 아직 응답 안 한(ringing) 새 요청이 NULL이라
// 맨 뒤로 밀려버렸다(started_at이 있는 지나간 통화들이 먼저 나옴). id는 gen_random_uuid()라
// 생성 순서와 무관해서 대체할 수도 없다 - 생성 시각을 담는 created_at 컬럼을 추가하고, 상태
// 우선순위(대기중 > 진행중 > 종료/거절) 다음에 최신순으로 정렬한다.
const ORDER_BY =
    `ORDER BY
        CASE vc.status
            WHEN 'ringing' THEN 0
            WHEN 'active' THEN 1
            ELSE 2
        END,
        vc.created_at DESC`;

function toRow(row) {
    return {
        id: row.id,
        initiator_id: row.initiator_id,
        initiator_name: row.initiator_name,
        receiver_id: row.receiver_id,
        initiator_platform: row.initiator_platform,
        receiver_platform: row.receiver_platform,
        status: row.status,
        channel_name: row.channel_name,
        created_at: row.created_at,
        started_at: row.started_at,
        ended_at: row.ended_at,
        maintenance_log_id: row.maintenance_log_id,
        // MR이 수락 시 이 설비의 디지털 트윈(EquipmentMarker.equipmentId) 앞으로 텔레포트하기 위해 필요
        equipment_id: row.equipment_id,
        equipment_name: row.equipment_name,
        maintenance_description: row.maintenance_description,
        work_type: row.work_type,
        // 작업 가이드(WorkGuidePanel)가 이 매뉴얼의 스텝 목록을 불러오는 데 씀
        manual_id: row.manual_id,
        manual_title: row.manual_title,
    };
}

// 1. POST /api/support-calls - AR이 지원 요청을 건다
router.post('/', async (req, res) => {
    const { initiator_id, maintenance_log_id } = req.body;

    if (!initiator_id) {
        return res.status(400).json({ success: false, message: 'initiator_id는 필수입니다.' });
    }

    try {
        // 2026-10-23: 같은 유지보수 건에 끝나지 않은 이전 요청/통화가 남아 있으면 먼저 종료한다 - AR 앱이 꺼지거나
        // 통화를 정식으로 안 끊고 넘어가면 ringing/active가 그대로 쌓여서, MR이 이미 죽은 요청을 수락해
        // "연결 대기 중"에 멈추는 일이 있었다. 진행 중이던 통화는 MR 도크도 닫히도록 call_end를 보낸다.
        if (maintenance_log_id) {
            const { rows: stale } = await pool.query(
                `UPDATE remote_support SET status = 'ended', ended_at = NOW()
                  WHERE maintenance_log_id = $1 AND status IN ('ringing', 'active')
                  RETURNING id, channel_name, status`,
                [maintenance_log_id]
            );
            for (const s of stale) {
                console.log('[SUPPORT_CALL] 새 요청 전에 이전 요청 정리:', s.id);
                notifyCallEnded(s, 'AR');
            }
        }

        const { rows } = await pool.query(
            `INSERT INTO remote_support
                (id, initiator_id, receiver_id, initiator_platform, receiver_platform, status, channel_name, maintenance_log_id)
             VALUES
                (gen_random_uuid(), $1, 'ANY', 'AR', 'MR', 'ringing', 'support_' || gen_random_uuid(), $2)
             RETURNING *`,
            [initiator_id, maintenance_log_id || null]
        );

        const row = rows[0];

        try {
            const { sendTo } = require('./ws');
            sendTo('MR', { type: MSG.SUPPORT_CALL_REQUEST, id: row.id });
        } catch (wsErr) {
            console.warn('[SUPPORT_CALL] WS 알림 실패(MR 미접속 등):', wsErr.message);
        }

        console.log('[SUPPORT_CALL] 지원 요청 생성:', row.id);
        return res.status(201).json({ success: true, data: toRow(row) });
    } catch (err) {
        console.error('[SUPPORT_CALL] 생성 오류:', err.message);
        return res.status(500).json({ success: false, message: '서버 오류' });
    }
});

// 2. GET /api/support-calls?status=ringing - MR이 대기 중인 요청 목록 조회 (기본: ringing만)
router.get('/', async (req, res) => {
    const { status } = req.query;

    try {
        const query = status
            ? `${LIST_QUERY} AND vc.status = $1 ${ORDER_BY}`
            : `${LIST_QUERY} ${ORDER_BY}`;
        const { rows } = status ? await pool.query(query, [status]) : await pool.query(query);

        return res.status(200).json({ success: true, data: rows.map(toRow) });
    } catch (err) {
        console.error('[SUPPORT_CALL] 목록 조회 오류:', err.message);
        return res.status(500).json({ success: false, message: '서버 오류' });
    }
});

// (원격지원 결과 선택지 조회는 GET /api/codes?group=RESP11 으로 이동)

// 3. GET /api/support-calls/:id - AR이 자기 요청이 수락/거절됐는지 폴링으로 확인
router.get('/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const { rows } = await pool.query(`${LIST_QUERY.replace('WHERE', 'WHERE vc.id = $1 AND')}`, [id]);
        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: '해당 요청을 찾을 수 없습니다.' });
        }
        return res.status(200).json({ success: true, data: toRow(rows[0]) });
    } catch (err) {
        console.error('[SUPPORT_CALL] 상세 조회 오류:', err.message);
        return res.status(500).json({ success: false, message: '서버 오류' });
    }
});

// 4. PATCH /api/support-calls/:id/accept - MR이 수락
router.patch('/:id/accept', async (req, res) => {
    const { id } = req.params;
    const { receiver_id } = req.body;

    try {
        const { rows } = await pool.query(
            `UPDATE remote_support SET status = 'active', started_at = NOW(), receiver_id = COALESCE($2, receiver_id)
             WHERE id = $1 AND status = 'ringing' RETURNING *`,
            [id, receiver_id || null]
        );

        if (rows.length === 0) {
            return res.status(409).json({ success: false, message: '이미 처리된 요청이거나 찾을 수 없습니다.' });
        }

        const row = rows[0];
        try {
            const { sendTo } = require('./ws');
            sendTo('AR', { type: MSG.SUPPORT_CALL_ACCEPTED, id: row.id, channel_name: row.channel_name });
        } catch (wsErr) {
            console.warn('[SUPPORT_CALL] WS 알림 실패:', wsErr.message);
        }

        return res.status(200).json({ success: true, data: toRow(row) });
    } catch (err) {
        console.error('[SUPPORT_CALL] 수락 오류:', err.message);
        return res.status(500).json({ success: false, message: '서버 오류' });
    }
});

// 5. PATCH /api/support-calls/:id/reject - MR이 거절
router.patch('/:id/reject', async (req, res) => {
    const { id } = req.params;

    try {
        const { rows } = await pool.query(
            `UPDATE remote_support SET status = 'missed' WHERE id = $1 AND status = 'ringing' RETURNING *`,
            [id]
        );

        if (rows.length === 0) {
            return res.status(409).json({ success: false, message: '이미 처리된 요청이거나 찾을 수 없습니다.' });
        }

        const row = rows[0];
        try {
            const { sendTo } = require('./ws');
            sendTo('AR', { type: MSG.SUPPORT_CALL_REJECTED, id: row.id });
        } catch (wsErr) {
            console.warn('[SUPPORT_CALL] WS 알림 실패:', wsErr.message);
        }

        return res.status(200).json({ success: true, data: toRow(row) });
    } catch (err) {
        console.error('[SUPPORT_CALL] 거절 오류:', err.message);
        return res.status(500).json({ success: false, message: '서버 오류' });
    }
});

// 통화가 끝났음을 상대 기기에 WS로 알린다. by = 끊은 쪽('AR'|'MR') - 그 반대쪽에만 보낸다(모르면 양쪽).
// 2026-10-23: 예전엔 /end가 DB만 바꿔서, AR이 통화를 끊어도 MR 도크가 열린 채 남았다(MR은 WS call_end로만
// 통화 종료를 안다). 받는 쪽은 이미 끝난 통화의 call_end를 무시하므로 중복으로 가도 안전하다.
function notifyCallEnded(row, by) {
    if (!row.channel_name) return;
    const targets = by === 'AR' ? ['MR'] : by === 'MR' ? ['AR'] : ['MR', 'AR'];
    try {
        const { sendTo } = require('./ws');
        for (const t of targets) sendTo(t, { type: MSG.CALL_END, channelName: row.channel_name, id: row.id });
    } catch (wsErr) {
        console.warn('[SUPPORT_CALL] 통화 종료 WS 알림 실패:', wsErr.message);
    }
}

// 6. PATCH /api/support-calls/:id/end?by=AR|MR - 통화 종료 (AR/MR 어느 쪽이든)
router.patch('/:id/end', async (req, res) => {
    const { id } = req.params;

    try {
        const { rows: before } = await pool.query(`SELECT status FROM remote_support WHERE id = $1`, [id]);
        if (before.length === 0) {
            return res.status(404).json({ success: false, message: '해당 요청을 찾을 수 없습니다.' });
        }

        const { rows } = await pool.query(
            `UPDATE remote_support SET status = 'ended', ended_at = COALESCE(ended_at, NOW())
              WHERE id = $1 RETURNING *`,
            [id]
        );

        // 이미 끝난 건은 다시 알리지 않는다(같은 통화를 양쪽이 각자 /end 해도 call_end는 한 번만).
        if (before[0].status !== 'ended') notifyCallEnded(rows[0], req.query.by);

        return res.status(200).json({ success: true, data: toRow(rows[0]) });
    } catch (err) {
        console.error('[SUPPORT_CALL] 종료 오류:', err.message);
        return res.status(500).json({ success: false, message: '서버 오류' });
    }
});

// 7. PATCH /api/support-calls/:id/result - MR이 원격지원 결과 저장
router.patch('/:id/result', async (req, res) => {
    const { id } = req.params;
    const { support_result, support_note } = req.body;
    const ALLOWED = ['RSUP01', 'RSUP02', 'RSUP03', 'RSUP04']; // system_code RESP11 (원격지원결과 구분)
    if (!ALLOWED.includes(support_result))
        return res.status(400).json({ success: false, message: 'support_result 값이 올바르지 않습니다.' });
    try {
        const { rows } = await pool.query(
            `UPDATE remote_support
                SET support_result = $2, support_note = $3, support_saved_at = NOW(),
                    status   = CASE WHEN status <> 'ended' THEN 'ended' ELSE status END,
                    ended_at = COALESCE(ended_at, NOW())
              WHERE id = $1 RETURNING *`,
            [id, support_result, support_note || null]
        );
        if (rows.length === 0)
            return res.status(404).json({ success: false, message: '해당 통화를 찾을 수 없습니다.' });
        return res.status(200).json({ success: true, data: toRow(rows[0]) });
    } catch (err) {
        console.error('[SUPPORT_CALL] 결과 저장 오류:', err.message);
        return res.status(500).json({ success: false, message: '서버 오류' });
    }
});

module.exports = router;
