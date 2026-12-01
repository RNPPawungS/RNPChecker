-- ค่าตั้งระบบ (เมนู Maintenance): เช่น log_keep = ระยะเวลาเก็บ log ย้อนหลัง (off / 7d / 14d / 1m / 3m)
CREATE TABLE IF NOT EXISTS app_settings (
  k VARCHAR(64) PRIMARY KEY,
  v VARCHAR(255) NULL,
  updated_by INT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
