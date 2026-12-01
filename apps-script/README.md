# ติดตั้งตัวอ่านอีเมลธนาคาร (Google Apps Script)

Apps Script จะทำงานในบัญชี Gmail ที่ได้รับอีเมลจาก K BIZ แล้วทำ 3 อย่าง

1. **อ่านอีเมล** `Result of ... (Success)` จาก `kbiz@kasikornbank.com` ทุกชั่วโมง แล้วบันทึกลงชีต `Transactions`
   - ไม่นับอีเมล `Status ... (Approved)` เพราะเป็นรายการเดียวกัน จะทำให้ยอดซ้ำ
   - กันรายการซ้ำด้วย "หมายเลขอ้างอิง"
2. **แยกรหัสโครงการ** โดยใช้ **คำแรก** ของ "บันทึกของท่าน / บันทึกช่วยจำ" เป็นรหัส
   - `25-PHU40 ค่าเหล็ก` → โครงการ `25-PHU40`
   - `HQ เงินเดือน` → โครงการ `HQ`
   - หมายเหตุว่างหรือ `-` → "ไม่ระบุโครงการ" (ย้ายเข้าโครงการเองได้ในหน้า Dashboard)
3. **ส่งอีเมลแจ้งเตือน** เมื่อโครงการใช้งบถึงเกณฑ์ (ค่าเริ่มต้น 80%) และอีกครั้งเมื่อเกิน 100%

## ขั้นตอนติดตั้ง (ประมาณ 10 นาที)

> ต้องทำในบัญชี Google ที่ **ได้รับอีเมล K BIZ**

1. สร้าง Google Sheet ใหม่ ตั้งชื่อเช่น `PHUMINA Expense`
2. เมนู **ส่วนขยาย (Extensions) → Apps Script**
3. ลบโค้ดเดิม แล้ววางโค้ดทั้งหมดจาก [`Code.gs`](./Code.gs) แล้วกดบันทึก
4. เลือกฟังก์ชัน `setup` แล้วกด **Run**
   - ระบบจะขอสิทธิ์อ่าน Gmail / แก้ Sheet / ส่งอีเมล ให้กดอนุญาต
   - เปิด **Execution log** แล้วคัดลอกค่า `API_TOKEN = ...` เก็บไว้
5. เลือกฟังก์ชัน `syncAndAlert` แล้วกด **Run** เพื่อดึงอีเมลย้อนหลังครั้งแรก
   - ถ้ามีอีเมลเยอะ รอบเดียวอาจไม่ครบ ระบบจะดึงต่อเองทุกชั่วโมง หรือกด Run ซ้ำก็ได้
   - เปลี่ยนวันเริ่มดึงย้อนหลังได้ที่ `CONFIG.BACKFILL_FROM`
6. กด **Deploy → New deployment → Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
   - กด Deploy แล้วคัดลอก **Web app URL** (`https://script.google.com/macros/s/.../exec`)
7. เปิด `dashboard.html` → แท็บ **ตั้งค่า / นำเข้า** → วาง URL กับ Token → กด **เชื่อมต่อ**

> **เรื่องความปลอดภัย:** ใครก็ตามที่มีทั้ง URL **และ** Token จะอ่านข้อมูลการเงินได้ อย่าแชร์ Token
> ถ้าคิดว่า Token หลุด ให้ลบ `API_TOKEN` ใน Project Settings → Script properties แล้วรัน `setup` ใหม่เพื่อสร้าง Token ใหม่

## โครงสร้างชีต

| ชีต | คอลัมน์ | หมายเหตุ |
|---|---|---|
| `Transactions` | ref, date, amount, fee, code, desc, note, payee, bank, type, override, messageId | `override` = โครงการที่กำหนดเองจาก Dashboard (`-` = บังคับไม่ระบุ) |
| `Projects` | code, name, budget, aliases, start, end, status | `aliases` = ชื่อเรียกอื่นที่ใช้ในหมายเหตุ คั่นด้วย `,` เช่น `บ้านนนท์,นนท์` |
| `Tasks` | id, project, name, start, end, progress, owner | ใช้แสดง Timeline |
| `Settings` | key, value | `warnPct` (เกณฑ์ %), `alertEmails` (อีเมลรับแจ้งเตือน คั่นด้วย `,`) |

แก้ไขข้อมูลได้ทั้งจาก Dashboard หรือแก้ในชีตโดยตรง

## เมื่อแก้โค้ด

หลังแก้ `Code.gs` ต้อง **Deploy → Manage deployments → Edit → Version: New version** ไม่อย่างนั้น Web app ยังใช้โค้ดเก่า

## ฟังก์ชันที่รันเองได้

| ฟังก์ชัน | ใช้ทำอะไร |
|---|---|
| `setup` | สร้างชีต, Token, ตั้ง trigger รายชั่วโมง |
| `syncAndAlert` | ดึงอีเมลใหม่แล้วเช็กงบทันที |
| `resetSync` | เริ่มดึงย้อนหลังใหม่ตั้งแต่ `BACKFILL_FROM` (รายการเดิมไม่ซ้ำ) |
