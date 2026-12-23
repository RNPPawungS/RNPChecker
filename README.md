# RNP Checker (packing)

เว็บแอปจัดการและตรวจสอบข้อมูลกล่องพัสดุ ใช้งานที่ `https://packing.rnpexpress.co.th` (ภายในองค์กร)

**Stack:** Node.js 22 (Express + EJS) · MySQL 8 · Nginx · Google OAuth

## ฟีเจอร์
- **Login ด้วย Google** ใช้บัญชี Google ใดก็ได้ ผู้ใช้คนแรกเป็น admin ส่วนผู้ใช้ใหม่ต้องรอ admin อนุมัติ (เมนู "ผู้ใช้งาน")
  - admin เพิ่มผู้ใช้ล่วงหน้าด้วย email ได้ (เข้าสู่ระบบด้วย Google ของ email นั้นได้ทันทีไม่ต้องรออนุมัติ) และลบผู้ใช้ได้ ผู้ใช้ที่ลบจะเข้าเว็บและแอปไม่ได้ แต่ประวัติการ Import / การตรวจ / การใช้งานยังแสดง email เดิม ถ้ากลับมา login ใหม่ต้องรออนุมัติอีกครั้ง
- **จัดการข้อมูล** Box No. / Waybill No. / Operation Date เรียงรายการที่เพิ่ม แก้ไข หรือ Import ล่าสุดไว้บนสุด (migration 009 เพิ่ม index) ค้นหา กรองช่วงวันที่ (dd/mm/yyyy) เพิ่ม แก้ไข ลบ ส่งออก Excel (ถ้าไม่ได้ค้นหาหรือเลือกช่วงวันที่ จะถามยืนยันก่อน เพราะอาจใช้เวลานาน)
  - ปุ่ม **ดาวน์โหลด Template** (.xlsx) และ **Import ข้อมูล** (.xlsx / .csv) ถ้า Waybill ซ้ำจะอัปเดตทับ มีหน้าผลการ import รายแถว (เพิ่มใหม่ / อัปเดต / ไม่เปลี่ยนแปลง / ผิดพลาด พร้อมค่าก่อน-หลัง) ดาวน์โหลดผลเป็น Excel ได้ และหน้า **ประวัติ Import**
