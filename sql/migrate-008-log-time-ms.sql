-- ประวัติการใช้งาน: เก็บเวลาละเอียดถึง 1/100 วินาที (แสดง dd/mm/yyyy hh:mm:ss.ss และเรียงรายการที่เกิดในวินาทีเดียวกันได้ถูกต้อง)
-- แถวเดิมจะได้ .00
ALTER TABLE activity_logs MODIFY created_at TIMESTAMP(2) NOT NULL DEFAULT CURRENT_TIMESTAMP(2);
ALTER TABLE check_logs MODIFY created_at TIMESTAMP(2) NOT NULL DEFAULT CURRENT_TIMESTAMP(2);
