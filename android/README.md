# RNP Checker (Android)

แอป Android สำหรับเครื่อง handheld ใช้งานเฉพาะ **Checker** (Ref Check / Cross Ref Check) ของเว็บ Packing

- UI แบบ native (ไม่มี WebView) ขนาด APK ~80 KB เปิดเร็ว ยิงต่อเนื่องได้ทันทีโดยไม่ต้องรอผล
- รองรับเครื่องยิง: **keyboard wedge** (Enter / Tab / ขึ้นบรรทัดใหม่) และ **broadcast intent** ของ Zebra DataWedge (ตั้งโปรไฟล์ให้อัตโนมัติ), Honeywell, Urovo, iData, Chainway, Newland, Sunmi, Seuic
- ซ่อนคีย์บอร์ดบนจอเป็นค่าเริ่มต้น (ปุ่ม `Aa` เปิดเมื่อต้องพิมพ์เอง) ตัดอักขระส่วนเกินจากเครื่องยิงแบบเดียวกับเว็บ (`*`, `^`, ตัวอักษร Codabar A-D หน้า/ท้าย, AIM ID เช่น `]C0`, อักขระควบคุม) และแก้ตัวอักษรที่ยิงผ่านคีย์บอร์ดภาษาไทยให้อัตโนมัติ
- แจ้งผลด้วยสีเต็มจอ กรอบกระพริบเมื่อไม่ตรง/ไม่พบ เสียง และการสั่น พร้อมประวัติการตรวจวันนี้
- ค้นหาทุก Operation Date ไม่ต้องเลือกวันที่ (ตั้งแต่ 1.3.3) ตัดช่องว่างในเลขที่ยิงออกทั้งหมด
- Cross Ref Check (ตั้งแต่ 1.2.0) เหมือนหน้าเว็บ: เลือกเช็ค 2 จุด / 3 จุด ช่องยิงช่องเดียว กรอกตามลำดับ Box No. → Waybill No. → Label TW กรอบสถานะแดง (ยังไม่ได้กรอก) / เขียว (กรอกแล้วและพบ) / แดงทึบ (ไม่ตรง พร้อมค่าที่ถูกต้อง) ใช้ `POST /api/checker/scan` จึงต้องอัปเดตเว็บก่อน
- Ref Check แสดงคำตอบตัวใหญ่ (ยิง Waybill → Box No., ยิง Box → Waybill No.)
- **3. บันทึก Dimension** (ตั้งแต่ 1.4.0, ลำดับใหม่ตั้งแต่ 1.4.1) 1. ถ่ายรูป (เปิดแอปกล้องของเครื่อง) → 2. ยิง Box No → 3–6. พิมพ์ Weight / Length / Width / Height (Enter ทีละช่อง แป้นตัวเลขขึ้นเอง) → Enter/Tab ที่ Height ขึ้นหน้าต่าง "บันทึก?" (ตั้งแต่ 1.4.2) ปุ่มตกลงถูกเลือกไว้ กด Enter อีกครั้ง = 7. บันทึก แล้วถ่ายรูปกล่องถัดไปได้ทันที ถ้ายิง Box No ก่อนถ่ายรูป แอปเปิดกล้องให้และเก็บเลขกล่องไว้ รูปย่อเหลือด้านยาว 1600 px เก็บใน storage ของแอป ตอนบันทึกเปลี่ยนชื่อเป็น `YYYYMMDD_เลขกล่อง.jpg` คิว upload ทำงานเบื้องหลัง (เก็บคิวไว้ใน `files/dim/queue.json` ปิดแอปหรือไม่มีสัญญาณก็ส่งต่อได้) แจ้งเตือนมุมขวาบนเมื่อ upload เข้า Google Drive เสร็จ แล้วลบรูปในเครื่อง ใช้ `POST /api/dimension` และ `GET /api/dimension/status` จึงต้องอัปเดตเว็บก่อน ไม่ต้องขอสิทธิ์กล้อง (ใช้แอปกล้องผ่าน `PhotoProvider`)
- **พิมพ์ waybill label จาก Ref Check** (ตั้งแต่ 1.5.0) เหมือนหน้าเว็บ: ถ้าเลขที่ยิงมีใบปะหน้าจาก PDF แอปถาม "พิมพ์ waybill label?" ใต้ผลตรวจ กด Enter ในช่องยิงที่ว่าง = ใช่ ยิงเลขใหม่ = ตรวจเลขถัดไป (ไม่พิมพ์) พิมพ์ไป XP-420B ผ่าน Bluetooth SPP (ต้อง pair ใน Android ก่อน), BLE (ไม่ต้อง pair แต่ Android ขอสิทธิ์ตำแหน่งเพื่อค้นหา) หรือ USB (สาย OTG) เลือกเครื่องพิมพ์ครั้งเดียว ค่าการพิมพ์เก็บในเครื่อง handheld แยกจากที่บันทึกไว้กับบัญชีบนเว็บ ใช้ `/waybill/label/:id.tspl` (`Printer.java`, `PrintBar.java`) จึงต้องอัปเดตเว็บก่อน
- ปุ่ม "ของทุกคน" ที่ประวัติการตรวจวันนี้ (ตั้งแต่ 1.5.0)
- Honeywell (ตั้งแต่ 1.5.1): ระหว่างใช้แอป ตัวสแกนจะไม่เปิดเบราว์เซอร์เมื่อยิง QR ที่เป็นลิงก์ (`DPR_LAUNCH_BROWSER=false`) เพราะเครื่องที่ล็อกด้วย Honeywell Launcher จะขึ้น "You have no permission to run this application"
- Android 5.0 ขึ้นไป (minSdk 21, targetSdk 34)

