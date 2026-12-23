-- แนวการพิมพ์ใบปะหน้าของแต่ละ template (ตั้งที่ Maintenance › Template ใบปะหน้า) และ template ของใบปะหน้าแต่ละใบ (src/labels.js)
ALTER TABLE waybill_labels ADD COLUMN template_id INT NULL COMMENT 'waybill_templates.id, 0 = ไม่ตรงกับ template ใด, NULL = ยังไม่ได้ตรวจ' AFTER file;
ALTER TABLE waybill_templates ADD COLUMN orient ENUM('auto','portrait','landscape') NOT NULL DEFAULT 'auto' COMMENT 'แนวการพิมพ์' AFTER zones;