- **Import Waybill (PDF)** (ปุ่มในหน้าจัดการข้อมูล) ส่งไฟล์ใบปะหน้า 1 หน้าต่อ 1 กล่อง ระบบอ่าน Waybill No. และ Box No. จากตำแหน่งที่ตั้งไว้ของแต่ละ template (เลือก template อัตโนมัติรายหน้า หรือเลือกเองได้) แสดงตารางให้ตรวจและแก้ไข แล้วจึงบันทึก (ยึดข้อมูลในระบบเป็นหลัก: ถ้า Waybill อยู่กล่องอื่น หรือกล่องมี Waybill อื่นอยู่แล้ว จะไม่บันทึกทับ แต่ขึ้นว่า "Box No ใน pdf ไม่ถูกต้อง" / "AWB ใน pdf ไม่ถูกต้อง") (ผลอยู่ใน **ประวัติ Import**) Operation Date เลือกในหน้าจอ ค่าเริ่มต้นคือวันนี้ ([src/waybill.js](src/waybill.js), [src/labelread.js](src/labelread.js))
  - PDF ที่มีข้อความ (Aramex, SF, ไปรษณีย์ไทย, Taiwan) อ่านจากข้อความโดยตรง PDF ที่เป็นรูปภาพ (UPS) อ่าน Waybill No. จากบาร์โค้ด และ Box No. ด้วย OCR บนเซิร์ฟเวอร์ (ไม่ส่งข้อมูลออกภายนอก) พร้อมแสดงรูปให้เทียบ
  - **แยกใบปะหน้า** เมื่อบันทึกแล้ว แต่ละหน้าถูกแยกเป็น PDF 1 ใบ ตั้งชื่อตาม Box No. พร้อม PNG ขาวดำขนาดเท่าใบจริงที่ใช้ส่งไปเครื่องพิมพ์ (วาดด้วย PDFium เพราะ PDF.js วาดฟอนต์จีน DFKai-SB ผิด) เก็บใน `WAYBILL_LABEL_DIR` (ตาราง `waybill_labels`, migration 012) ลบอัตโนมัติหลัง `WAYBILL_LABEL_DAYS` วัน (ค่าเริ่มต้น 90) ค้นหา เปิด และพิมพ์ได้ที่ จัดการข้อมูล › ใบปะหน้า ([src/labels.js](src/labels.js))
  - **เทียบกับ Google Sheet** (ใช้การตั้งค่า Connector ด้านล่าง) เขียนเลขที่อ่านได้ลง `ocr_box` / `ocr_waybill` ของแถวที่ `CTN NO.` ตรงกัน (ถ้าไม่มีใช้แถวที่ `AWB` ตรงกัน) เลขที่ไม่ตรงขึ้นพื้นหลังสีแดง และใส่ `Remark` ว่า "Box No ใน pdf ไม่ถูกต้อง" หรือ "AWB ใน pdf ไม่ถูกต้อง" (ข้อความเดิมในช่องยังอยู่) ใบที่ยังไม่ตรงหรือยังไม่พบใน sheet จะเทียบซ้ำทุก 10 นาที นาน 14 วัน เมื่อแก้แล้วสีและข้อความจะหายเอง ([src/labelsheet.js](src/labelsheet.js))
  - **พิมพ์ที่ Xprinter XP-420B** ใช้ protocol เดียวกับโปรเจกต์ xp420b (TSPL ผ่าน Bluetooth SPP / BLE) ต้องใช้ Chrome หรือ Edge ผ่าน https ครั้งแรกกด "เลือกเครื่องพิมพ์" จากนั้นเว็บเชื่อมต่อเองเมื่อสั่งพิมพ์และต่อค้างไว้ กด "ตัดการเชื่อมต่อ" หรือตั้งเวลาตัดในตั้งค่าการพิมพ์ เพื่อให้เครื่องอื่นใช้เครื่องพิมพ์ต่อได้ (SPP จำเครื่องพิมพ์ข้ามการโหลดหน้า ส่วน BLE ต้องเลือกใหม่เมื่อโหลดหน้า เว้นแต่เปิด `chrome://flags/#enable-experimental-web-platform-features`) ([src/tspl.js](src/tspl.js), [public/xp420b.js](public/xp420b.js)) ส่งเฉพาะส่วนที่มีหมึก (BITMAP หลายชิ้น + BAR) ให้ได้ภาพเดียวกับทั้งใบ เลือกส่งทั้งภาพแบบเดิมได้ในตั้งค่าการพิมพ์
  - **เครื่องพิมพ์ default** เลือก SPP, BLE หรือ USB ได้ ตอบ "ใช่" แล้วพิมพ์ไปเครื่องนั้นทันที SPP และ USB จำเครื่องไว้หลังโหลดหน้าใหม่ BLE เบราว์เซอร์ให้เลือกใหม่ 1 ครั้งต่อการโหลดหน้า USB ใช้ WebUSB (Chrome / Edge บน Linux และ Android) บน Windows ใช้ไม่ได้เมื่อไดรเวอร์เครื่องพิมพ์ของ Windows จับเครื่องอยู่ ([src Chromium](https://github.com/chromium/chromium/blob/main/services/device/usb/usb_interface_detach_allowlist.cc))
  - **เครื่องพิมพ์ในคอม** พิมพ์ PNG ของใบปะหน้าผ่านไดรเวอร์ที่ติดตั้งในคอม (USB บน Windows) ใช้ได้ทุกเบราว์เซอร์ เบราว์เซอร์จะเปิดหน้าต่างพิมพ์ทุกครั้ง เว้นแต่เปิด Chrome / Edge ด้วย `--kiosk-printing` ซึ่งพิมพ์ไปเครื่องพิมพ์เริ่มต้นของ Windows ทันที (วิธีตั้งแสดงในหน้าเว็บ) ความเข้มและความเร็วตั้งในไดรเวอร์ ต้องตั้งขนาดกระดาษในไดรเวอร์ให้เท่าป้าย (100 × 150 มม.) ถ้าเล็กกว่า Chrome / Edge จะย่อป้ายลง และหน้าเว็บจะเตือนพร้อมขนาดกระดาษที่วัดได้
  - **บังคับขนาดป้ายที่เครื่องพิมพ์ USB (Windows)** ดาวน์โหลด `packing-print.cmd` จากแถบเครื่องพิมพ์แล้วดับเบิลคลิก 1 ครั้งต่อคอม (ไม่ต้องใช้สิทธิ์ admin ติดตั้งที่ `%LOCALAPPDATA%\PackingPrint` และ shortcut ในโฟลเดอร์ Startup) โปรแกรมรอที่ `127.0.0.1:19420` รับเฉพาะคำสั่งจากหน้าเว็บของ `BASE_URL` แล้วส่ง TSPL แบบ RAW ผ่าน Windows ขนาดป้ายจึงมาจากเว็บ ไม่ใช่กระดาษในไดรเวอร์ และโปรแกรมอื่นยังพิมพ์ได้ ลบออกโดยลบ shortcut (`shell:startup`) และโฟลเดอร์นั้น ([src/packing-print.cmd](src/packing-print.cmd))
  - **บันทึกไว้กับบัญชีของฉัน** เก็บเครื่องพิมพ์ default ชื่อเครื่องพิมพ์ BLE และค่าการพิมพ์ต่อผู้ใช้ (`users.printer`, migration 013) ใช้ได้ทุกเครื่องที่เข้าสู่ระบบ รายการของเบราว์เซอร์จะแสดงเฉพาะเครื่องชื่อนั้น (เบราว์เซอร์ไม่ให้เว็บเห็นหรือเชื่อมต่อด้วย MAC address) ไม่ต้อง pair ก่อน
  - **พิมพ์ผ่าน SPP จาก Ubuntu** ต้องให้ ModemManager ข้ามพอร์ตเครื่องพิมพ์ ไม่เช่นนั้นคำสั่ง AT จะแทรกในงานพิมพ์และเครื่องค้าง: สร้าง `/etc/udev/rules.d/99-xp420b-ignore-modemmanager.rules` ที่มี `ACTION!="remove", SUBSYSTEM=="tty", KERNEL=="rfcomm*", ENV{ID_MM_PORT_IGNORE}="1"` แล้วรัน `sudo udevadm control --reload` และปิดเปิดเครื่องพิมพ์
  - ใบปะหน้าที่มีหลาย Box No. (เช่น `81000-1 81000-2 81000-3`) ใช้จุด "ชิ้นที่" (`2 OF 3`) เลือกเลขของหน้านั้น
  - **ตั้งจุดอ่าน** ที่ Maintenance › Template ใบปะหน้า (เฉพาะ admin): เลือกไฟล์ตัวอย่าง ลากกรอบไปวางบนเลข ระบบทดสอบอ่านให้ทันที เพิ่ม / แก้ไข / ปิด / ลบ template ได้ เก็บในตาราง `waybill_templates` (migration 011)
  - **แนวการพิมพ์** ตั้งได้ต่อ template ที่หน้าเดียวกัน: อัตโนมัติ (ค่าเริ่มต้น หมุนเมื่อพิมพ์ได้ใหญ่ขึ้นชัดเจน) แนวตั้ง (ตาม PDF) หรือแนวนอน (หมุน 90°) มีภาพตัวอย่างก่อนบันทึก ใช้กับทุกช่องทางพิมพ์รวมถึงแอป Android และมีผลกับใบที่ import ไว้แล้ว (migration 014)
- **เชื่อม Google Sheet (Connector)** เซิร์ฟเวอร์อ่าน sheet `DATA` ของ Google Sheet ทุก 60 วินาที แถวที่ช่อง `flag_upload` ยังว่างคือแถวใหม่ จะถูก Import เหมือนอัปโหลดไฟล์ (`DATE` → Operation Date ตัดเวลาออก, `CTN NO.` → Box No., `AWB` → Waybill No. ทำความสะอาดเลขแบบเดียวกับการสแกน ถ้า `CTN NO.` / `AWB` มีช่องว่างจะ Import แบบตัดช่องว่างออก และเขียนในช่อง `remark` ว่า "CTN NO. มีช่องว่าง (space)" / "AWB มีช่องว่าง (space)") แล้วเขียน `true` ลง `flag_upload` ของแถวที่บันทึกแล้ว และ `false` ของแถวที่ Import ไม่ได้ ผลอยู่ในหน้า **ประวัติ Import** (ผู้ Import = `google-sheet@connector`) และ **ประวัติการใช้งาน** (การกระทำ "Import ผ่าน Google Sheet (Connector)" พร้อมจำนวน record) admin กด "ตรวจ Sheet ตอนนี้" ในหน้าประวัติ Import ได้
  - แถวที่ Import ไม่ได้ (ไม่มี AWB / ไม่มีวันที่ / วันที่ผิด format ฯลฯ) จะถูกเขียน `false` ใน `flag_upload` และแสดงเป็น "ผิดพลาด" ในผล Import · ถ้า sheet มีคอลัมน์ `Remark` (หรือ `remarks` / `หมายเหตุ`) จะเขียนสาเหตุลงช่องนั้นด้วย เช่น `Import ไม่ได้: ไม่มี AWB` (ถ้าในช่องมีข้อความอยู่แล้วจะต่อท้ายหลัง ` | `) และเมื่อแก้แล้ว Import ผ่าน (`true`) ถ้าช่อง Remark มีสาเหตุ `Import ไม่ได้: ...` อยู่ จะล้างช่องนั้นให้ว่าง · ทุกรอบจะตรวจเฉพาะแถวที่ `flag_upload` ยังว่าง (ไม่ใช่ true / false) ถ้าแก้ข้อมูลแถวที่เป็น false แล้ว ให้ลบค่าในช่อง `flag_upload` ออก รอบถัดไปจะ Import ให้ · AWB ซ้ำกันหลายแถว ใช้แถวล่างสุด
  - Import ทีละรายการเท่านั้น ถ้ามีคนอัปโหลดไฟล์จากหน้าเว็บระหว่างที่ sheet กำลัง Import หน้าเว็บจะขึ้นหน้าจอ "กรุณารอสักครู่" แล้วบันทึกต่อให้เองเมื่อเสร็จ ([src/lock.js](src/lock.js))
- **ประวัติการใช้งาน** admin เห็นการใช้งานของผู้ใช้ทุกคน (กรองตามผู้ใช้ได้) ผู้ใช้ทั่วไปเห็นเฉพาะของตัวเอง ใครทำอะไรเมื่อไร (เวลา dd/mm/yyyy hh:mm:ss.ss ล่าสุดอยู่บนสุด): เข้า/ออกจากระบบ, เข้าสู่ระบบแอป Android, เพิ่ม/แก้ไข/ลบข้อมูล, Import, ส่งออก Excel, ดาวน์โหลด Template, จัดการผู้ใช้ และการตรวจของ Checker ตัวกรองอยู่ที่หัวคอลัมน์แบบ Google Sheets (กดรูปกรวย): เวลา (ช่วงวันที่ / วันนี้ / 7 / 30 วันล่าสุด), ผู้ใช้ และการกระทำ (ติ๊กเลือกได้หลายรายการ), รายละเอียด (ค้นหาข้อความ) ตัวกรองที่ใช้อยู่แสดงเป็นป้ายด้านบน กด × เพื่อเอาออกทีละอัน หรือกด "ล้างตัวกรอง" เพื่อล้างทั้งหมด แสดงหน้าละ 100 รายการ ล่าสุดก่อน เลื่อนหน้าด้วยปุ่ม « ‹ › » หรือพิมพ์เลขหน้าในช่อง "หน้า X จาก Y" (ดึงจากฐานข้อมูลเฉพาะ 100 แถวของหน้านั้น หน้าครึ่งหลังนับจากรายการเก่าสุด จึงเร็วทั้งหน้าแรกและหน้าสุดท้าย)
- **Maintenance** (เฉพาะ admin) แสดงพื้นที่ดิสก์ (แบบ `df`) หน่วยความจำ / swap / CPU load ขนาดฐานข้อมูลทั้งหมดและรายตาราง และจำนวน log (`activity_logs` + `check_logs`) **Auto keep log** เลือกจาก pull down เก็บ log ย้อนหลัง 7 วัน / 14 วัน / 1 เดือน / 3 เดือน (หรือไม่ลบอัตโนมัติ) แก้ไขและ Purge ได้เฉพาะ `pawung.s@rnpexpress.co.th` (เปลี่ยนได้ที่ `LOG_SETTINGS_EMAILS` ใน `.env` คั่นด้วย ,) admin คนอื่นเห็นแบบอ่านอย่างเดียว กดบันทึกแล้วระบบลบ log ที่เก่ากว่านั้นอัตโนมัติทุก 6 ชั่วโมง ปุ่ม **Purge** ลบทันที (ถามยืนยันพร้อมจำนวนที่จะลบ) ทุกครั้งบันทึกในประวัติการใช้งาน ข้อมูลพัสดุและประวัติ Import ไม่ถูกลบ ค่าตั้งเก็บในตาราง `app_settings` (migration 007)
- **Checker** (รองรับเครื่องยิงบาร์โค้ด)
  - *Ref Check* ใส่ Waybill No. จะได้ Box No. ใส่ Box No. จะได้รายการ Waybill ถ้ามีใบปะหน้าจาก Import Waybill (PDF) จะถาม "พิมพ์ waybill label?" (เลือก "ใช่" ไว้ให้ กด Enter เพื่อพิมพ์ หรือยิงเลขถัดไปได้เลยถ้าไม่พิมพ์)
  - *Cross Ref Check* เลือก **เช็ค 2 จุด** (Box No. + Waybill No.) หรือ **เช็ค 3 จุด** (Box No. + Waybill No. + Label No.) มีช่องยิง barcode / พิมพ์เลขช่องเดียว ใส่เลขไหนก่อนก็ได้ ระบบแยกเองว่าเป็น Box No. หรือ Waybill No. (จากข้อมูลทุก Operation Date) ในแบบ 3 จุด กรอกตามลำดับ Box No. → Waybill No. → Label TW (เลขเดียวกับ Box No.) เมื่อมี Box และ Waybill แล้ว เลขกล่องหรือเลขที่ไม่อยู่ในข้อมูล (เช่นมี TW นำหน้า) คือ Label TW และแสดงเลขกล่องย่อยพร้อมขีด (787832 → 78783-2) ส่วนเลขที่ไม่พบก่อนถึงขั้น Label จะขึ้น "ไม่พบในระบบ" กรอบสถานะแสดงแต่ละช่อง: สีแดง = ยังไม่ได้กรอก, สีเขียว = กรอกแล้วและพบในข้อมูล เมื่อครบทุกช่องจะตรวจทันที (Waybill ต้องอยู่ใน Box ที่ยิง และ Label No. ต้องเป็นเลข Box No. ของ Waybill นั้น จะมีตัวอักษรนำหน้า เช่น TW ได้) แสดงผลตรง/ไม่ตรงพร้อมเสียง ถ้าไม่ตรงจะขึ้นรายการที่ไม่ตรงพร้อมค่าที่ถูกต้อง แล้วเลขถัดไปเริ่มชุดใหม่ (`POST /api/checker/scan`; แอป Android ยังใช้ `/api/checker/cross` แบบเดิม)
  - เลขกล่องย่อย (กล่อง 5 หลัก + `-n` เช่น `51000-1`) ยิงได้ทั้ง `51000-1` และ `510001` (ไม่มีขีด) ใช้กับ Ref Check, Cross Ref Check และแอป Android
  - ค้นหาทุก Operation Date (ไม่ต้องเลือกวันที่ เพราะ Box No. / Waybill No. ไม่ซ้ำข้ามวัน; วันที่ที่แอปเวอร์ชันเก่าส่งมาจะถูกข้าม) ทำความสะอาดเลขที่ยิงมาให้อัตโนมัติ (ดู [src/barcode.js](src/barcode.js)): ตัดช่องว่างทุกตำแหน่ง, ตัด `*` (Code 39), `^` หน้า/ท้าย, ตัวอักษร start/stop ของ Codabar A-D / T N E (เช่น `D3867497060D` → `3867497060`), รหัสชนิดบาร์โค้ด AIM เช่น `]C0` `]F0`, อักขระควบคุม (STX/ETX, GS/FNC1, Enter, Tab) และแปลงตัวอักษรที่พิมพ์ผิดเพราะคีย์บอร์ดเป็นภาษาไทย ใช้กับแอป Android, หน้าข้อมูล (ค้นหา/เพิ่ม) และไฟล์ที่อัปโหลดด้วย โดยไม่ต้องอัปเดตแอป มีบันทึกประวัติการตรวจ

- **บันทึก Dimension** (Checker แท็บ 3 บนเว็บ และแท็บ 3 ของแอป Android 1.4.0 ขึ้นไป) ขั้นตอน: 1. ถ่ายรูปกล่อง → 2. ยิง Box No → 3. Weight (kg) → 4. Length → 5. Width → 6. Height (cm) → 7. บันทึก (ตั้งแต่แอป 1.4.1 ถ่ายรูปเป็นขั้นตอนแรก ถ้ายิง Box No ก่อนถ่ายรูป ระบบเปิดกล้องให้และเก็บเลขกล่องไว้) กด Enter ทีละช่อง (ทศนิยม 2 ตำแหน่งอัตโนมัติ) Enter หรือ Tab ที่ Height ขึ้นหน้าต่าง "บันทึก?" ปุ่มตกลงถูกเลือกไว้ กด Enter อีกครั้งเพื่อบันทึกได้ทันที (Esc / ยกเลิก กลับไปช่อง Height) ฟอร์มว่างพร้อมยิงกล่องถัดไปทันที ส่วนรูปส่งไป server เบื้องหลัง (ส่งพร้อมกันได้หลายกล่อง) server บันทึกแถวลงตาราง `dimensions` (migration 010) แล้ว upload รูปเข้า Google Drive ชื่อ `YYYYMMDD_เลขกล่อง.jpg` ตั้งให้ "ทุกคนที่มีลิงก์ดูได้" เขียนลิงก์ลง `img_url` แล้วลบรูปบน server ส่วนแอป Android ลบรูปในเครื่องเมื่อได้ลิงก์กลับมา และขึ้นแจ้งเตือนมุมขวาบน "Upload กล่อง … เสร็จแล้ว" ยิงกล่องเดิมซ้ำ = บันทึกทับแถวเดิม (เตือนก่อน และลบรูปเก่าใน Drive) upload ไม่สำเร็จจะลองใหม่อัตโนมัติ (30 วินาที ขยายจนถึง 30 นาที) ถ้าแอปไม่มีสัญญาณ รูปรออยู่ในเครื่องและส่งต่อเองเมื่อกลับมาออนไลน์ ([src/dimension.js](src/dimension.js), [src/drive.js](src/drive.js))
  - **จัดการข้อมูล** แบ่ง 2 แท็บ: *Dispatch Check* (หน้าเดิม) และ *ชั่งน้ำหนัก* (รูป, Box No, Weight, Length, Width, Height, img_url, ค้นหา, กรองวันที่/สถานะรูป, แก้ไขตัวเลข, ลบ (ย้ายรูปใน Google Drive ไปถังขยะด้วย Drive ลบถาวรใน 30 วัน ถ้าลบไม่ได้จะแจ้งเตือน), ส่งออก Excel, ปุ่มลองใหม่สำหรับรูปที่ upload ไม่สำเร็จ)
  - **Map ไฟล์ Dimension** (ปุ่มต่อจากส่งออก Excel ในแท็บชั่งน้ำหนัก) เลือกไฟล์ .xlsx ที่มีคอลัมน์ Box No ระบบหา Box No ในตาราง `dimensions` แถวที่พบจะเติม Weight / Length / Width / Height และระบายสีเขียว (รวมช่อง Box No) ส่วนอื่นของไฟล์คงเดิม (ไม่มีคอลัมน์ไหนจะเพิ่มต่อท้ายหัวตาราง) หน้าจอแสดงทีละขั้นตอน (ส่งไฟล์ อ่านไฟล์ หัวตาราง ค้นหา Map สร้างไฟล์) พร้อมตารางผลพบ/ไม่พบ แล้วดาวน์โหลด `<ชื่อเดิม>_mapped.xlsx` (เก็บไว้ 30 นาที) ([src/dimmap.js](src/dimmap.js))
  - ตั้งค่า: ใช้ service account เดียวกับ Google Sheet (`GOOGLE_SERVICE_ACCOUNT_FILE`) แชร์ folder ให้เป็น Editor folder ค่าเริ่มต้นคือ `1I291CfLJV9nAw0ZyKuBnZwItGFQK5LR_` (เปลี่ยนได้ที่ `GOOGLE_DRIVE_FOLDER_ID` ใน `.env`) **service account ไม่มีพื้นที่ใน My Drive ของตัวเอง** ถ้า folder อยู่ใน My Drive ของผู้ใช้ Google จะตอบ "Service Accounts do not have storage quota" (แสดงในหน้าชั่งน้ำหนัก) ให้ย้าย folder ไปไว้ใน Shared Drive แล้วเพิ่ม service account เป็นสมาชิก รูปที่รอจะ upload ต่อเอง
- **3 ภาษา ไทย / English / 繁體中文 (จีนตัวเต็ม)** สลับด้วยปุ่มธงมุมขวาบน (ไทย / สหราชอาณาจักร / จีน) ค่าเริ่มต้นภาษาไทย ระบบจำภาษาที่เลือกไว้ในเบราว์เซอร์ 1 ปี คำแปลภาษาอังกฤษอยู่ใน `src/i18n.js` ภาษาจีนอยู่ใน `src/i18n-zh.js` ข้อความในหน้าเว็บเขียนเป็นภาษาไทยแล้วครอบด้วย `t('...')` เมื่อเพิ่มข้อความใหม่ให้เพิ่มคำแปลทั้ง 2 ไฟล์ (ถ้าภาษาจีนยังไม่มี จะแสดงภาษาอังกฤษแทน)
- **แอป Android (Checker)** สำหรับเครื่อง handheld ดาวน์โหลดและจับคู่เครื่องได้ที่เมนู "แอป Android (Checker)" รายละเอียดใน [android/README.md](android/README.md)

## โครงสร้าง
```
src/        app.js (routes หลัก), dimension.js (บันทึก Dimension / ชั่งน้ำหนัก), dimmap.js (Map ไฟล์ Dimension), waybill.js (Import Waybill PDF + template), labelread.js (อ่านเลขจากใบปะหน้า), labels.js (ใบปะหน้าที่แยกแล้ว), labelsheet.js (เทียบใบปะหน้ากับ sheet), tspl.js (งานพิมพ์ XP-420B), drive.js (upload รูปเข้า Google Drive), imports.js (Import), importcore.js (บันทึก Import), sheet.js (Google Sheet connector), lock.js (Import ทีละรายการ), activity.js (ประวัติการใช้งาน), maintenance.js (Maintenance / Auto keep log), checker.js, barcode.js (ทำความสะอาดเลขบาร์โค้ด), appauth.js (login ของแอป Android), parse.js (อ่าน Excel/CSV), db.js, i18n.js / i18n-zh.js (คำแปล EN / 繁體中文)
views/      หน้าเว็บ (EJS)
public/     CSS
sql/        schema.sql (ติดตั้งใหม่), migrate-*.sql (อัปเกรดฐานข้อมูลเดิม)
android/    แอป Android (Checker) + build.sh
deploy/     install.sh (ติดตั้งครั้งแรก), update.sh (อัปเดต + backup), packing.service, nginx-packing.conf
```

## ติดตั้งครั้งแรก (Ubuntu 24.04, รันเป็น root)
```bash
git clone https://github.com/RNPPawungS/RNPChecker.git /opt/packing-src
bash /opt/packing-src/deploy/install.sh
ln -sf /opt/packing-src/deploy/pull-update.sh /usr/local/bin/packing-update
nano /opt/packing/.env          # ใส่ GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET
systemctl restart packing
```
สคริปต์จะติดตั้ง Nginx, MySQL, Node.js 22 สร้างฐานข้อมูลและไฟล์ `.env` (สุ่มรหัสผ่าน DB / session secret ให้) และใบรับรอง HTTPS แบบ self-signed

Google OAuth redirect URI: `https://packing.rnpexpress.co.th/auth/google/callback`

## อัปเดตเวอร์ชันจาก GitHub
บนเซิร์ฟเวอร์มีโค้ดจาก repo นี้อยู่ที่ `/opt/packing-src` (git clone) ส่วนเว็บที่รันจริงอยู่ที่ `/opt/packing`
```bash
packing-update --check   # ดูว่ามี commit ใหม่บน GitHub หรือไม่ (ยังไม่อัปเดต)
packing-update           # ดึงโค้ดล่าสุดจาก branch main แล้วอัปเดตเว็บ
```
`packing-update` (= `deploy/pull-update.sh`) จะ `git pull` แล้วเรียก `deploy/update.sh` ซึ่งสำรองโค้ดและ mysqldump ไว้ที่ `/root/packing-backup-<เวลา>` คัดลอกโค้ดใหม่ (ไม่แตะ `.env`) รัน migration ที่ยังไม่ได้ลง แล้วรีสตาร์ท และบันทึก commit ที่ลงไว้ใน `/opt/packing/REVISION`

ตั้งค่าครั้งแรกบนเซิร์ฟเวอร์ที่ติดตั้งไว้แล้ว:
```bash
apt-get install -y git
git clone https://github.com/RNPPawungS/RNPChecker.git /opt/packing-src
ln -sf /opt/packing-src/deploy/pull-update.sh /usr/local/bin/packing-update
packing-update
```
ถ้าภายหลังเปลี่ยน repo เป็น private ต้องเพิ่ม deploy key (read-only) ให้เซิร์ฟเวอร์ แล้วเปลี่ยน remote เป็น `git@github.com:RNPPawungS/RNPChecker.git`

## เชื่อม Google Sheet (ตั้งค่าครั้งเดียว)
ต้องมีหัวคอลัมน์ `DATE`, `CTN NO.`, `AWB`, `flag_upload` ในแถวแรกของ sheet `DATA` (ตำแหน่งคอลัมน์ไม่สำคัญ) และถ้ามีคอลัมน์ `Remark` จะใช้เขียนสาเหตุของแถวที่ Import ไม่ได้ (ไม่บังคับ)
- **เขียนผลเช็ค Checker กลับลง Sheet:** เมื่อสแกนผ่าน (Ref Check พบข้อมูล / Cross Ref Check ตรง) ระบบจะเขียนค่าแบบ Raw String (`valueInputOption: RAW`) ลงคอลัมน์ `I: flag_check`, `J: flag_ref`, `K: flag_cross`, `L: check_datetime` (`YYYYMMDD_HHMMSS` จากเวลาเครื่อง Handheld หรือเวลาเซิร์ฟเวอร์) โดย Ref Check เขียน `flag_check="true"`, `flag_ref="true"` และ Cross Ref Check เขียน `flag_check="true"`, `flag_cross="true"` หากยิงซ้ำทั้ง 2 โหมดจะคงค่า flag เดิมไว้ไม่ทับกัน และอัปเดต `check_datetime` เป็นเวลาล่าสุด (หากหัวคอลัมน์ยังไม่มีในแถวที่ 1 และคอลัมน์ I–L ว่าง ระบบจะสร้างหัวคอลัมน์ให้)

1. **สร้าง service account** ที่ [Google Cloud Console](https://console.cloud.google.com/) (ใช้ project เดียวกับ Google OAuth ของเว็บได้)
   - APIs & Services → Library → เปิด **Google Sheets API**
   - IAM & Admin → Service Accounts → Create service account (ตั้งชื่อเช่น `packing-sheet` ไม่ต้องให้ role)
   - เข้า service account นั้น → Keys → Add key → Create new key → JSON จะได้ไฟล์ .json มา 1 ไฟล์ (เก็บเป็นความลับ)
2. **แชร์ Google Sheet** ให้ email ของ service account (เช่น `packing-sheet@<project>.iam.gserviceaccount.com`) เป็น **Editor** (ต้องเป็น Editor เพื่อเขียน `flag_upload`; ถ้าองค์กรห้ามแชร์ออกนอกโดเมน ให้ admin ของ Google Workspace อนุญาตก่อน)
3. **ใส่ไฟล์ key บนเซิร์ฟเวอร์** แล้วตั้งค่า `.env`
   ```bash
   # คัดลอกไฟล์ .json ขึ้นเซิร์ฟเวอร์ (เช่น scp) แล้ว
   mv <ไฟล์>.json /opt/packing/google-service-account.json
   chown packing:packing /opt/packing/google-service-account.json && chmod 600 /opt/packing/google-service-account.json
   nano /opt/packing/.env
   #   GOOGLE_SHEET_ID=13S5QiATVXvOyoVg_5N57oheQjAEuhZU_2DLGeAl1Ay0
   #   GOOGLE_SHEET_TAB=DATA
   #   GOOGLE_SERVICE_ACCOUNT_FILE=/opt/packing/google-service-account.json
   systemctl restart packing
   journalctl -u packing -n 20 --no-pager   # ต้องเห็น "google sheet connector: tab "DATA", every 60s"
   ```
4. เปิดหน้า **ประวัติ Import** ดูการ์ด "Google Sheet Connector" (ตรวจล่าสุด / Import ล่าสุด / ข้อผิดพลาด)

ครั้งแรกจะ Import ทุกแถวที่ `flag_upload` ยังว่าง (Waybill ที่มีอยู่แล้วจะเป็น "ไม่เปลี่ยนแปลง" หรือ "อัปเดต") ถ้าไม่ต้องการข้อมูลเก่า ให้ใส่ `true` (หรือ `false`) ใน `flag_upload` ของแถวเก่าก่อน หรือตั้ง `SHEET_START_ROW` เป็นแถวที่ต้องการเริ่ม
ไฟล์ key อยู่นอกโฟลเดอร์โค้ด `packing-update` จึงไม่ลบหรือเขียนทับ

## ตั้งค่า (`.env`)
ดู `.env.example` ห้าม commit ไฟล์ `.env` จริงขึ้น repo

## ดูแลระบบ
- สถานะ: `systemctl status packing` · log: `journalctl -u packing -f`
- ย้อนเวอร์ชัน: `cp -a /root/packing-backup-<เวลา>/{src,views,public,package.json} /opt/packing/ && systemctl restart packing`
