-- เครื่องพิมพ์ XP-420B และค่าการพิมพ์ที่ผู้ใช้บันทึกไว้กับบัญชีของตัวเอง (src/labels.js, public/xp420b.js)
ALTER TABLE users ADD COLUMN printer TEXT NULL COMMENT 'JSON: kind, name (BLE), set, at';
