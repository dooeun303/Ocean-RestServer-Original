// AR 설비 정보 조회 (API 목록 #6 GET /api/ar/device/{uuid}, AR 전용 응답 포맷)
// QR 촬영 조회(DG_01) 화면에서 쓰는 설비 이름·유형·상태와 최근 점검일을 한 번에 준다.

const express = require('express');
const router = express.Router();
const { pool } = require('./db');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 최근 점검일 = 그 설비의 완료된 유지보수 중 가장 최근 completed_at
const AR_EQUIPMENT_QUERY =
  'SELECT e.id, e.name, e.equipment_type, e.model, e.serial_no, e.status, e.installed_at,' +
  ' p.plant_nm, ' +
  ' (SELECT MAX(m.completed_at) FROM maintenance m' +
  '   WHERE m.equipment_id = e.id AND m.status = \'completed\') AS last_inspected_at' +
  ' FROM equipment e' +
  ' LEFT JOIN plant_info p ON p.plant_id = e.plant_id' +
  ' WHERE e.id = $1';

// GET /api/ar/device/:uuid
router.get('/:uuid', async (req, res) => {
  const { uuid } = req.params;
  if (!UUID_REGEX.test(uuid)) {
    return res.status(400).json({ success: false, message: '유효한 UUID 형식이 아닙니다' });
  }

  try {
    const { rows } = await pool.query(AR_EQUIPMENT_QUERY, [uuid]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: '해당 장비를 찾을 수 없습니다' });
    }

    const row = rows[0];
    return res.status(200).json({
      success: true,
      data: {
        equipmentId:     row.id,
        equipmentName:   row.name,
        equipmentType:   row.equipment_type,
        model:           row.model,
        serialNo:        row.serial_no,
        status:          row.status,
        installedAt:     row.installed_at,
        plantName:       row.plant_nm,
        lastInspectedAt: row.last_inspected_at, // 완료된 유지보수가 없으면 null
      },
    });
  } catch (err) {
    console.error('[AR] 설비 조회 오류:', err.message);
    return res.status(500).json({ success: false, message: '서버 오류가 발생했습니다' });
  }
});

module.exports = router;
