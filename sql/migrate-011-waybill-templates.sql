-- Import waybill (PDF): template ใบปะหน้าแต่ละแบบ และจุดที่จะอ่าน Waybill No. / Box No. (ตั้งได้ที่ Maintenance)
-- zones = {"waybill":{x,y,w,h,re},"box":{...},"piece":{...}} ตำแหน่งเป็นสัดส่วน 0-1 ของหน้า นับจากมุมซ้ายบน (src/labelread.js)
SET NAMES utf8mb4;
CREATE TABLE IF NOT EXISTS waybill_templates (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  zones TEXT NOT NULL,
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
