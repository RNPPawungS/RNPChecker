-- Cross Ref Check แบบช่องยิงเดียว: เช็ค 2 จุด (p2 = Box No. + Waybill No.) และ 3 จุด (p3 = + Label No.)
-- input3 เก็บ Label No. ของการเช็ค 3 จุด
ALTER TABLE check_logs
  MODIFY check_order ENUM('wb','bw','p2','p3') NULL,
  ADD COLUMN input3 VARCHAR(64) NULL AFTER input2;
