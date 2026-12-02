-- หน้าจัดการข้อมูล: เรียงรายการที่แก้ไข/เพิ่มล่าสุดไว้บนสุด (ORDER BY updated_at DESC, id DESC) ให้เร็วแม้ข้อมูลเยอะ
ALTER TABLE packings ADD INDEX idx_updated (updated_at, id);
