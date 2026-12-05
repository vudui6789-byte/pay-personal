# Hướng dẫn chi tiết kết nối Cloudflare Email Routing → Worker `pay-personal`

> Tài liệu đối chiếu trực tiếp với mẫu [Cloudflare Email Routing (`email-storage`)](https://developers.cloudflare.com/email-service/examples/email-routing/email-storage/) và cách **tự động gắn cố định vào Mail Domain của bạn** chỉ với 1 chạm hoặc 1 câu lệnh.

---

## 1. Email nhận được đi vào `pay-personal` như thế nào?

Câu trả lời là **CÓ — đi thẳng vào `pay-personal` theo thời gian thực (24/7, hoàn toàn miễn phí trên Cloudflare Edge, không cần điện thoại hay máy tính mở sẵn)**:

```text
Ngân hàng / Gmail Filter gửi mail
        │
        ▼
  địa chỉ cố định (VD: pay@notify.tenmien.com)
        │  (Bản ghi MX + SPF do Cloudflare Email Routing quản lý)
        ▼
  Cloudflare Email Routing Rule (Action: Send to a Worker → pay-personal)
        │
        ▼
  Hàm `async email(message, env, ctx)` trong src/worker/index.ts
        ├─► Đọc 1 lần `message.raw` -> giải mã MIME bằng `postal-mime`
        ├─► Kiểm tra xác thực nguồn gửi `Authentication-Results` (SPF/DKIM/DMARC)
        ├─► Chống trùng lặp khi SMTP retry bằng `Message-ID` trên bảng `inbound_events` (D1)
        ├─► Nếu là thư xác nhận Forward của Gmail -> hiện mã xác nhận ngay đầu trang Admin UI
        ├─► Tách biến động số dư (Regex ngân hàng VN + Workers AI fallback)
        ├─► Ghi sổ D1 -> Đối soát Payment Link -> Phát loa WebSocket `Ting ting` -> Telegram / Webhook
        └─► (Tuỳ chọn) `message.forward(backupEmail)` gửi giữ 1 bản sao về Gmail cá nhân
```

### So sánh với ví dụ `email-storage` của Cloudflare

| Tiêu chí | Ví dụ `email-storage` của Cloudflare | Trong `pay-personal` hiện tại |
|---|---|---|
| Đọc nội dung mail | Đọc `message.raw` lưu chuỗi thô vào KV | Đọc 1 lần `message.raw` và parse cấu trúc HTML/Text bằng `postal-mime` |
| Chống trùng lặp SMTP retry | Tạo ID ngẫu nhiên `email-${Date.now()}` (cảnh báo dễ ghi trùng khi retry) | Dùng khoá duy nhất `Message-ID` (hoặc SHA-256) trên D1 để chặn trùng 100% |
| Chống giả mạo (Anti-spoofing) | Chưa kiểm tra trong ví dụ cơ bản | Kiểm tra chặt `Authentication-Results` tầng Edge + khớp domain + whitelist người gửi |
| Chuyển tiếp bản sao | `await message.forward("...")` | Hỗ trợ tuỳ chọn `email_backup_forward_to` chạy bất đồng bộ qua `ctx.waitUntil()` |

---

## 2. Nên dùng Root Domain (`tenmien.com`) hay Subdomain (`notify.tenmien.com`)?

- **Dùng Subdomain (Khuyên dùng — VD: `notify.tenmien.com`, `pay.tenmien.com`)**:
  Nếu tên miền gốc `tenmien.com` của bạn **đang dùng Google Workspace, Zoho Mail, Microsoft 365 hoặc webmail khác**, việc bật Email Routing trên subdomain riêng giúp thêm bản ghi MX của Cloudflare **chỉ cho `@notify.tenmien.com`**, hoàn toàn **không làm gián đoạn email công ty `@tenmien.com`**.
- **Dùng Root Domain (`tenmien.com`)**:
  Phù hợp khi tên miền chỉ dùng cho website / hệ thống thanh toán và bạn muốn địa chỉ ngắn gọn dạng `pay@tenmien.com`.

---

## 3. Tự động gắn vào Mail Domain cố định (3 cách)

> Điều kiện trước khi chạy: Worker đã được deploy (`pnpm run deploy`) và tên miền đã trỏ DNS về Cloudflare (trạng thái *Active*).

### Cách 1: 1 lệnh tự động qua Wrangler CLI (Nhanh nhất, không cần tạo API Token)

Hệ thống tích hợp sẵn script [scripts/setup-email-routing.mjs](file:///c:/Users/NAM/Code/pay/pay-personal/scripts/setup-email-routing.mjs) sử dụng trực tiếp phiên `wrangler login` của bạn:

```bash
# Gắn địa chỉ cố định pay@notify.tenmien.com -> Worker pay-personal
pnpm run email:setup -- --domain notify.tenmien.com --address pay@notify.tenmien.com

# Hoặc bật Catch-All (mọi email *@notify.tenmien.com đều đi vào pay-personal)
pnpm run email:setup -- --domain notify.tenmien.com --catch-all

# Kiểm tra trước các lệnh sẽ chạy mà chưa tác động thật (--dry-run)
pnpm run email:setup -- --domain notify.tenmien.com --dry-run
```

Script sẽ tự động:
1. Bật Cloudflare Email Routing và mở/tạo bản ghi MX/SPF cho domain.
2. Kiểm tra trạng thái DNS Email Routing.
3. Tạo Routing Rule `Send to a Worker: pay-personal` (hoặc cập nhật rule `catch-all`).

---

### Cách 2: Tự động 1 chạm ngay trên giao diện Admin UI (`Nguồn nhận thông báo`)

1. Đăng nhập trang quản trị → vào mục **Nguồn nhận thông báo** → chọn tab **Email Domain & Gmail**.
2. Điền **Tên miền / Subdomain** (VD: `notify.tenmien.com`), **Tên hộp thư** (VD: `pay`) hoặc tích **Catch-All**.
3. Tạo 1 **Cloudflare API Token** tối thiểu gồm 3 quyền sau (hoặc đặt biến secret `CF_API_TOKEN` trên Worker):
   - `Zone` → `Zone` → **Read**
   - `Zone` → `DNS` → **Edit**
   - `Zone` → `Email Routing Rules` → **Edit**
4. Bấm **Tự động gắn Domain & Tạo Rule**. Hệ thống gọi API Cloudflare chính thức (`POST /zones/:id/email/routing/dns` và `POST/PUT /zones/:id/email/routing/rules`), lưu lại địa chỉ cố định vào `inbound_email_address` và **không bao giờ lưu API Token vào database**.

---

### Cách 3: Tạo thủ công trên Cloudflare Dashboard

1. Vào **Cloudflare Dashboard** → chọn tên miền của bạn → **Email** → **Email Routing**.
2. Nếu là lần đầu, bấm **Get started / Enable Email Routing** để Cloudflare tự thêm các bản ghi MX và SPF.
3. Nếu muốn nhận trên subdomain (VD: `pay@notify.tenmien.com`), vào tab **Routing Rules** → **Create address** → nhập `pay` và chọn subdomain ở dropdown (Cloudflare tự thêm MX cho subdomain).
4. Ở mục **Action**, chọn **Send to a Worker** → chọn **`pay-personal`** → bấm **Save**.
5. *(Tuỳ chọn nhận bản sao)*: Vào tab **Destination addresses** xác nhận email Gmail cá nhân của bạn, sau đó điền Gmail đó vào ô **Chuyển thêm bản sao dự phòng** trên giao diện `pay-personal`.

---

## 4. Đưa email biến động ngân hàng vào địa chỉ cố định vừa tạo

### Kịch bản A — Đặt thẳng vào App Ngân hàng (Khuyên dùng)
Đổi email nhận thông báo giao dịch trên App Cake / ACB / Timo / Vietcombank / TPBank sang địa chỉ vừa tạo (`pay@notify.tenmien.com`).
- Độ trễ: ~1–2 giây từ lúc chuyển khoản đến lúc báo loa *Ting Ting* và bắn Webhook.
- Không phụ thuộc Gmail và không lo Gmail trì hoãn hoặc đổi bộ lọc.

### Kịch bản B — Chuyển tiếp tự động từ Gmail cá nhân
Nếu không muốn đổi email đăng ký ở ngân hàng:
1. Mở **Gmail** → *Cài đặt → Xem tất cả chế độ cài đặt → Chuyển tiếp và POP/IMAP* → bấm **Thêm địa chỉ chuyển tiếp**, nhập `pay@notify.tenmien.com`.
2. Quay lại trang **Nguồn nhận thông báo** trên `pay-personal`: khung vàng chứa **Mã xác nhận Gmail / Liên kết xác nhận** sẽ tự động hiện trên đầu trang để bạn bấm xác nhận.
3. Giữ nguyên tuỳ chọn **"Tắt chuyển tiếp"** ở mục chung (để không đẩy toàn bộ thư riêng tư của bạn ra ngoài).
4. Tạo **Bộ lọc (Filter)** trong Gmail với ô **Từ (From)** dùng đúng chuỗi `from:(...)` hiển thị sẵn trong tab **Email Domain & Gmail** → chọn hành động **Chuyển tiếp đến (`pay@notify.tenmien.com`)**.

---

## 5. Xử lý sự cố nhanh

| Triệu chứng | Nguyên nhân & Cách khắc phục |
|---|---|
| Bấm kiểm tra thấy trạng thái `DNS Misconfigured` | Tên miền còn bản ghi MX cũ từ nhà cung cấp khác xung đột — vào DNS xoá bản ghi MX trùng cấp hoặc chuyển sang subdomain `notify.tenmien.com`. |
| Nhật ký tin đến báo `skipped: Người gửi không nằm trong whitelist` | Ngân hàng gửi từ địa chỉ email mới chưa có trong `allowed_email_senders` — copy địa chỉ đó trong tab **Nhật ký tin đến** và thêm vào mục **Cài đặt → Mã đơn, Email & AI**. |
| Nhật ký tin đến báo `rejected_spoof` | Email thiếu chữ ký SPF/DKIM hợp lệ (thường gặp nếu gửi test từ SMTP tự dựng) — chỉ các email xác thực chuẩn từ ngân hàng/Gmail mới được nhận. |
| Đã đặt `Chuyển bản sao dự phòng` nhưng Gmail chưa nhận được bản sao | Tài khoản đích bắt buộc phải được xác minh 1 lần trong **Cloudflare Dashboard → Email Routing → Destination addresses** trước khi `message.forward()` hoạt động. |
