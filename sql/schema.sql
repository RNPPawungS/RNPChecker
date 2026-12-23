CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  google_id VARCHAR(64) NULL UNIQUE,  -- NULL = added by email, not signed in yet
  email VARCHAR(255) NOT NULL,
  name VARCHAR(255),
  picture TEXT,
  role ENUM('admin','user') NOT NULL DEFAULT 'user',
  status ENUM('pending','active','disabled') NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  last_login_at TIMESTAMP NULL,
  deleted_at TIMESTAMP NULL,          -- deleted users stay so upload / check history keeps their email
  printer TEXT NULL,                  -- JSON: the label printer and print settings the user saved (labels.js)
  INDEX idx_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS uploads (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  filename VARCHAR(255) NOT NULL,
  file_size INT NULL,
  total_rows INT NOT NULL DEFAULT 0,
  inserted_rows INT NOT NULL DEFAULT 0,
  updated_rows INT NOT NULL DEFAULT 0,
  unchanged_rows INT NOT NULL DEFAULT 0,
  error_rows INT NOT NULL DEFAULT 0,
  status ENUM('processing','done','failed') NOT NULL DEFAULT 'done',
  message VARCHAR(500) NULL,
  duration_ms INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS packings (
  id INT AUTO_INCREMENT PRIMARY KEY,
  box_no VARCHAR(64) NOT NULL,
  waybill_no VARCHAR(64) NOT NULL UNIQUE,
  operation_date DATE NOT NULL,
  upload_id INT NULL,
  created_by INT NULL,
  updated_by INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_box (box_no),
  INDEX idx_date (operation_date),
  INDEX idx_updated (updated_at, id),
  FOREIGN KEY (upload_id) REFERENCES uploads(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS upload_rows (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  upload_id INT NOT NULL,
  line_no INT NOT NULL,
  box_no VARCHAR(64),
  waybill_no VARCHAR(64),
  operation_date DATE NULL,
  raw_date VARCHAR(64) NULL,
  status ENUM('inserted','updated','unchanged','error') NOT NULL,
  message VARCHAR(500) NULL,
  old_box_no VARCHAR(64) NULL,
  old_operation_date DATE NULL,
  INDEX idx_upload_status (upload_id, status),
  FOREIGN KEY (upload_id) REFERENCES uploads(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS check_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  mode ENUM('ref','cross') NOT NULL,
  check_order ENUM('wb','bw','p2','p3') NULL,
  input1 VARCHAR(64) NOT NULL,
  input2 VARCHAR(64) NULL,
  input3 VARCHAR(64) NULL,
  result ENUM('found','match','mismatch','not_found') NOT NULL,
  detail VARCHAR(500) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_created (created_at),
  INDEX idx_user (user_id, created_at),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ประวัติการใช้งาน (เมนูสำหรับผู้ดูแลระบบ): ใครทำอะไร เมื่อไร
-- เก็บ email ไว้ในแถวด้วย เพราะผู้ใช้ที่ไม่เคยเข้าสู่ระบบถูกลบออกจากตาราง users ได้
-- การตรวจของ Checker อยู่ใน check_logs อยู่แล้ว (หน้าประวัติการใช้งานแสดงรวมกัน)
CREATE TABLE IF NOT EXISTS activity_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  email VARCHAR(255) NULL,
  action VARCHAR(32) NOT NULL,
  meta TEXT NULL,
  ref VARCHAR(255) NULL,
  ip VARCHAR(45) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_created (created_at),
  INDEX idx_user (user_id, created_at),
  INDEX idx_action (action, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ค่าตั้งระบบ (เมนู Maintenance): เช่น log_keep = ระยะเวลาเก็บ log ย้อนหลัง (off / 7d / 14d / 1m / 3m)
CREATE TABLE IF NOT EXISTS app_settings (
  k VARCHAR(64) PRIMARY KEY,
  v VARCHAR(255) NULL,
  updated_by INT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ประวัติการใช้งาน: เก็บเวลาละเอียดถึง 1/100 วินาที (แสดง dd/mm/yyyy hh:mm:ss.ss และเรียงรายการที่เกิดในวินาทีเดียวกันได้ถูกต้อง)
-- แถวเดิมจะได้ .00
ALTER TABLE activity_logs MODIFY created_at TIMESTAMP(2) NOT NULL DEFAULT CURRENT_TIMESTAMP(2);
ALTER TABLE check_logs MODIFY created_at TIMESTAMP(2) NOT NULL DEFAULT CURRENT_TIMESTAMP(2);
CREATE TABLE IF NOT EXISTS dimensions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  box_no VARCHAR(255) NOT NULL COMMENT 'เก็บเลขกล่อง แสดงในระบบว่า Box No',
  weight FLOAT NOT NULL COMMENT 'เก็บน้ำหนัก(กก) แสดงในระบบว่า Weight',
  length FLOAT NOT NULL COMMENT 'เก็บความยาว(ซม) แสดงในระบบว่า Length',
  width FLOAT NOT NULL COMMENT 'เก็บความกว้าง(ซม) แสดงในระบบว่า Width',
  height FLOAT NOT NULL COMMENT 'เก็บความสูง(ซม) แสดงในระบบว่า Height',
  img_url VARCHAR(255) NULL COMMENT 'เก็บ link สำหรับ link รูปภาพที่ถูก share มาจาก google drive',
  img_name VARCHAR(255) NULL COMMENT 'ชื่อไฟล์ใน Google Drive: YYYYMMDD_เลขกล่อง.jpg',
  drive_file_id VARCHAR(128) NULL,
  photo_file VARCHAR(255) NULL COMMENT 'รูปที่รอ upload บน server (ลบเมื่อ upload เสร็จ)',
  rev INT NOT NULL DEFAULT 1 COMMENT 'เพิ่มทุกครั้งที่บันทึกทับ',
  upload_status ENUM('pending','done','error') NOT NULL DEFAULT 'pending',
  upload_error VARCHAR(500) NULL,
  upload_tries INT NOT NULL DEFAULT 0,
  next_try_at TIMESTAMP NULL,
  uploaded_at TIMESTAMP NULL,
  source ENUM('web','android') NOT NULL DEFAULT 'web',
  created_by INT NULL,
  updated_by INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_box (box_no),
  INDEX idx_updated (updated_at, id),
  INDEX idx_upload (upload_status, next_try_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Import waybill (PDF): template ใบปะหน้าแต่ละแบบ และจุดที่จะอ่าน Waybill No. / Box No. (ตั้งได้ที่ Maintenance)
-- zones = {"waybill":{x,y,w,h,re},"box":{...},"piece":{...}} ตำแหน่งเป็นสัดส่วน 0-1 ของหน้า นับจากมุมซ้ายบน (src/labelread.js)
SET NAMES utf8mb4;
CREATE TABLE IF NOT EXISTS waybill_templates (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  zones TEXT NOT NULL,
  orient ENUM('auto','portrait','landscape') NOT NULL DEFAULT 'auto' COMMENT 'แนวการพิมพ์',
  updated_by INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO waybill_templates (name, zones) VALUES
('Taiwan', '{"waybill":{"x":0.92,"y":0.35,"w":0.06,"h":0.18,"re":"[0-9]{10}"},"box":{"x":0.112,"y":0.468,"w":0.31,"h":0.027,"re":"^[0-9]{8} +([^ ]+)"}}'),
('Aramex', '{"waybill":{"x":0.22,"y":0.07,"w":0.17,"h":0.024,"re":"[0-9]{10,12}"},"box":{"x":0.02,"y":0.518,"w":0.165,"h":0.022,"re":"Ref: *([^ ]+)"}}'),
('ไปรษณีย์ไทย (ตีกลับ)', '{"waybill":{"x":0.2,"y":0.184,"w":0.26,"h":0.03,"re":"[A-Z]{2}[0-9]{9}TH"},"box":{"x":0.02,"y":0.48,"w":0.6,"h":0.17,"re":"หมายเหตุ:.*? - *([^ ]+)"}}'),
('SF Express', '{"waybill":{"x":0.26,"y":0.183,"w":0.37,"h":0.032,"re":"SF[0-9]{10,15}"},"box":{"x":0.03,"y":0.734,"w":0.38,"h":0.024,"re":"NO[.]? *(.+)$"},"piece":{"x":0.105,"y":0.198,"w":0.08,"h":0.028,"re":""}}'),
('UPS (ASIA SDS)', '{"waybill":{"x":0,"y":0.508,"w":0.63,"h":0.2,"re":"1Z[0-9A-Z]{16}"},"box":{"x":0,"y":0.81,"w":0.56,"h":0.028,"re":"No[.]? *1 *[:;.]? *(.+)$"},"piece":{"x":0.62,"y":0,"w":0.115,"h":0.03,"re":""}}');

-- ใบปะหน้าที่แยกจาก PDF ทีละใบ (Import Waybill): ไฟล์อยู่ใน WAYBILL_LABEL_DIR ใช้พิมพ์จาก Ref Check และเทียบกับ Google Sheet (src/labels.js)
CREATE TABLE IF NOT EXISTS waybill_labels (
  id INT AUTO_INCREMENT PRIMARY KEY,
  box_no VARCHAR(64) NOT NULL,
  waybill_no VARCHAR(64) NOT NULL UNIQUE,
  file VARCHAR(255) NOT NULL,
  template_id INT NULL COMMENT 'waybill_templates.id, 0 = ไม่ตรงกับ template ใด, NULL = ยังไม่ได้ตรวจ',
  upload_id INT NULL,
  sheet_state ENUM('pending','match','mismatch','missing','noawb') NOT NULL DEFAULT 'pending' COMMENT 'ผลเทียบกับ CTN NO. / AWB ใน Google Sheet',
  sheet_note VARCHAR(255) NULL,
  created_by INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_box (box_no),
  INDEX idx_state (sheet_state, created_at),
  FOREIGN KEY (upload_id) REFERENCES uploads(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
