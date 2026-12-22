// 사용자(작업자/전문가) 목록 (API 목록 #27 GET /api/users)
const express = require('express');
const router  = express.Router();
const { pool } = require('./db');

// GET /api/users
router.get('/', async (req, res) => {
    try {
        const { rows } = await pool.query(
            'SELECT user_id AS id, user_nm AS name, company, mphone, email FROM user_info ORDER BY user_nm ASC'
        );
        return res.status(200).json({ success: true, data: rows });
    } catch (err) {
        console.error('[USERS] 조회 오류:', err.message);
        return res.status(500).json({ success: false, message: '서버 오류' });
    }
});

module.exports = router;
