-- ใบปะหน้าที่แยกจาก PDF ทีละใบ (Import Waybill): ไฟล์อยู่ใน WAYBILL_LABEL_DIR ใช้พิมพ์จาก Ref Check และเทียบกับ Google Sheet (src/labels.js)
CREATE TABLE IF NOT EXISTS waybill_labels (
  id INT AUTO_INCREMENT PRIMARY KEY,
  box_no VARCHAR(64) NOT NULL,
  waybill_no VARCHAR(64) NOT NULL UNIQUE,
  file VARCHAR(255) NOT NULL,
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