## เข้าสู่ระบบ
แอปไม่ใช้ Google login ในเครื่องโดยตรง ให้เปิดเว็บบนคอมพิวเตอร์ → เมนู **แอป Android (Checker)** (`/app/pair`) แล้วยิง QR ด้วยเครื่อง handheld
QR เป็นรหัสเลขฐาน 16 6 หลัก (ตั้งแต่ 1.5.0) ยิงหรือพิมพ์เองก็ได้ ใช้ได้ครั้งเดียวต่อ 1 เครื่อง ใส่ผิดเกิน 20 ครั้งใน 10 นาทีต่อ IP จะถูกพักการใช้ แอปรุ่น 1.4.2 หรือเก่ากว่าอ่านรหัสสั้นไม่ได้ ให้ใช้ QR แบบยาวที่ `/app/pair?old=1`
(QR มีอายุ 10 นาที, token ของแอปมีอายุ 180 วัน, ระงับผู้ใช้ในเมนู "ผู้ใช้งาน" แล้วแอปจะใช้ไม่ได้ทันที)
ทางเลือก: ปุ่ม "เข้าสู่ระบบด้วย Google ผ่านเบราว์เซอร์" ในแอป (`/app/login`)

เซิร์ฟเวอร์ใช้ใบรับรองแบบ self-signed แอปจะแสดง SHA-256 ให้กด "เชื่อถือ" ครั้งแรกครั้งเดียว
เซิร์ฟเวอร์เริ่มต้นของแอปคือ `https://10.80.0.9` (เปลี่ยนได้ที่เมนู ⋮)

## Build
ไม่ต้องใช้ Android Studio / Gradle ใช้แพ็กเกจของ Ubuntu:
```bash
sudo apt-get install android-sdk-platform-23 aapt dalvik-exchange zipalign apksigner default-jdk
KEYSTORE=/path/rnp-checker-release.jks KS_ALIAS=rnpchecker KS_PASS=... android/build.sh
cp android/build/rnp-checker.apk public/app/rnp-checker.apk   # ให้เว็บแจก APK ที่ /app/download
```
ต้องใช้ keystore เดิมทุกครั้งที่ออกเวอร์ชันใหม่ (ไม่อย่างนั้นเครื่องต้องถอนแอปก่อนติดตั้ง) และเพิ่ม `versionCode` ใน `AndroidManifest.xml` + `VERSION` ใน `BuildInfo.java`
ห้าม commit keystore ขึ้น repo
